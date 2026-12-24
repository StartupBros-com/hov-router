import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// scripts/run-agy-adapter.sh resolves the hov-router binary at each start of the adapter's user service:
// HOV_ROUTER_AGY_ADAPTER_BIN, else the deploy's pin file, else PATH. Each fake binary answers the
// `agy-adapter --help` probe the way a real build does and otherwise prints its name and arguments, so a test
// sees which binary ran and what it was given.
const script = join(import.meta.dir, "..", "run-agy-adapter.sh");
const root = mkdtempSync(join(tmpdir(), "run-agy-adapter-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fakeBin(dir: string, name: string, hasAdapter = true): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, name);
	const probe = hasAdapter
		? 'if [ "$1" = agy-adapter ] && [ "$2" = --help ]; then echo "usage"; exit 0; fi'
		: // What 8.2.0 does: the CLI rejects the subcommand while parsing arguments.
			'if [ "$1" = agy-adapter ]; then echo "unknown argument: agy-adapter" >&2; exit 1; fi';
	writeFileSync(path, `#!/bin/sh\n${probe}\necho "${name} $*"\n`);
	chmodSync(path, 0o755);
	return path;
}

function run(env: Record<string, string>, args: string[] = []) {
	const r = spawnSync("/bin/sh", [script, ...args], {
		encoding: "utf8",
		env: { PATH: "/usr/bin:/bin", ...env },
	});
	return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr };
}

const pathDir = join(root, "path");
const withPath = `${pathDir}:/usr/bin:/bin`;
const pinned = fakeBin(join(root, "deploy"), "hov-router-v9.9.9-live");
const older = fakeBin(join(root, "deploy"), "hov-router-v9.9.8-previous");
fakeBin(pathDir, "hov-router");
const override = fakeBin(join(root, "override"), "custom-hov-router");
const withoutAdapter = fakeBin(
	join(root, "deploy"),
	"hov-router-v8.2.0-live",
	false,
);
const missingPin = join(root, "no-such-pin.conf");

function pinFile(name: string, body: string): string {
	const path = join(root, name);
	writeFileSync(path, body);
	return path;
}

const pin = pinFile(
	"50-pinned-build.conf",
	[
		"# BEGIN hov-router managed deployment",
		"[Service]",
		`Environment=HOV_ROUTER_BIN=${older}`,
		"Environment=HOV_ROUTER_SCHEMA_DIGEST=abc",
		`Environment=HOV_ROUTER_BIN=${pinned}`,
		"Environment=HOV_ROUTER_MANAGED_TIMING=1",
		"",
	].join("\n"),
);

describe("run-agy-adapter.sh", () => {
	test("runs the build the deploy pinned (its last HOV_ROUTER_BIN line) with the arguments passed through", () => {
		const r = run({ HOV_ROUTER_PIN_PATH: pin, PATH: withPath }, [
			"--port",
			"8793",
		]);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("hov-router-v9.9.9-live agy-adapter --port 8793");
		expect(r.stderr).toContain(`from ${pin}`);
	});

	test("a quoted pin value resolves the same way", () => {
		const quoted = pinFile(
			"quoted.conf",
			`[Service]\nEnvironment="HOV_ROUTER_BIN=${pinned}"\n`,
		);
		const r = run({ HOV_ROUTER_PIN_PATH: quoted });
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("hov-router-v9.9.9-live agy-adapter");
	});

	test("HOV_ROUTER_AGY_ADAPTER_BIN wins over the pin and PATH", () => {
		const r = run({
			HOV_ROUTER_AGY_ADAPTER_BIN: override,
			HOV_ROUTER_PIN_PATH: pin,
			PATH: withPath,
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("custom-hov-router agy-adapter");
	});

	test("without a pin it uses hov-router on PATH", () => {
		const r = run({ HOV_ROUTER_PIN_PATH: missingPin, PATH: withPath }, [
			"--mode",
			"default",
		]);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("hov-router agy-adapter --mode default");
		expect(r.stderr).toContain("from PATH");
	});

	test("a pinned build without the agy-adapter command exits 78 and never starts it", () => {
		const old = pinFile(
			"old.conf",
			`[Service]\nEnvironment=HOV_ROUTER_BIN=${withoutAdapter}\n`,
		);
		const r = run({ HOV_ROUTER_PIN_PATH: old, PATH: withPath }, [
			"--port",
			"8793",
		]);
		expect(r.status).toBe(78);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain(`${withoutAdapter} (from ${old})`);
		expect(r.stderr).toContain("unknown argument: agy-adapter");
	});

	test("a probe killed from outside exits 75, so the service tries again instead of staying down", () => {
		for (const [signal, status] of [
			["TERM", 75],
			["KILL", 75],
			// A build that crashes by itself does so every time: the service stops.
			["ILL", 78],
		] as const) {
			const killed = join(root, "deploy", `killed-${signal}`);
			writeFileSync(killed, `#!/bin/sh\nkill -${signal} $$\n`);
			chmodSync(killed, 0o755);
			const r = run({ HOV_ROUTER_AGY_ADAPTER_BIN: killed });
			expect(r.status).toBe(status);
			expect(r.stdout).toBe("");
		}
	});

	test("a pin naming a build the deploy already deleted exits 78 instead of trying PATH", () => {
		const stale = pinFile(
			"stale.conf",
			`[Service]\nEnvironment=HOV_ROUTER_BIN=${join(root, "deploy", "pruned-build")}\n`,
		);
		const r = run({ HOV_ROUTER_PIN_PATH: stale, PATH: withPath });
		expect(r.status).toBe(78);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("pruned-build");
		expect(r.stderr).toContain("missing or not executable");
	});

	test("an override that cannot run exits 78 instead of trying the pin", () => {
		const r = run({
			HOV_ROUTER_AGY_ADAPTER_BIN: join(root, "absent"),
			HOV_ROUTER_PIN_PATH: pin,
		});
		expect(r.status).toBe(78);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("(from HOV_ROUTER_AGY_ADAPTER_BIN)");
	});

	test("nothing to run exits 78 and names every source it checked", () => {
		const r = run({ HOV_ROUTER_PIN_PATH: missingPin });
		expect(r.status).toBe(78);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("HOV_ROUTER_AGY_ADAPTER_BIN is unset");
		expect(r.stderr).toContain(missingPin);
		expect(r.stderr).toContain("PATH has none");
	});

	// Read, not run: on a deployed host the default pin names the live build, which a test must not start.
	test("the pin path defaults to the deploy's drop-in", () => {
		expect(readFileSync(script, "utf8")).toContain(
			"pin=${HOV_ROUTER_PIN_PATH:-/etc/systemd/system/hov-router.service.d/50-pinned-build.conf}",
		);
	});
});
