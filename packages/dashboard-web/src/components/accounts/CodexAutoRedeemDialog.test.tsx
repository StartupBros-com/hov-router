import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account } from "../../api";
import { Dialog } from "../ui/dialog";
import {
	CodexAutoRedeemPanel,
	weeklyWindowReadsFull,
} from "./CodexAutoRedeemDialog";
import { resetAccount } from "./reset-account-fixture";

const noop = () => {};

function text(html: string): string {
	return html
		.replace(/<[^>]+>/g, " ")
		.replace(/&#x27;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

function panel(weeklyFull: boolean): string {
	return text(
		renderToStaticMarkup(
			<Dialog open={false}>
				<CodexAutoRedeemPanel
					accountName="pro-primary"
					weeklyFull={weeklyFull}
					onConfirm={noop}
					onClose={noop}
				/>
			</Dialog>,
		),
	);
}

describe("CodexAutoRedeemPanel", () => {
	it("says what the switch spends, when, and that it cannot be undone", () => {
		const out = panel(false);
		expect(out).toContain("Use banked resets automatically on pro-primary?");
		expect(out).toContain(
			"spend one banked reset by itself when this account's weekly limit is full and its own reset is more than an hour away",
		);
		expect(out).toContain("A spent reset cannot be given back.");
		expect(out).toContain(
			"waits for a usage check to show room in the weekly limit before it can spend another",
		);
		expect(out).toContain("No, go back");
		expect(out).toContain("Turn on");
	});

	it("offers to leave the switch off only when enabling could spend before a possible refill", () => {
		const now = Date.now();
		const time = (min: number) => new Date(now + min * 60_000).toISOString();
		const render = (minutes: number) =>
			text(
				renderToStaticMarkup(
					<Dialog open={false}>
						<CodexAutoRedeemPanel
							accountName="North"
							weeklyFull
							onConfirm={noop}
							onClose={noop}
							timing={{
								account: {
									...resetAccount(now, "north", "North", 100, {
										tracked: true,
										availableCount: 1,
										applicableCount: null,
										soonestExpiresAt: now + 7200000,
										doesNotExpire: false,
										appliesNow: false,
										observedAt: now - 1000,
										stale: false,
									}),
									usageData: {
										seven_day: { utilization: 100, resets_at: time(minutes) },
									},
								},
								bulletin: {
									status: "current",
									issuedAt: time(-2),
									validUntil: time(10),
									advisories: [
										{
											id: "a",
											kind: "reset_announced",
											product: "codex",
											sourceUrl: "https://example.org",
											announcedAt: time(-60),
											expectedAt: time(20),
											expiresAt: time(50),
											timing: "at",
											sourceZone: "+00:00",
											windows: ["seven_day"],
											plans: null,
										},
									],
								},
							}}
						/>
					</Dialog>,
				),
			);
		expect(render(120)).toContain("Codex reset expected at");
		expect(render(120)).toContain("Keep off for now");
		expect(render(120)).toContain("Turn on");
		expect(render(59)).not.toContain("Keep off for now");
	});

	it("warns only when the weekly window already reads full", () => {
		expect(panel(false)).not.toContain("within the next couple of minutes");
		expect(panel(true)).toContain(
			"weekly usage already reads 100% or more. The router may spend a banked reset within the next couple of minutes.",
		);
	});
});

describe("weeklyWindowReadsFull", () => {
	const account = (usageData: unknown) => ({ usageData }) as unknown as Account;
	it("reads seven_day utilization of 100 or more only", () => {
		expect(
			weeklyWindowReadsFull(
				account({ seven_day: { utilization: 100, resets_at: null } }),
			),
		).toBe(true);
		expect(
			weeklyWindowReadsFull(
				account({ seven_day: { utilization: 99, resets_at: null } }),
			),
		).toBe(false);
		expect(
			weeklyWindowReadsFull(
				account({ five_hour: { utilization: 100, resets_at: null } }),
			),
		).toBe(false);
		expect(weeklyWindowReadsFull(account(null))).toBe(false);
		expect(weeklyWindowReadsFull(account(undefined))).toBe(false);
	});
});
