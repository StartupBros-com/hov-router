/**
 * Growth check for the external Codex attribution pass: main-thread CPU of a
 * full `ExternalUsageRepository.ingest([])` as the evidence rows and the weekly
 * windows grow, with the real reader and writer threads.
 *
 * Why it can regress: the pass runs on the server's event loop after every
 * restart, whenever a weekly window opens, and per active session every five
 * minutes. It once checked every window for every evidence row (6 million
 * checks for 36,000 rows and 136 windows), which held up every open stream.
 *
 * Consumer: whoever changes that pass or its queries. Delete it with the pass.
 *
 * Workload, from a fixed seed: a fresh temp DB in the production schema, three
 * Codex accounts, windows half a day apart, and unattributed sessions of about
 * 640 events that share a few reset times. Everything is settled first, so the
 * timed pass reads and resolves but writes nothing.
 *
 * Predeclared: each figure is the median of `--rounds` passes, each by a new
 * repository, which has no fingerprint and so resolves everything. Metric =
 * main-thread CPU ms. Countermetrics = wall ms and the rows the reader returned.
 *
 * Never opens the live database; writes only under a fresh temp directory,
 * deleted at exit. Linux only (reads /proc). To compare two revisions, pass the
 * other checkout as `--root`, alternate the two runs, and pin them to the same
 * cores: a busy host moves a single run by more than 20%.
 *
 * Run: bun run bench/external-usage-resolve.ts [--root .] [--rounds 9]
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: {
		root: { type: "string", default: join(import.meta.dir, "..") },
		rounds: { type: "string", default: "9" },
	},
});
const source = join(resolve(values.root), "packages/database/src");
const { DatabaseOperations } = (await import(
	join(source, "database-operations.ts")
)) as typeof import("../packages/database/src/database-operations");
const { ExternalUsageRepository } = (await import(
	join(source, "repositories/external-usage.repository.ts")
)) as typeof import("../packages/database/src/repositories/external-usage.repository");

const SESSION_EVENTS = 640;
const FIRST_RESET = 1_760_000_000;
const mainCpuMs = () =>
	Number(
		readFileSync(`/proc/self/task/${process.pid}/schedstat`, "utf8").split(
			" ",
		)[0],
	) / 1e6;
const median = (list: number[]) =>
	list.toSorted((a, b) => a - b)[list.length >> 1];

async function measure(windows: number, evidence: number) {
	const dir = mkdtempSync(join(tmpdir(), "external-usage-resolve-"));
	const ops = new DatabaseOperations(join(dir, "bench.db"));
	try {
		const adapter = ops.getAdapter();
		let state = 11;
		const int = (n: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return Math.floor((state / 2 ** 32) * n);
		};
		for (const account of ["a", "b", "c"])
			await adapter.run(
				"INSERT INTO accounts (id,name,provider,created_at) VALUES (?,?,'codex',0)",
				[account, account],
			);
		const resets = Array.from(
			{ length: windows },
			(_, i) => FIRST_RESET + i * 43_200 + int(9000),
		);
		await adapter.runBatchWithChanges(
			resets.map((reset, i) => ({
				sql: "INSERT INTO usage_windows (id,account_id,window_key,started_at,resets_at,grant_type) VALUES (?,?,'seven_day',?,?,'natural')",
				params: [
					`w${i}`,
					"abc"[i % 3],
					(reset - 604_800) * 1000,
					reset * 1000,
				],
			})),
		);
		for (let from = 0; from < evidence; from += 5000)
			await adapter.runBatchWithChanges(
				Array.from({ length: Math.min(5000, evidence - from) }, (_, i) => {
					const n = from + i;
					const session = Math.floor(n / SESSION_EVENTS);
					const kind = int(100);
					// 95% of a session's events name its own window, 1% another
					// session's, and 4% no window at all: those wait on the vote.
					const reset =
						kind < 95
							? resets[(session * 7) % windows]
							: kind < 96
								? resets[(session * 7 + 5) % windows]
								: 1_000_000;
					return {
						sql: "INSERT INTO external_usage_events (id,source_kind,event_ts,timestamp,model,input_tokens,cache_read_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,is_fallback_model,rate_limit_resets_at,session_id,ingested_at) VALUES (?,'rollout',?,?,'bench',1,0,1,0,2,0,?,?,0)",
						params: [
							`e${n}`,
							resets[(session * 7) % windows] * 1000 - 1000,
							`t${n}`,
							reset,
							`s${session}`,
						],
					};
				}),
			);
		ops.startWriterThread();
		await new ExternalUsageRepository(adapter).ingest([]);

		const cpu: number[] = [];
		const wall: number[] = [];
		let rows = 0;
		const read = adapter.queryOffThread.bind(adapter);
		adapter.queryOffThread = async <R>(...args: Parameters<typeof read>) => {
			const result = await read<R>(...args);
			rows += result.length;
			return result;
		};
		for (let round = 0; round < Number(values.rounds); round++) {
			const repository = new ExternalUsageRepository(adapter);
			rows = 0;
			const startedAt = performance.now();
			const startedCpu = mainCpuMs();
			const { reattributed } = await repository.ingest([]);
			cpu.push(mainCpuMs() - startedCpu);
			wall.push(performance.now() - startedAt);
			if (reattributed) throw new Error("the settled fixture still changed");
		}
		console.log(
			`windows=${windows}\tevidence=${evidence}\tmain_cpu_ms=${median(cpu).toFixed(1)}\twall_ms=${median(wall).toFixed(1)}\trows_read=${rows}`,
		);
	} finally {
		await ops.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const evidence of [9_000, 36_000, 144_000]) await measure(136, evidence);
for (const windows of [34, 544]) await measure(windows, 36_000);
