import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalResetAdvisories } from "./reset-advisories";
import { SignedResetSource } from "./signed-reset-source";

const keys = generateKeyPairSync("ed25519");
const pin = keys.publicKey
	.export({ type: "spki", format: "der" })
	.toString("base64url");
const url = "https://example.org/v1/announcements";
const origin = Date.parse("2031-03-04T04:00:00Z");
const time = (minutes: number) =>
	new Date(origin + minutes * 60000).toISOString();
const notice = {
	id: "news-1",
	product: "codex",
	kind: "reset_announced",
	announcedAt: time(-2),
	expectedAt: time(40),
	expiresAt: time(60),
	sourceUrl: "https://news.example.org/1",
	sourceZone: "-08:00",
	timing: "by",
	plans: null,
	windows: null,
};
const data = {
	version: 1,
	sequence: 1,
	issuedAt: time(0),
	validUntil: time(30),
	advisories: [notice],
};
function envelope(body: unknown, tag = "hov-router/reset-advisories/v1\n") {
	const bytes = Buffer.from(JSON.stringify(body));
	return JSON.stringify({
		payload: bytes.toString("base64url"),
		signature: sign(
			null,
			Buffer.concat([Buffer.from(tag), bytes]),
			keys.privateKey,
		).toString("base64url"),
	});
}
let dir: string;
let now: number;
let reader: LocalResetAdvisories;
let reply: () => Response;
let seen: (RequestInit & { url: string; headers: Headers })[];
const source = () =>
	new SignedResetSource({ url, publicKey: pin }, async (input, init) => {
		seen.push({ ...init, url: input, headers: new Headers(init.headers) });
		return reply();
	});
const make = () => new LocalResetAdvisories(source(), dir, () => now);
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "signed-resets-"));
	now = origin;
	seen = [];
	reply = () =>
		new Response(envelope(data), {
			headers: { ETag: "opaque-id", "Set-Cookie": "id=x" },
		});
	reader = make();
});
afterEach(async () => {
	await reader.stop();
	rmSync(dir, { recursive: true, force: true });
});

test("no GET for missing or invalid pins, mismatched key types or unsafe publisher URLs", () => {
	const rsa = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
		.publicKey.export({ type: "spki", format: "der" })
		.toString("base64url");
	for (const publicKey of ["", `${pin}=`, rsa, "not-a-key"])
		expect(() => new SignedResetSource({ url, publicKey })).toThrow();
	for (const target of [
		"http://example.org",
		`${url}?secret=x`,
		`${url}#ref`,
		"https://user@example.org",
		"file:///ignored",
	])
		expect(
			() => new SignedResetSource({ url: target, publicKey: pin }),
		).toThrow();
	expect(seen).toHaveLength(0);
});

test("a signed replacement is cached; repeated GETs never reflect validators, cookies, dashboard traffic or identity", async () => {
	await Promise.all([reader.refresh(), reader.refresh()]);
	expect(reader.snapshot()).toMatchObject({
		status: "current",
		source: "signed",
		advisories: [notice],
	});
	expect(JSON.stringify(reader.snapshot())).not.toContain(url);
	for (let i = 0; i < 20; i++) reader.snapshot();
	expect(seen.length).toBe(1);
	await reader.refresh();
	expect(seen.length).toBe(2);
	for (const req of seen) {
		expect(req.url).toBe(url);
		expect(req.method).toBe("GET");
		expect(req.redirect).toBe("error");
		expect(req.credentials).toBe("omit");
		expect([...req.headers.keys()].filter((key) => key !== "accept")).toEqual(
			[],
		);
	}
	const corrected = { ...notice, timing: "around" };
	reply = () =>
		new Response(envelope({ ...data, sequence: 2, advisories: [corrected] }));
	await reader.refresh();
	expect(reader.snapshot().advisories).toEqual([corrected]);
	reply = () =>
		new Response(envelope({ ...data, sequence: 3, advisories: [] }));
	await reader.refresh();
	expect(reader.snapshot()).toMatchObject({
		status: "current",
		advisories: [],
	});
	await reader.stop();
	reader = make();
	reply = () => new Response(envelope(data));
	await reader.refresh();
	expect(reader.snapshot()).toMatchObject({
		status: "unavailable",
		advisories: [],
	});
});

