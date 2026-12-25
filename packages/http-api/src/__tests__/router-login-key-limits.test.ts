/**
 * A Tailscale login (#1068) is dashboard admin, but it cannot leave itself an
 * admin key that outlives its place on the allowed list, turn authentication
 * off, or take a heap snapshot (#1084). These run the real router, auth
 * service, key handlers and an SQLite database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateApiKey } from "@hov-router/cli-commands";
import { DatabaseFactory, type DatabaseOperations } from "@hov-router/database";
import { TAILSCALE_DASHBOARD_HEADER } from "@hov-router/http-common";
import type { ApiKeyRole } from "@hov-router/types";
import { APIRouter } from "../router";
import { AuthService } from "../services/auth-service";
import { createTailscaleDashboardVerifier } from "../services/tailscale-dashboard-auth";
import type { APIContext } from "../types";

const secret = Buffer.alloc(32, 21);
const origin = "https://router.example.ts.net";

let dir: string;
let dbOps: DatabaseOperations;
let router: APIRouter;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "login-key-limits-"));
	DatabaseFactory.initialize(join(dir, "router.db"));
	dbOps = DatabaseFactory.getInstance();
	router = new APIRouter({ config: {}, dbOps } as unknown as APIContext, {
		dashboardIdentityVerifier: createTailscaleDashboardVerifier(secret),
	});
});

afterEach(async () => {
	await DatabaseFactory.reset();
	rmSync(dir, { recursive: true, force: true });
});

function proof(method: string, path: string): string {
	const payload = Buffer.from(
		JSON.stringify({
			login: "operator@example.com",
			origin,
			method,
			path,
			issuedAt: Date.now(),
		}),
	).toString("base64url");
	const signature = createHmac("sha256", secret)
		.update(`hov-router/tailscale-dashboard/v1\n${payload}`)
		.digest("base64url");
	return `v1.${payload}.${signature}`;
}

async function send(
	path: string,
	method: string,
	caller: { login: true } | { key: string },
	body?: unknown,
): Promise<Response> {
	const headers = new Headers({ origin });
	if ("login" in caller) {
		headers.set(TAILSCALE_DASHBOARD_HEADER, proof(method, path));
	} else {
		headers.set("x-api-key", caller.key);
	}
	if (body !== undefined) headers.set("content-type", "application/json");
	const url = new URL(`http://localhost${path}`);
	const response = await router.handleRequest(
		url,
		new Request(url, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	);
	if (!response) throw new Error(`No route for ${method} ${path}`);
	return response;
}

const LOGIN = { login: true } as const;
const create = (
	caller: { login: true } | { key: string },
	name: string,
	role: ApiKeyRole,
) => send("/api/api-keys", "POST", caller, { name, role });
const setRole = (
	caller: { login: true } | { key: string },
	id: string,
	role: ApiKeyRole,
) => send(`/api/api-keys/${id}/role`, "PATCH", caller, { role });
const toggle = (
	caller: { login: true } | { key: string },
	name: string,
	action: "enable" | "disable",
) =>
	send(`/api/api-keys/${encodeURIComponent(name)}/${action}`, "POST", caller);
const remove = (caller: { login: true } | { key: string }, name: string) =>
	send(`/api/api-keys/${encodeURIComponent(name)}`, "DELETE", caller);

async function hostKey(name: string, role: ApiKeyRole, active = true) {
	const key = await generateApiKey(dbOps, name, role);
	if (!active) await dbOps.disableApiKey(key.id);
	return key;
}

async function errorOf(response: Response): Promise<string> {
	return ((await response.json()) as { error: string }).error;
}

describe("a Tailscale login and API keys", () => {
	it("creates API-only keys but not admin keys; an admin key still creates both", async () => {
		const admin = await hostKey("host-admin", "admin");

		const refused = await create(LOGIN, "laptop-admin", "admin");
		expect(refused.status).toBe(403);
		expect(await errorOf(refused)).toContain(
			"hov-router --generate-api-key <name> --admin",
		);
		expect(await dbOps.getApiKeyByName("laptop-admin")).toBeNull();

		const apiOnly = await create(LOGIN, "laptop", "api-only");
		expect(apiOnly.status).toBe(201);
		expect((await dbOps.getApiKeyByName("laptop"))?.role).toBe("api-only");

		expect(
			(await create({ key: admin.apiKey }, "second-admin", "admin")).status,
		).toBe(201);
	});

	it("cannot create the first key of a router with no active key", async () => {
		for (const role of ["api-only", "admin"] as const) {
			const refused = await create(LOGIN, `first-${role}`, role);
			expect(refused.status).toBe(403);
			expect(await errorOf(refused)).toContain(
				"hov-router --generate-api-key <name> --admin",
			);
		}
		expect(await dbOps.countAllApiKeys()).toBe(0);
	});

	it("cannot bypass first-key refusal with a dummy x-api-key or Authorization header when no keys exist", async () => {
		const url = new URL("http://localhost/api/api-keys");
		const attempts: Array<Record<string, string>> = [
			// Dummy key with a valid Tailscale dashboard proof
			{
				origin,
				[TAILSCALE_DASHBOARD_HEADER]: proof("POST", "/api/api-keys"),
				"x-api-key": "dummy-key",
			},
			{
				origin,
				[TAILSCALE_DASHBOARD_HEADER]: proof("POST", "/api/api-keys"),
				authorization: "Bearer dummy-key",
			},
			// Dummy key without a Tailscale dashboard proof (e.g. guard omitted proof)
			{
				"x-api-key": "dummy-key",
			},
			{
				authorization: "Bearer dummy-key",
			},
			// Empty or malformed credential headers must fail closed too
			{
				"x-api-key": "",
			},
			{
				authorization: "Basic dummy",
			},
		];
		for (const extraHeaders of attempts) {
			const headers = new Headers({
				"content-type": "application/json",
				...extraHeaders,
			});
			const response = await router.handleRequest(
				url,
				new Request(url, {
					method: "POST",
					headers,
					body: JSON.stringify({ name: "escalated-admin", role: "admin" }),
				}),
			);
			expect(response?.status).toBe(401);
		}
		expect(await dbOps.countAllApiKeys()).toBe(0);
	});

	it("can make a key API-only but not admin; an admin key still promotes", async () => {
		const admin = await hostKey("host-admin", "admin");
		const second = await hostKey("second-admin", "admin");
		const laptop = await hostKey("laptop", "api-only");

		const refused = await setRole(LOGIN, laptop.id, "admin");
		expect(refused.status).toBe(403);
		expect((await dbOps.getApiKey(laptop.id))?.role).toBe("api-only");

		expect((await setRole(LOGIN, second.id, "api-only")).status).toBe(200);
		expect((await dbOps.getApiKey(second.id))?.role).toBe("api-only");

		expect(
			(await setRole({ key: admin.apiKey }, laptop.id, "admin")).status,
		).toBe(200);
		expect((await dbOps.getApiKey(laptop.id))?.role).toBe("admin");
	});

	it("re-enables API-only keys but not admin keys; an admin key still re-enables both", async () => {
		const admin = await hostKey("host-admin", "admin");
		await hostKey("old-admin", "admin", false);
		await hostKey("old-laptop", "api-only", false);

		const refused = await toggle(LOGIN, "old-admin", "enable");
		expect(refused.status).toBe(403);
		expect((await dbOps.getApiKeyByName("old-admin"))?.isActive).toBe(false);

		expect((await toggle(LOGIN, "old-laptop", "enable")).status).toBe(200);
		expect((await dbOps.getApiKeyByName("old-laptop"))?.isActive).toBe(true);

		expect(
			(await toggle({ key: admin.apiKey }, "old-admin", "enable")).status,
		).toBe(200);
		expect((await dbOps.getApiKeyByName("old-admin"))?.isActive).toBe(true);
	});

	it("disables and deletes keys, but never the router's last active key", async () => {
		const admin = await hostKey("host-admin", "admin");
		await hostKey("laptop", "api-only");

		expect((await toggle(LOGIN, "laptop", "disable")).status).toBe(200);
		expect((await remove(LOGIN, "laptop")).status).toBe(200);

		const disable = await toggle(LOGIN, "host-admin", "disable");
		expect(disable.status).toBe(403);
		expect(await errorOf(disable)).toContain("last active key");
		const del = await remove(LOGIN, "host-admin");
		expect(del.status).toBe(403);
		expect((await dbOps.getApiKeyByName("host-admin"))?.isActive).toBe(true);

		expect(
			(await toggle({ key: admin.apiKey }, "host-admin", "disable")).status,
		).toBe(200);
		expect(await dbOps.countActiveApiKeys()).toBe(0);
	});

	for (const action of ["disable", "delete"] as const) {
		it(`concurrent ${action} requests leave one active key`, async () => {
			await hostKey("admin-a", "admin");
			await hostKey("admin-b", "admin");

			const run = (name: string) =>
				action === "disable"
					? toggle(LOGIN, name, "disable")
					: remove(LOGIN, name);
			const statuses = (
				await Promise.all([run("admin-a"), run("admin-b")])
			).map((response) => response.status);

			expect(statuses.sort()).toEqual([200, 403]);
			expect(await dbOps.countActiveApiKeys()).toBe(1);
		});
	}

	it("cannot take a heap snapshot by any method; other debug routes still answer", async () => {
		await hostKey("host-admin", "admin");

		for (const method of ["GET", "POST"]) {
			const refused = await send("/api/debug/snapshot", method, LOGIN);
			expect(refused.status).toBe(403);
			expect(await errorOf(refused)).toContain("admin key");
		}
		expect((await send("/api/debug/cache-pacing", "GET", LOGIN)).status).toBe(
			200,
		);
	});

	it("leaves the heap snapshot to admin keys", async () => {
		const auth = new AuthService(dbOps);
		const path = "/api/debug/snapshot";
		expect(
			(await auth.authorizeEndpoint({ role: "admin" }, path, "GET")).authorized,
		).toBe(true);
		expect(
			await auth.authorizeEndpoint(
				{
					role: "admin",
					dashboardIdentity: {
						provider: "tailscale",
						login: "operator@example.com",
					},
				},
				path,
				"GET",
			),
		).toMatchObject({ authorized: false, status: 403 });
	});
});
