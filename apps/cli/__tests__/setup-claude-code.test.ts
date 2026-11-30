import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI_PATH = join(import.meta.dir, "..", "src", "main.ts");
const MUST_NOT_OPEN = "/proc/hov-router-must-not-open/setup-claude-code.db";
// Each test starts the CLI from source, which can take several seconds.
const CLI_TEST_TIMEOUT_MS = 60_000;

let dir: string;

function runCLI(args: string[], dbPath = MUST_NOT_OPEN) {
	const proc = Bun.spawnSync(["bun", "run", CLI_PATH, ...args], {
		env: {
			...process.env,
			NODE_ENV: "test",
			HOME: dir,
			CLAUDE_CONFIG_DIR: join(dir, "claude"),
			HOV_ROUTER_DB_PATH: dbPath,
		},
		timeout: 60_000,
	});
	return {
		exitCode: proc.exitCode,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "setup-claude-code-cli-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("--setup-claude-code", () => {
	it(
		"needs --base-url without --enroll, before opening a database",
		() => {
			const result = runCLI(["--setup-claude-code", "laptop"]);
			expect(result.stderr).toContain("needs --base-url");
			expect(result.exitCode).toBe(1);
		},
		CLI_TEST_TIMEOUT_MS,
	);

	it(
		"refuses a plain-http --enroll address without opening a database",
		() => {
			const result = runCLI([
				"--setup-claude-code",
				"laptop",
				"--enroll",
				"http://router.example.ts.net",
			]);
			expect(result.stderr).toContain("must be an https:// address");
			expect(result.exitCode).toBe(1);
		},
		CLI_TEST_TIMEOUT_MS,
	);

	it(
		"refuses its options without the command",
		() => {
			const result = runCLI(["--base-url", "http://localhost:8080"]);
			expect(result.stderr).toContain("go with --setup-claude-code");
			expect(result.exitCode).toBe(1);
		},
		CLI_TEST_TIMEOUT_MS,
	);

	it(
		"creates a key in a scratch database and writes it to Claude Code's settings without printing it",
		() => {
			const dbPath = join(dir, "router.db");
			const result = runCLI(
				[
					"--setup-claude-code",
					"laptop",
					"--base-url",
					"http://localhost:8080/",
				],
				dbPath,
			);
			expect(result.stderr).not.toContain("❌");
			expect(result.exitCode).toBe(0);
			const settingsPath = join(dir, "claude", "settings.json");
			const env = JSON.parse(readFileSync(settingsPath, "utf8")).env;
			expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost:8080");
			const key = String(env.ANTHROPIC_CUSTOM_HEADERS).replace(
				"x-api-key: ",
				"",
			);
			expect(key).toStartWith("btr-");
			expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
			expect(result.stdout).toContain("'laptop' (admin");
			expect(result.stdout).toContain("first key");
			expect(result.stdout + result.stderr).not.toContain(key);

			const db = new Database(dbPath, { readonly: true });
			try {
				const row = db
					.query("SELECT name, role, prefix_last_8 FROM api_keys")
					.get() as { name: string; role: string; prefix_last_8: string };
				expect(row).toEqual({
					name: "laptop",
					role: "admin",
					prefix_last_8: key.slice(-8),
				});
			} finally {
				db.close();
			}
		},
		CLI_TEST_TIMEOUT_MS,
	);
});
