import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import type {
	ResetAdvisoriesResponse,
	ResetAdvisory,
	ResetObservation,
} from "@hov-router/types";
import type { SignedResetSource } from "./signed-reset-source";

const DAY = 86_400_000;
const MAX_BYTES = 64 * 1024;
const POLL_MS = 30_000;

interface Bulletin {
	version: 1;
	sequence: number;
	issuedAt: string;
	validUntil: string;
	advisories: ResetAdvisory[];
}

function parseUtc(value: unknown): number {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)
	)
		throw new Error("Invalid UTC timestamp");
	const ms = Date.parse(value);
	const canonical = value.length === 20 ? value.replace("Z", ".000Z") : value;
	if (!Number.isFinite(ms) || new Date(ms).toISOString() !== canonical)
		throw new Error("Invalid UTC date");
	return ms;
}

function validScope(value: unknown, check: (item: string) => boolean) {
	return (
		value === null ||
		(Array.isArray(value) &&
			value.length > 0 &&
			value.length <= 16 &&
			new Set(value).size === value.length &&
			value.every((item) => typeof item === "string" && check(item)))
	);
}

function validNotice(item: ResetAdvisory, issuedAt: number) {
	if (
		!item ||
		Object.keys(item).length !== 11 ||
		item.product !== "codex" ||
		item.kind !== "reset_announced" ||
		typeof item.id !== "string" ||
		!/^[\w.:-]+$/.test(item.id) ||
		item.id.length > 128 ||
		!["by", "around", "at"].includes(item.timing) ||
		typeof item.sourceZone !== "string" ||
		!/^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/.test(item.sourceZone) ||
		!validScope(
			item.plans,
			(name) =>
				name.length <= 48 && /^[a-zA-Z0-9][a-zA-Z0-9 .+_-]*$/.test(name),
		) ||
		!validScope(
			item.windows,
			(key) => key === "five_hour" || key === "seven_day",
		) ||
		typeof item.sourceUrl !== "string" ||
		item.sourceUrl.length > 2048
	)
		return false;
	const source = new URL(item.sourceUrl);
	const announced = parseUtc(item.announcedAt);
	const expected = parseUtc(item.expectedAt);
	const expiry = parseUtc(item.expiresAt);
	return (
		source.protocol === "https:" &&
		!source.username &&
		!source.password &&
		!source.search &&
		!source.hash &&
		announced <= issuedAt &&
		announced < expected &&
		expected < expiry &&
		expiry <= expected + DAY
	);
}

function parseBulletin(
	bytes: Buffer,
	now: number,
	maxLifetime: number,
): Bulletin {
	const data: Bulletin = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
	const issued = parseUtc(data.issuedAt);
	const until = parseUtc(data.validUntil);
	if (
		data.version !== 1 ||
		Object.keys(data).length !== 5 ||
		!Number.isSafeInteger(data.sequence) ||
		data.sequence < 1 ||
		issued > now ||
		until <= now ||
		until - issued > maxLifetime ||
		!Array.isArray(data.advisories) ||
		data.advisories.length > 32 ||
		!data.advisories.every((item) => validNotice(item, issued)) ||
		new Set(data.advisories.map((item) => item.id)).size !==
			data.advisories.length
	) {
		throw new Error("Invalid reset bulletin");
	}
	return data;
}

export async function readBounded(path: string, privateFile = false) {
	const file = await open(
		path,
		constants.O_RDONLY |
			constants.O_NONBLOCK |
			(privateFile ? constants.O_NOFOLLOW : 0),
	);
	try {
		const stat = await file.stat();
		if (
			privateFile &&
			process.getuid &&
			(stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)
		)
			throw new Error("Expected a private reset cache");
		if (!stat.isFile() || stat.size > MAX_BYTES)
			throw new Error("Not a bounded regular file");
		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await file.read(
				bytes,
				offset,
				bytes.length - offset,
				offset,
			);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		if (offset !== stat.size) throw new Error("File changed during read");
		return bytes.subarray(0, offset);
	} finally {
		await file.close();
	}
}

