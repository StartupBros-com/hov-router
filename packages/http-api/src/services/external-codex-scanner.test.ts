import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { ExternalCodexScanner } from "./external-codex-scanner";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0))
		await rm(dir, { recursive: true, force: true });
});
test("scan skips unchanged sources, retries recent corrupt zstd, and reports metadata only", async () => {
	const home = await mkdtemp(join(tmpdir(), "scan-test-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const path = join(home, "sessions", "rollout-a.jsonl");
	await writeFile(
		path,
		JSON.stringify({
			type: "session_meta",
			timestamp: "2026-10-18T00:00:00Z",
			payload: { id: "session-a" },
		}) +
			"\n" +
			JSON.stringify({
				type: "event_msg",
				timestamp: "2026-10-18T00:00:01Z",
				payload: {
					type: "token_count",
					info: {
						total_token_usage: {
							input_tokens: 100,
							cached_input_tokens: 10,
							output_tokens: 20,
							reasoning_output_tokens: 5,
							total_tokens: 120,
						},
					},
				},
			}),
	);
	await writeFile(join(home, "sessions", "rollout-b.jsonl.zst"), "in-flight");
	const sources = new Map();
	const batches: unknown[][] = [];
	const repository = {
		acquireScanLease: async () => true,
		renewScanLease: async () => true,
		releaseScanLease: async () => {},
		getSources: async () => [...sources.values()],
		saveSource: async (s: { path: string }) => {
			sources.set(s.path, s);
		},
		replaceSources: async (
			replacements: Array<{ path: string; events: unknown[] }>,
		) => {
			const events = replacements.flatMap((source) => source.events);
			batches.push(events);
			return {
				inserted: events.length,
				reattributed: 0,
				conflicts: 0,
				affected: [],
			};
		},
		ingest: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		countUnattributedEvents: async () => 13,
	};
	const scanner = new ExternalCodexScanner(repository);
	const first = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(first.filesScanned).toBe(1);
	expect(first.filesDeferred).toBe(1);
	expect(first.rowsInserted).toBe(1);
	expect(first.rowsUnattributed).toBe(13);
	expect(sources.size).toBe(1);
	const second = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(second.filesScanned).toBe(0);
	expect(second.rowsUnattributed).toBe(13);
	expect(second.filesDeferred).toBe(1);
	expect(batches[1]).toEqual([]);
	expect(batches[0][0]).toMatchObject({
		inputTokens: 90,
		cacheReadInputTokens: 10,
		totalTokens: 120,
	});
	expect(JSON.stringify(batches)).not.toContain("session_meta");
});

test("late parent discovery reparses unchanged child and retracts orphan replay rows", async () => {
	const { Database } = await import("bun:sqlite");
	const { BunSqlAdapter } = await import(
		"../../../database/src/adapters/bun-sql-adapter"
	);
	const { runMigrations } = await import("../../../database/src/migrations");
	const { ExternalUsageRepository } = await import(
		"../../../database/src/repositories/external-usage.repository"
	);
	const db = new Database(":memory:");
	runMigrations(db);
	const repo = new ExternalUsageRepository(new BunSqlAdapter(db));
	const home = await mkdtemp(join(tmpdir(), "late-parent-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const line = (type: string, timestamp: string, payload: unknown) =>
		JSON.stringify({ type, timestamp, payload });
	const usage = (timestamp: string, n: number) =>
		line("event_msg", timestamp, {
			type: "token_count",
			info: {
				last_token_usage: {
					input_tokens: n,
					cached_input_tokens: 0,
					output_tokens: 0,
					reasoning_output_tokens: 0,
					total_tokens: n,
				},
			},
		});
	const child = [
		line("session_meta", "2026-10-18T00:01:00Z", {
			id: "child",
			forked_from_id: "parent",
		}),
		usage("2026-10-18T00:02:00Z", 100),
		usage("2026-10-18T00:02:03Z", 200),
		usage("2026-10-18T00:02:06Z", 50),
	].join("\n");
	await writeFile(join(home, "sessions/rollout-child.jsonl"), child);
	const scanner = new ExternalCodexScanner(repo);
	await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0),
	).toBe(350);
	await writeFile(
		join(home, "sessions/rollout-parent.jsonl"),
		[
			line("session_meta", "2026-10-18T00:00:00Z", { id: "parent" }),
			usage("2026-10-18T00:00:01Z", 100),
			usage("2026-10-18T00:00:04Z", 200),
		].join("\n"),
	);
	const second = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(second.filesScanned).toBe(2);
	expect(
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0),
	).toBe(350);
	db.close();
});

test("file changed during ingest is retried and scan remains responsive", async () => {
	const home = await mkdtemp(join(tmpdir(), "scan-live-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const path = join(home, "sessions", "rollout-live.jsonl");
	await writeFile(path, "{}\n".repeat(50_000));
	const sources = new Map();
	let first = true;
	const repo = {
		acquireScanLease: async () => true,
		renewScanLease: async () => true,
		releaseScanLease: async () => {},
		getSources: async () => [...sources.values()],
		saveSource: async (s: { path: string }) => {
			sources.set(s.path, s);
		},
		replaceSources: async () => {
			if (first) {
				first = false;
				await writeFile(path, "{}\n".repeat(50_001));
			}
			return { inserted: 0, reattributed: 0, conflicts: 0, affected: [] };
		},
		ingest: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		countUnattributedEvents: async () => 0,
	};
	const scanner = new ExternalCodexScanner(repo);
	let ticks = 0;
	const timer = setInterval(() => ticks++, 1);
	try {
		await scanner.scan({ homes: [home], cloudRoots: [] });
	} finally {
		clearInterval(timer);
	}
	expect(ticks).toBeGreaterThan(0);
	expect(sources.size).toBe(0);
	expect(
		(await scanner.scan({ homes: [home], cloudRoots: [] })).filesScanned,
	).toBe(1);
	expect(sources.size).toBe(1);
});

test("cloud root requires a configured Codex subscription account", async () => {
	const repo = {
		acquireScanLease: async () => true,
		renewScanLease: async () => true,
		releaseScanLease: async () => {},
		getSources: async () => [],
		saveSource: async () => {},
		replaceSources: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		ingest: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		countUnattributedEvents: async () => 0,
	};
	const scanner = new ExternalCodexScanner(repo);
	const result = await scanner.scan(
		{
			homes: [],
			cloudRoots: [{ accountName: "wrong-provider", path: "/unused" }],
		},
		[{ id: "a", name: "wrong-provider", provider: "anthropic" }],
	);
	expect(result.skippedCloudRoots).toEqual([
		{ accountName: "wrong-provider", reason: "no-account" },
	]);
});

test("database scan lease rejects concurrent operator scan and can retry", async () => {
	let available = false;
	let releases = 0;
	const repo = {
		acquireScanLease: async () => available,
		renewScanLease: async () => true,
		releaseScanLease: async () => {
			releases++;
		},
		getSources: async () => [],
		saveSource: async () => {},
		replaceSources: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		ingest: async () => ({
			inserted: 0,
			reattributed: 0,
			conflicts: 0,
			affected: [],
		}),
		countUnattributedEvents: async () => 0,
	};
	const scanner = new ExternalCodexScanner(repo);
	await expect(scanner.scan({ homes: [], cloudRoots: [] })).rejects.toThrow(
		"database lease",
	);
	expect(releases).toBe(0);
	available = true;
	await scanner.scan({ homes: [], cloudRoots: [] });
	expect(releases).toBe(1);
});

test("new active copy retires archived source usage and retired source can return", async () => {
	const { Database } = await import("bun:sqlite");
	const { BunSqlAdapter } = await import(
		"../../../database/src/adapters/bun-sql-adapter"
	);
	const { runMigrations } = await import("../../../database/src/migrations");
	const { ExternalUsageRepository } = await import(
		"../../../database/src/repositories/external-usage.repository"
	);
	const db = new Database(":memory:");
	runMigrations(db);
	const repo = new ExternalUsageRepository(new BunSqlAdapter(db));
	const home = await mkdtemp(join(tmpdir(), "active-replace-"));
	dirs.push(home);
	await mkdir(join(home, "archived_sessions"));
	const data = (n: number) =>
		JSON.stringify({
			type: "event_msg",
			timestamp: "2026-10-18T00:00:00Z",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: n,
						output_tokens: 0,
						total_tokens: n,
					},
				},
			},
		});
	const archived = join(home, "archived_sessions", "rollout-twin.jsonl");
	const active = join(home, "sessions", "rollout-twin.jsonl");
	await writeFile(archived, data(100));
	const scanner = new ExternalCodexScanner(repo);
	await scanner.scan({ homes: [home], cloudRoots: [] });
	expect((await repo.report())[0].totalTokens).toBe(100);
	await mkdir(join(home, "sessions"));
	await writeFile(active, data(200));
	await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0),
	).toBe(200);
	await rm(active);
	await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0),
	).toBe(100);
	db.close();
});