test("signature, origin, size, lifetime and format failures cannot install or prolong a bulletin", async () => {
	await reader.refresh();
	const next = { ...data, sequence: 2, advisories: [] };
	const changed = JSON.parse(envelope(next));
	changed.payload = Buffer.from(
		JSON.stringify({ ...next, sequence: 4 }),
	).toString("base64url");
	const other = generateKeyPairSync("ed25519")
		.publicKey.export({ type: "spki", format: "der" })
		.toString("base64url");
	const wrong = new LocalResetAdvisories(
		new SignedResetSource(
			{ url, publicKey: other },
			async () => new Response(envelope(data)),
		),
		dir,
		() => now,
	);
	await wrong.refresh();
	expect(wrong.snapshot().advisories).toEqual([]);
	for (const response of [
		() => new Response(JSON.stringify(changed)),
		() => new Response(envelope(next, "")),
		() => new Response(envelope({ ...next, validUntil: time(31) })),
		() => new Response(envelope({ ...next, issuedAt: time(1) })),
		() => new Response(envelope({ ...next, version: 2 })),
		() => new Response(JSON.stringify(next)),
		() => new Response(" ".repeat(65536) + envelope(next)),
		() =>
			new Response(envelope(next), { status: 302, headers: { Location: url } }),
		() => new Response(envelope(next), { status: 500 }),
	]) {
		reply = response;
		await reader.refresh();
		expect(reader.snapshot()).toMatchObject({
			status: "stale",
			advisories: [notice],
		});
	}
	now = origin + 30 * 60000;
	expect(reader.snapshot().advisories).toEqual([]);
});

test("quiescing aborts and drains a pending pull without waiting for its deadline", async () => {
	const remote = new SignedResetSource(
		{ url, publicKey: pin },
		async (_, init) =>
			new Promise<Response>((_, reject) =>
				init.signal.addEventListener("abort", () =>
					reject(new Error("aborted")),
				),
			),
	);
	reader = new LocalResetAdvisories(remote, dir, () => now);
	const first = reader.start();
	await reader.stop();
	await first;
	await reader.stop();
	expect(reader.snapshot().advisories).toEqual([]);
});

test("account evidence refreshes locally without a second pull and disappears with its notice", async () => {
	let count = 0;
	reader = new LocalResetAdvisories(source(), dir, () => now, {
		collect: async (items) => {
			count++;
			return items.map((item) => ({
				advisoryId: item.id,
				accountId: "local-only",
				status: "unknown" as const,
				observedAt: null,
			}));
		},
	});
	await reader.refresh(false);
	now += 30000;
	await reader.refresh(false);
	expect(reader.snapshot()).toMatchObject({
		observations: [{ accountId: "local-only" }],
	});
	expect(count).toBe(2);
	expect(seen.length).toBe(1);
	reply = () =>
		new Response(envelope({ ...data, sequence: 2, advisories: [] }));
	await reader.refresh();
	expect(reader.snapshot()).toMatchObject({ advisories: [], observations: [] });
	expect(count).toBe(2);
});

test("a publisher backoff delays polling, not expiration", async () => {
	const remote = source();
	reader = new LocalResetAdvisories(remote, dir, () => now);
	await reader.refresh();
	expect(remote.nextPollMs(now)).toBeLessThanOrEqual(330000);
	reply = () =>
		new Response(null, { status: 429, headers: { "retry-after": "2700" } });
	await reader.refresh();
	expect(remote.nextPollMs(now)).toBeGreaterThanOrEqual(2700000);
	now += 1800001;
	expect(reader.snapshot().advisories).toEqual([]);
});
