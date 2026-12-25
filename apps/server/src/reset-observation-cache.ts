import { digest, readBounded, replacePrivateFile } from "./reset-advisories";

export type Rollover = {
	at: number;
	previousAt: number;
	previousReset: number;
	nextReset: number;
	/** After recovery, don't report an unexplained reset while a previous
	 * redemption signal (e.g. an alias that has not polled yet) is missing. */
	hadCreditEvidence?: boolean;
};

type Saved = Rollover & { owner: string; binding: string };
// Even with 16-digit timestamps the entire cache fits the 64 KiB read bound.
const MAX_SAVED = 200;

export function ownerKey(id: string, createdAt: number) {
	return digest(JSON.stringify([id, createdAt]));
}

function bind(
	owner: string,
	identity: string,
	plan: string,
	row: Rollover,
): Saved {
	const {
		at,
		previousAt,
		previousReset,
		nextReset,
		hadCreditEvidence = false,
	} = row;
	const facts = { at, previousAt, previousReset, nextReset, hadCreditEvidence };
	const binding = digest(JSON.stringify([owner, identity, plan, facts]));
	return { owner, binding, ...facts };
}

function valid(row: Saved) {
	return (
		row &&
		Object.keys(row).length === 7 &&
		typeof row.hadCreditEvidence === "boolean" &&
		typeof row.owner === "string" &&
		/^[a-f0-9]{64}$/.test(row.owner) &&
		typeof row.binding === "string" &&
		/^[a-f0-9]{64}$/.test(row.binding) &&
		[row.at, row.previousAt, row.previousReset, row.nextReset].every(
			Number.isSafeInteger,
		) &&
		row.previousAt < row.at &&
		row.previousReset > row.previousAt &&
		row.nextReset > row.previousReset &&
		row.nextReset > row.at
	);
}

async function readCache(path: string): Promise<string | undefined> {
	try {
		return (await readBounded(path, true)).toString();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

/** Only the announcement reader's single-flight refresh touches the cache. No
 * credentials, raw account IDs, poll baselines or inferred labels go to disk. */
export class ResetObservationCache {
	private readonly path?: string;
	private saved?: Saved[];
	private last?: string;

	constructor(dbPath?: string) {
		if (dbPath && dbPath !== ":memory:")
			this.path = `${dbPath}.reset-observations.json`;
	}

	async load(now: number, since: number, owners: Set<string>) {
		if (!this.path) return;
		// A handoff can briefly have two readers. Pick up the previous backend's
		// last write, and never replace an unrecognized file or another writer's revision.
		this.saved = undefined;
		try {
			this.last = await readCache(this.path);
			if (this.last === undefined) {
				this.saved = [];
				return;
			}
			const data = JSON.parse(this.last);
			if (
				data.version !== "reset-observations/1" ||
				Object.keys(data).length !== 2 ||
				!Array.isArray(data.rows) ||
				data.rows.length > MAX_SAVED ||
				!data.rows.every(valid)
			)
				return;
			this.saved = data.rows.filter(
				(row: Saved) =>
					owners.has(row.owner) && row.at >= since && row.at <= now,
			);
		} catch {
			// Unreadable cache: rely on new live observations only.
		}
	}

	forget(owner: string) {
		this.saved = this.saved?.filter((row) => row.owner !== owner);
	}

	recover(
		owner: string,
		identity: string,
		plan: string,
		pollAt: number,
	): Rollover[] {
		const matches: Rollover[] = [];
		this.saved = this.saved?.filter((row) => {
			if (row.owner !== owner) return true;
			if (row.binding !== bind(owner, identity, plan, row).binding)
				return false;
			if (row.at < pollAt) matches.push(row);
			return true;
		});
		return matches;
	}

	remember(owner: string, identity: string, plan: string, row: Rollover) {
		if (!this.saved) return;
		const entry = bind(owner, identity, plan, row);
		const index = this.saved.findIndex(
			(saved) => saved.owner === owner && saved.at === row.at,
		);
		if (index < 0) this.saved.push(entry);
		else this.saved[index] = entry;
	}

	async flush() {
		if (!this.saved || !this.path) return;
		this.saved = this.saved.sort((a, b) => a.at - b.at).slice(-MAX_SAVED);
		if (!this.saved.length && this.last === undefined) return;
		const serialized = JSON.stringify({
			version: "reset-observations/1",
			rows: this.saved,
		});
		if (serialized === this.last) return;
		try {
			if ((await readCache(this.path)) !== this.last) return;
			await replacePrivateFile(this.path, serialized);
		} catch {
			// Keep serving live evidence and retry on the next refresh.
		}
	}
}