const fixture = (id: string, parent?: string, n = 100) =>
	[
		JSON.stringify({
			type: "session_meta",
			timestamp: "2026-10-18T00:01:00Z",
			payload: { id, forked_from_id: parent },
		}),
		JSON.stringify({
			type: "event_msg",
			timestamp: "2026-10-18T00:00:01Z",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: n,
						output_tokens: 0,
						total_tokens: n,
					},
				},
			},
		}),
		JSON.stringify({
			type: "event_msg",
			timestamp: "2026-10-18T00:02:00Z",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 7,
						output_tokens: 0,
						total_tokens: 7,
					},
				},
			},
		}),
	].join("\n");
async function harness() {
	const { Database } = await import("bun:sqlite");
	const { BunSqlAdapter } = await import(
		"../../../database/src/adapters/bun-sql-adapter"
	);
	const { runMigrations } = await import("../../../database/src/migrations");
	const { ExternalUsageRepository } = await import(
		"../../../database/src/repositories/external-usage.repository"
	);
	const db = new Database(":memory:");
	runMigrations(db);
	const repo = new ExternalUsageRepository(new BunSqlAdapter(db));
	const home = await mkdtemp(join(tmpdir(), "scanner-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const path = join(home, "sessions/rollout-child.jsonl");
	await writeFile(path, fixture("child", "parent"));
	const scanner = new ExternalCodexScanner(repo);
	const scan = () => scanner.scan({ homes: [home], cloudRoots: [] });
	const tokens = async () =>
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0);
	return { db, repo, home, path, scan, tokens };
}
test("failed compressed active winner preserves archived plain twin until healthy", async () => {
	const h = await harness();
	const archived = join(h.home, "archived_sessions/rollout-child.jsonl");
	await mkdir(join(h.home, "archived_sessions"));
	await fs.rename(h.path, archived);
	await h.scan();
	expect(await h.tokens()).toBe(107);
	const winner = `${h.path}.zst`;
	await writeFile(winner, "corrupt zstd");
	await fs.utimes(winner, new Date(0), new Date(0));
	const failed = await h.scan();
	expect(failed.filesDeferred).toBe(1);
	expect(await h.tokens()).toBe(107);
	await writeFile(
		winner,
		zstdCompressSync(Buffer.from(fixture("child", "parent"))),
	);
	await h.scan();
	expect(await h.tokens()).toBe(107);
	expect(
		(await h.repo.getSources()).find((s) => s.path === archived)?.size,
	).toBe(-1);
	h.db.close();
});
test("first-pass vanished file is deferred and other sources are ingested", async () => {
	const h = await harness();
	const other = join(h.home, "sessions/rollout-other.jsonl");
	await writeFile(other, fixture("other", undefined, 200));
	const original = fs.stat;
	const hook = spyOn(fs, "stat").mockImplementation(
		async (...args: Parameters<typeof fs.stat>) => {
			if (args[0] === h.path) await rm(h.path, { force: true });
			return original(...args);
		},
	);
	try {
		const summary = await h.scan();
		expect(summary.filesDeferred).toBe(1);
		expect(await h.tokens()).toBe(207);
	} finally {
		hook.mockRestore();
		h.db.close();
	}
});
test("dependent child read failure preserves rows and defers once per tick", async () => {
	const h = await harness();
	await h.scan();
	const parent = join(h.home, "sessions/rollout-parent.jsonl");
	await writeFile(parent, fixture("parent"));
	const original = fs.stat;
	let childStats = 0;
	const hook = spyOn(fs, "stat").mockImplementation(
		async (...args: Parameters<typeof fs.stat>) => {
			if (args[0] === h.path && ++childStats === 2) await chmod(h.path, 0);
			return original(...args);
		},
	);
	try {
		const summary = await h.scan();
		expect(summary.filesDeferred).toBe(1);
		expect(childStats).toBe(2);
		expect(await h.tokens()).toBe(107);
	} finally {
		hook.mockRestore();
		await chmod(h.path, 0o600);
		h.db.close();
	}
});
test("known unchanged parent read failure defers child without saving metadata", async () => {
	const h = await harness();
	const parent = join(h.home, "sessions/rollout-parent.jsonl");
	await writeFile(parent, fixture("parent"));
	await h.scan();
	const before = (await h.repo.getSources()).find((s) => s.path === h.path);
	await writeFile(h.path, fixture("child", "parent", 3000));
	const original = fs.stat;
	let parentStats = 0;
	const hook = spyOn(fs, "stat").mockImplementation(
		async (...args: Parameters<typeof fs.stat>) => {
			if (args[0] === parent && ++parentStats === 2) await chmod(parent, 0);
			return original(...args);
		},
	);
	try {
		const summary = await h.scan();
		expect(summary.filesDeferred).toBe(1);
		expect(await h.tokens()).toBe(107);
		expect((await h.repo.getSources()).find((s) => s.path === h.path)).toEqual(
			before,
		);
	} finally {
		hook.mockRestore();
		await chmod(parent, 0o600);
		h.db.close();
	}
});
test("file deleted after ingest skips final metadata stat without aborting", async () => {
	const h = await harness();
	const original = h.repo.replaceSources.bind(h.repo);
	const hook = spyOn(h.repo, "replaceSources").mockImplementation(
		async (replacements) => {
			const result = await original(replacements);
			await rm(h.path);
			return result;
		},
	);
	try {
		const summary = await h.scan();
		expect(summary.rowsInserted).toBe(2);
		expect(await h.tokens()).toBe(107);
		expect(await h.repo.getSources()).toEqual([]);
	} finally {
		hook.mockRestore();
		h.db.close();
	}
});
test("valid cloud root ingests beside unmatched and invalid roots and copies window summary", async () => {
	const h = await harness();
	const account = { id: "cloud", name: "valid", provider: "codex" };
	h.db.run(
		"INSERT INTO accounts (id,name,provider,api_key,created_at) VALUES ('cloud','valid','codex','test',0)",
	);
	const scanner = new ExternalCodexScanner(h.repo, async () => ({
		rewritten: 2,
		skippedRetention: 3,
		failed: 4,
	}));
	const summary = await scanner.scan(
		{
			homes: [],
			cloudRoots: [
				{ accountName: "valid", path: h.home },
				{ accountName: "missing", path: h.home },
			],
			invalidCloudRoots: ["malformed"],
		},
		[account],
	);
	expect(await h.tokens()).toBe(107);
	expect(summary.skippedCloudRoots).toEqual([
		{ accountName: "malformed", reason: "invalid" },
		{ accountName: "missing", reason: "no-account" },
	]);
	expect(summary).toMatchObject({
		windowsRewritten: 2,
		windowsSkippedRetention: 3,
		windowsFailed: 4,
		directoriesSkipped: 0,
	});
	h.db.close();
});
test("scanner reports unreadable directories beside readable sources", async () => {
	const h = await harness();
	const locked = join(h.home, "sessions/locked");
	await mkdir(locked);
	await chmod(locked, 0);
	try {
		const summary = await h.scan();
		expect(summary.directoriesSkipped).toBe(1);
		expect(await h.tokens()).toBe(107);
	} finally {
		await chmod(locked, 0o700);
		h.db.close();
	}
});
test("metadata database failures propagate instead of being treated as file failures", async () => {
	const h = await harness();
	const hook = spyOn(h.repo, "saveSource").mockRejectedValue(
		new Error("metadata lease fence failure"),
	);
	try {
		await expect(h.scan()).rejects.toThrow("metadata lease fence failure");
	} finally {
		hook.mockRestore();
		h.db.close();
	}
});

async function realRepository() {
	const { Database } = await import("bun:sqlite");
	const { BunSqlAdapter } = await import(
		"../../../database/src/adapters/bun-sql-adapter"
	);
	const { runMigrations } = await import("../../../database/src/migrations");
	const { ExternalUsageRepository } = await import(
		"../../../database/src/repositories/external-usage.repository"
	);
	const db = new Database(":memory:");
	runMigrations(db);
	return { db, repo: new ExternalUsageRepository(new BunSqlAdapter(db)) };
}
const rolloutLine = (type: string, timestamp: string, payload: unknown) =>
	JSON.stringify({ type, timestamp, payload });
const rollout = (
	id: string,
	provider: string | undefined,
	turns: Array<[model: string, tokens: number]>,
	minute: string,
) =>
	[
		rolloutLine(
			"session_meta",
			`2026-10-18T00:${minute}:00Z`,
			provider === undefined ? { id } : { id, model_provider: provider },
		),
		...turns.flatMap(([model, n], i) => [
			rolloutLine("turn_context", `2026-10-18T00:${minute}:0${i}Z`, {
				model,
			}),
			rolloutLine("event_msg", `2026-10-18T00:${minute}:1${i}Z`, {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: n,
						cached_input_tokens: 0,
						output_tokens: 0,
						reasoning_output_tokens: 0,
						total_tokens: n,
					},
				},
			}),
		]),
	].join("\n");

