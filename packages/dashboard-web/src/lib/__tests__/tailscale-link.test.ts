import { describe, expect, it } from "bun:test";
import {
	parseTailscaleDashboardOrigin,
	tailscaleDashboardLink,
} from "../tailscale-link";

const origin = "https://router.example.ts.net";

describe("parseTailscaleDashboardOrigin", () => {
	it("reads a bare https origin from a /health body", () => {
		expect(
			parseTailscaleDashboardOrigin({
				status: "degraded",
				tailscaleDashboardOrigin: origin,
			}),
		).toBe(origin);
	});

	it("is null when unset, for an older router, or for anything but a bare https origin", () => {
		for (const body of [
			null,
			"text",
			{},
			{ tailscaleDashboardOrigin: null },
			{ tailscaleDashboardOrigin: 1 },
			{ tailscaleDashboardOrigin: "" },
			{ tailscaleDashboardOrigin: "http://router.example.ts.net" },
			{ tailscaleDashboardOrigin: `${origin}/` },
			{ tailscaleDashboardOrigin: `${origin}/accounts` },
			{ tailscaleDashboardOrigin: "javascript:alert(1)" },
			{ tailscaleDashboardOrigin: "router.example.ts.net" },
		])
			expect(parseTailscaleDashboardOrigin(body)).toBeNull();
	});
});

describe("tailscaleDashboardLink", () => {
	it("links to the same page on the Tailscale origin", () => {
		expect(
			tailscaleDashboardLink(origin, "http://localhost:8788", "/accounts"),
		).toBe(`${origin}/accounts`);
	});

	it("offers no link without an origin or when already on it", () => {
		expect(
			tailscaleDashboardLink(null, "http://localhost:8788", "/"),
		).toBeNull();
		expect(tailscaleDashboardLink(origin, origin, "/accounts")).toBeNull();
	});

	it("keeps the Tailscale host whatever the current path holds", () => {
		for (const pathname of ["//attacker.example/x", "/@attacker.example", ""]) {
			const link = tailscaleDashboardLink(
				origin,
				"http://localhost:8788",
				pathname,
			);
			expect(link).not.toBeNull();
			expect(new URL(link as string).origin).toBe(origin);
		}
	});
});
