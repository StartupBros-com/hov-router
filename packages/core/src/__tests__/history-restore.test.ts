import { describe, expect, it } from "bun:test";
import { HISTORY_SLICE_MS, restoreFromHistory } from "../history-restore";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

interface Entry {
	key: string;
	at: number;
	value: string;
}

function run(options: {
	ttlMs?: number;
	budgetMs?: number;
	read: (fromMs: number, untilMs: number) => Promise<Entry[]>;
	onGate?: () => void;
}) {
	const installs: string[][] = [];
	const result = restoreFromHistory<Entry>({
		ttlMs: options.ttlMs ?? 12 * MINUTE,
		budgetMs: options.budgetMs ?? 1_000,
		now: () => NOW,
		read: options.read,
		keyOf: (entry) => entry.key,
		outranks: (candidate, current) => candidate.at > current.at,
		settledSince: (entry) => entry.at,
		install: (entries) =>
			void installs.push(entries.map((entry) => entry.value)),
		openGate: options.onGate ?? (() => {}),
	});
	return { installs, result };
}

describe("restoreFromHistory", () => {
	it("opens the gate on time when reads never leave this thread", async () => {
		let slices = 0;
		let slicesAtGate: number | null = null;
		const { result } = run({
			ttlMs: 60 * MINUTE,
			budgetMs: 1,
			read: async () => {
				slices++;
				const until = performance.now() + 5;
				while (performance.now() < until);
				return [];
			},
			onGate: () => {
				slicesAtGate ??= slices;
			},
		});
		await result;
		expect(slices).toBe(12);
		expect(slicesAtGate).toBeLessThan(12);
	});

	it("reads contiguous slices newest first and leaves the newest one open-ended", async () => {
		const slices: Array<[number, number]> = [];
		const { result } = run({
			read: async (fromMs, untilMs) => {
				slices.push([fromMs, untilMs]);
				return [];
			},
		});
		expect((await result).error).toBeNull();
		expect(slices).toEqual([
			// Rows saved while the restore starts still count.
			[NOW - HISTORY_SLICE_MS, Number.MAX_SAFE_INTEGER],
			[NOW - 2 * HISTORY_SLICE_MS, NOW - HISTORY_SLICE_MS],
			[NOW - 12 * MINUTE, NOW - 2 * HISTORY_SLICE_MS],
		]);
	});

	it("installs an entry once no older slice can outrank it, and only once", async () => {
		const entry = (key: string, minutesAgo: number, value: string): Entry => ({
			key,
			at: NOW - minutesAgo * MINUTE,
			value,
		});
		const slices = [
			// Saved last, but made 7 minutes ago: the next slice may outrank it.
			[entry("a", 1, "a-new"), entry("b", 7, "b-slow")],
			[entry("a", 6, "a-old"), entry("b", 6, "b-new")],
			[entry("a", 11, "a-oldest"), entry("c", 11, "c")],
		];
		const { installs, result } = run({
			read: async () => slices.shift() ?? [],
		});
		await result;
		expect(installs).toEqual([["a-new"], ["b-new"], ["c"]]);
	});

	it("opens the gate at the budget and keeps reading behind it", async () => {
		let deliver!: (entries: Entry[]) => void;
		const slow = new Promise<Entry[]>((resolve) => {
			deliver = resolve;
		});
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const { installs, result } = run({
			ttlMs: MINUTE,
			budgetMs: 5,
			read: () => slow,
			onGate: open,
		});
		await gate;
		expect(installs).toEqual([]);
		deliver([{ key: "a", at: NOW - MINUTE / 2, value: "late" }]);
		expect((await result).error).toBeNull();
		expect(installs).toEqual([["late"]]);
	});

	it("keeps what it installed, reports the error and opens the gate when a read fails", async () => {
		let opened = 0;
		const failure = new Error("reader unavailable");
		const reads = [
			async () => [{ key: "a", at: NOW - MINUTE, value: "a" }],
			async () => {
				throw failure;
			},
		];
		const { installs, result } = run({
			read: () => (reads.shift() ?? (async () => []))(),
			onGate: () => {
				opened++;
			},
		});
		expect((await result).error).toBe(failure);
		expect(installs).toEqual([["a"]]);
		expect(opened).toBe(1);
	});
});
