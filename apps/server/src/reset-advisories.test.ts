import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalResetAdvisories } from "./reset-advisories";

const issuedAt = "2030-01-15T12:00:00Z";
const notice = {
	id: "example-1",
	kind: "reset_announced",
	product: "codex",
	sourceUrl: "https://example.org/announcements/1",
	announcedAt: "2030-01-15T11:59:00Z",
	plans: null,
	windows: null,
	timing: "by",
	sourceZone: "-08:00",
	expectedAt: "2030-01-16T04:00:00Z",
	expiresAt: "2030-01-16T05:00:00Z",
};
const bulletin = {
	version: 1,
	sequence: 1,
	issuedAt,
	validUntil: "2030-01-16T06:00:00Z",
	advisories: [notice],
};
let dir: string;
let file: string;
let now: number;
let reader: LocalResetAdvisories;
function createReader() {
	return new LocalResetAdvisories(file, dir, () => now);
}
function replace(input: unknown) {
	writeFileSync(
		`${file}.tmp`,
		typeof input === "string" ? input : JSON.stringify(input),
	);
	renameSync(`${file}.tmp`, file);
}
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "local-reset-advisories-"));
	file = join(dir, "input.json");
	now = Date.parse(issuedAt);
	reader = createReader();
});
afterEach(async () => {
	await reader.stop();
	rmSync(dir, { recursive: true, force: true });
});

test("the background reader publishes only after reading; a dashboard read never reads the input", async () => {
	replace(bulletin);
	await reader.start();
	expect(reader.snapshot()).toMatchObject({
		status: "current",
		advisories: [notice],
		validUntil: bulletin.validUntil,
	});
	const correction = {
		...notice,
		timing: "around",
		plans: ["Pro"],
		windows: ["seven_day"],
	};
	replace({ ...bulletin, sequence: 2, advisories: [correction] });
	expect(reader.snapshot().advisories).toEqual([notice]);
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([correction]);
	await reader.stop();
	await reader.stop();
});

test("empty withdrawal survives a missing file, rollback, conflicting revision and restart", async () => {
	replace(bulletin);
	await reader.refresh();
	replace({ ...bulletin, sequence: 3, advisories: [] });
	await reader.refresh();
	expect(reader.snapshot()).toMatchObject({
		status: "current",
		advisories: [],
	});
	rmSync(file);
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([]);
	reader = createReader();
	for (const sequence of [1, 3]) {
		replace({ ...bulletin, sequence });
		await reader.refresh();
		expect(reader.snapshot().advisories).toEqual([]);
	}
	replace({ ...bulletin, sequence: 4 });
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([notice]);
	rmSync(file);
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([]);
});

test("invalid documents do not replace a good set or extend its validity", async () => {
	replace(bulletin);
	await reader.refresh();
	const next = { ...bulletin, sequence: 2 };
	for (const bad of [
		"{",
		" ".repeat(65536) + JSON.stringify(next),
		{ ...next, version: 2 },
		{ ...next, sequence: 1.5 },
		{ ...next, validUntil: "2030-02-01T00:00:00Z" },
		{ ...next, issuedAt: "2030-01-15T13:00:00Z" },
		{ ...next, advisories: [notice, notice] },
		{
			...next,
			advisories: Array.from({ length: 33 }, (_, id) => ({
				...notice,
				id: String(id),
			})),
		},
		...[
			{ kind: "reminder" },
			{ product: "other" },
			{ timing: "maybe" },
			{ sourceZone: "+25:00" },
			{ sourceUrl: "file:///test" },
			{ sourceUrl: "https://name@example.org" },
			{ sourceUrl: "https://example.org/?private=true" },
			{ windows: [] },
			{ plans: [5] },
			{ expectedAt: "2030-02-30T00:00:00Z" },
			{ expectedAt: issuedAt, announcedAt: issuedAt },
			{ expiresAt: issuedAt },
			{ body: "not part of the contract" },
		].map((patch) => ({ ...next, advisories: [{ ...notice, ...patch }] })),
	]) {
		replace(bad);
		await reader.refresh();
		expect(reader.snapshot()).toMatchObject({
			status: "stale",
			advisories: [notice],
		});
	}
	now = Date.parse(notice.expiresAt);
	expect(reader.snapshot().advisories).toEqual([]);
	now = Date.parse(bulletin.validUntil);
	replace(bulletin);
	await reader.refresh();
	expect(reader.snapshot()).toMatchObject({
		status: "unavailable",
		advisories: [],
	});
});

test("expired snapshots hide notices even before the next refresh; corrupt state cannot reset the sequence", async () => {
	replace({ ...bulletin, validUntil: "2030-01-15T15:00:00Z" });
	await reader.refresh();
	expect(reader.snapshot().advisories).toHaveLength(1);
	now = Date.parse("2030-01-15T15:00:00Z");
	expect(reader.snapshot().advisories).toEqual([]);
	const [state] = readdirSync(dir).filter((name) => name !== "input.json");
	writeFileSync(join(dir, state), "{}");
	reader = createReader();
	replace({ ...bulletin, sequence: 3 });
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([]);
});

test("missing, relative and non-file inputs produce no advisories or leaked paths", async () => {
	for (const input of [file, dir, "relative.json"]) {
		const other = new LocalResetAdvisories(input, dir);
		await other.refresh();
		expect(other.snapshot()).toMatchObject({
			status: "unavailable",
			advisories: [],
		});
		expect(JSON.stringify(other.snapshot())).not.toContain(input);
	}
	expect(readdirSync(dir)).toEqual([]);
});