export function digest(value: Buffer | string) {
	return createHash("sha256").update(value).digest("hex");
}

/** Keep the revision even when the input disappears or the accepted set is empty. */
async function acceptRevision(path: string, sequence: number, hash: string) {
	const bytes = await readBounded(path).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return null;
	});
	if (bytes) {
		const saved = JSON.parse(bytes.toString());
		if (
			!Number.isSafeInteger(saved.sequence) ||
			saved.sequence < 1 ||
			typeof saved.hash !== "string" ||
			saved.hash.length !== 64 ||
			sequence < saved.sequence ||
			(sequence === saved.sequence && hash !== saved.hash)
		) {
			throw new Error("Invalid or obsolete revision");
		}
		if (sequence === saved.sequence) return;
	}
	await replacePrivateFile(path, JSON.stringify({ sequence, hash }));
}

export async function replacePrivateFile(path: string, contents: string) {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, contents, {
			flag: "wx",
			mode: 0o600,
		});
		await rename(temp, path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST")
			await unlink(temp).catch(() => {});
		throw error;
	}
}

/** Server-owned, single-flight reader. The dashboard only sees cached facts. */
export class LocalResetAdvisories {
	private bulletin?: Bulletin;
	private stale = false;
	private timer?: ReturnType<typeof setInterval>;
	private pending?: Promise<void>;
	private nextPull = 0;
	private observations: ResetObservation[] = [];
	private readonly state: string;

	constructor(
		private readonly source: string | SignedResetSource,
		directory: string,
		private readonly now = Date.now,
		private readonly evidence?: {
			collect(
				items: readonly ResetAdvisory[],
				now: number,
			): Promise<ResetObservation[]>;
		},
	) {
		const key =
			typeof source === "string" ? normalize(source) : source.stateKey;
		this.state = join(directory, `reset-advisories-${digest(key)}.json`);
	}

	start() {
		this.timer ??= setInterval(() => void this.refresh(false), POLL_MS);
		return this.refresh();
	}

	async stop() {
		clearInterval(this.timer);
		this.timer = undefined;
		if (typeof this.source !== "string") this.source.abort();
		await this.pending;
	}

	refresh(force = true) {
		this.pending ??= this.update(force).finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	private async update(force: boolean) {
		if (force || this.now() >= this.nextPull) await this.load();
		const items = this.snapshot().advisories;
		this.observations =
			this.evidence && items.length
				? await this.evidence.collect(items, this.now()).catch(() => [])
				: [];
	}

	private async load() {
		const source = this.source;
		const file = typeof source === "string";
		if (file && !isAbsolute(source)) return;
		try {
			const bytes = file
				? await readBounded(source)
				: await source.read(this.now);
			const next = parseBulletin(
				bytes,
				this.now(),
				file ? 7 * DAY : 30 * 60_000,
			);
			await acceptRevision(this.state, next.sequence, digest(bytes));
			if (this.bulletin?.sequence !== next.sequence) this.observations = [];
			this.bulletin = next;
			this.stale = false;
		} catch (error) {
			if (file && (error as NodeJS.ErrnoException).code === "ENOENT")
				this.bulletin = undefined;
			this.stale = true;
		}
		if (!file) {
			source.recordResult(!this.stale);
			const now = this.now();
			this.nextPull = now + source.nextPollMs(now);
		}
	}

	snapshot(): ResetAdvisoriesResponse {
		const now = this.now();
		if (!this.bulletin || Date.parse(this.bulletin.validUntil) <= now) {
			return { status: "unavailable", advisories: [] };
		}
		const { issuedAt, validUntil } = this.bulletin;
		const advisories = this.bulletin.advisories.filter(
			(item) => Date.parse(item.expiresAt) > now,
		);
		const active = new Set(advisories.map((item) => item.id));
		return {
			status: this.stale ? "stale" : "current",
			source: typeof this.source === "string" ? "file" : "signed",
			issuedAt,
			validUntil,
			advisories,
			observations: this.observations.filter((row) =>
				active.has(row.advisoryId),
			),
		};
	}
}