test("rollouts that ran through a custom provider or a route alias are not counted (#782)", async () => {
	const { db, repo } = await realRepository();
	const home = await mkdtemp(join(tmpdir(), "proxied-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const write = (name: string, body: string) =>
		writeFile(join(home, "sessions", name), body);
	await write(
		"rollout-direct.jsonl",
		rollout("direct", "openai", [["gpt-6-astra", 100]], "01"),
	);
	await write(
		"rollout-legacy.jsonl",
		rollout("legacy", undefined, [["gpt-6-astra", 200]], "02"),
	);
	await write(
		"rollout-proxied.jsonl",
		rollout("proxied", "hov_router", [["gpt-6-astra", 400]], "03"),
	);
	await write(
		"rollout-alias.jsonl",
		rollout(
			"alias",
			"openai",
			[
				["claude-bccf-route-codex-pool-astra", 800],
				["gpt-6-sol", 1600],
			],
			"04",
		),
	);
	const scanner = new ExternalCodexScanner(repo);
	const summary = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(summary.filesScanned).toBe(4);
	const report = await repo.report();
	expect(report.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(1900);
	expect(report.map((row) => row.model).sort()).toEqual([
		"gpt-6-astra",
		"gpt-6-sol",
	]);
	// Skipped rollouts keep their file metadata, so they are not re-read every scan.
	const again = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(again.filesScanned).toBe(0);
	db.close();
});

test("a counted rollout that later shows a custom provider loses its rows (#782)", async () => {
	const { db, repo } = await realRepository();
	const home = await mkdtemp(join(tmpdir(), "proxied-heal-"));
	dirs.push(home);
	await mkdir(join(home, "sessions"));
	const path = join(home, "sessions", "rollout-heal.jsonl");
	const total = async () =>
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0);
	const scanner = new ExternalCodexScanner(repo);
	await writeFile(
		path,
		rollout("heal", undefined, [["gpt-6-astra", 300]], "05"),
	);
	await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(await total()).toBe(300);
	await writeFile(
		path,
		rollout(
			"heal",
			"hov_router",
			[
				["gpt-6-astra", 300],
				["gpt-6-astra", 50],
			],
			"05",
		),
	);
	const second = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(second.filesScanned).toBe(1);
	expect(await total()).toBe(0);
	db.close();
});

test("recent mode skips stat on old dated rollouts while resolving historical parents and tolerating deleted historical parents", async () => {
	const { db, repo } = await realRepository();
	const home = await mkdtemp(join(tmpdir(), "recent-scan-"));
	dirs.push(home);
	const oldDir = join(home, "sessions/2026/09/15");
	const parentDir = join(home, "sessions/2026/10/01");
	const recentDir = join(home, "sessions/2026/12/13");
	await mkdir(oldDir, { recursive: true });
	await mkdir(parentDir, { recursive: true });
	await mkdir(recentDir, { recursive: true });

	const oldPaths: string[] = [];
	for (let i = 0; i < 15; i++) {
		const p = join(oldDir, `rollout-old-${i}.jsonl`);
		oldPaths.push(p);
		await writeFile(p, fixture(`old-${i}`, undefined, 50 + i));
	}
	const parentPath = join(parentDir, "rollout-parent.jsonl");
	await writeFile(
		parentPath,
		[
			rolloutLine("session_meta", "2026-10-01T00:00:00Z", {
				id: "hist-parent",
			}),
			rolloutLine("event_msg", "2026-10-01T00:00:01Z", {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 100,
						output_tokens: 0,
						total_tokens: 100,
					},
				},
			}),
			rolloutLine("event_msg", "2026-10-01T00:00:04Z", {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 200,
						output_tokens: 0,
						total_tokens: 200,
					},
				},
			}),
		].join("\n"),
	);

	const scanner = new ExternalCodexScanner(repo);
	const total = async () =>
		(await repo.report()).reduce((sum, row) => sum + row.totalTokens, 0);

	// Initial full scan indexes every old file and the historical parent.
	const full = await scanner.scan({ homes: [home], cloudRoots: [] });
	expect(full.filesScanned).toBe(16);
	const baselineTokens = await total();

	// Add a recent child forked from the historical parent, replaying parent events
	// at new timestamps (so only parent replay suppression—not SQL dedupe—removes them)
	// plus 25 own tokens.
	const childPath = join(recentDir, "rollout-child.jsonl");
	await writeFile(
		childPath,
		[
			rolloutLine("session_meta", "2026-12-13T00:01:00Z", {
				id: "recent-child",
				forked_from_id: "hist-parent",
			}),
			rolloutLine("event_msg", "2026-12-13T00:02:00Z", {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 100,
						output_tokens: 0,
						total_tokens: 100,
					},
				},
			}),
			rolloutLine("event_msg", "2026-12-13T00:02:03Z", {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 200,
						output_tokens: 0,
						total_tokens: 200,
					},
				},
			}),
			rolloutLine("event_msg", "2026-12-13T00:02:06Z", {
				type: "token_count",
				info: {
					last_token_usage: {
						input_tokens: 25,
						output_tokens: 0,
						total_tokens: 25,
					},
				},
			}),
		].join("\n"),
	);

	const statSpy = spyOn(fs, "stat");
	try {
		const recent = await scanner.scan({ homes: [home], cloudRoots: [] }, [], {
			mode: "recent",
			recentDays: 7,
			nowMs: Date.parse("2026-12-14T00:00:00Z"),
		});
		expect(recent.filesScanned).toBe(1);
		expect(recent.filesDeferred).toBe(0);
		// Parent replay (100+200 tokens) was suppressed via persisted metadata; only the 25 new tokens added.
		expect(await total()).toBe(baselineTokens + 25);
		// None of the untouched 2026/09/15 files were stat'd during the recent pass.
		const statted = new Set(statSpy.mock.calls.map(([p]) => String(p)));
		for (const oldPath of oldPaths) {
			expect(statted.has(oldPath)).toBe(false);
		}
	} finally {
		statSpy.mockRestore();
	}

	// If the historical parent is later deleted from disk, recent mode treats ENOENT
	// as absent (matching full-scan discovery) instead of deferring a new child.
	await rm(parentPath);
	const child2Path = join(recentDir, "rollout-child-2.jsonl");
	await writeFile(
		child2Path,
		[
			JSON.stringify({
				type: "session_meta",
				timestamp: "2026-12-13T10:00:00Z",
				payload: { id: "recent-child-2", forked_from_id: "hist-parent" },
			}),
			JSON.stringify({
				type: "event_msg",
				timestamp: "2026-12-13T10:01:00Z",
				payload: {
					type: "token_count",
					info: {
						last_token_usage: {
							input_tokens: 33,
							output_tokens: 0,
							total_tokens: 33,
						},
					},
				},
			}),
		].join("\n"),
	);
	const afterDelete = await scanner.scan(
		{ homes: [home], cloudRoots: [] },
		[],
		{
			mode: "recent",
			recentDays: 7,
			nowMs: Date.parse("2026-12-14T00:00:00Z"),
		},
	);
	expect(afterDelete.filesScanned).toBe(1);
	expect(afterDelete.filesDeferred).toBe(0);
	expect(await total()).toBe(baselineTokens + 25 + 33);
	db.close();
});
