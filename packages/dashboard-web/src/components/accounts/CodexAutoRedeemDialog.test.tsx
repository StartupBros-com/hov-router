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
			"Spend one banked reset when weekly usage reaches 100% and the scheduled refill is at least an hour away.",
		);
		expect(out).toContain("A spent reset cannot be given back.");
		expect(out).toContain(
			"Another reset requires a usage check showing room first.",
		);
		expect(out).toContain("No, go back");
		expect(out).toContain("Turn on");
	});

	it("offers to leave the switch off only when enabling could spend before a possible refill", () => {
		const now = Date.now();
		const time = (min: number) => new Date(now + min * 60_000).toISOString();
		const render = (minutes: number, expiryMinutes: number | null = 120) =>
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
										soonestExpiresAt:
											expiryMinutes == null
												? null
												: now + expiryMinutes * 60_000,
										doesNotExpire: expiryMinutes == null,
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
		expect(render(120, 26)).toContain("Your banked reset expires");
		expect(render(120, 26)).not.toContain("Waiting could save one reset");
		expect(render(120, null)).toContain("Waiting could save one reset");
	});

	const choices = (supportsWait?: boolean, supportsOnDemand?: boolean) =>
		renderToStaticMarkup(
			<Dialog open={false}>
				<CodexAutoRedeemPanel
					accountName="North"
					weeklyFull
					supportsWait={supportsWait}
					supportsOnDemand={supportsOnDemand}
					onConfirm={noop}
					onClose={noop}
				/>
			</Dialog>,
		);

	it("offers mutually exclusive timing choices and defaults to immediate", () => {
		const html = choices(true, true);
		const out = text(html);
		expect(html.match(/type="radio"/g)).toHaveLength(3);
		expect(html.match(/name="codex-auto-redeem-timing"/g)).toHaveLength(3);
		expect(html.match(/checked=""/g)).toHaveLength(1);
		const selectedInput = html
			.split("<input ")
			.find((part) => part.split("/>")[0]?.includes('checked=""'));
		expect(selectedInput?.split("/>")[0]).toContain('value="immediate"');
		expect(out).toContain("Wait for announced refills");
		expect(out).toContain("up to 24 hours past the expected refill time");
		expect(out).toContain("On demand");
		expect(out).toContain("recent eligible request was blocked by quota");
	});

	it("only shows choices the server supports", () => {
		expect(choices()).not.toContain('type="radio"');
		expect(text(choices(true))).toContain("Wait for announced refills");
		expect(text(choices(true))).not.toContain("On demand");
		expect(text(choices(false, true))).toContain("On demand");
		expect(text(choices(false, true))).not.toContain(
			"Wait for announced refills",
		);
	});

	it("warns only when the weekly window already reads full", () => {
		expect(panel(false)).not.toContain("within the next couple of minutes");
		expect(panel(true)).toContain(
			"Already at 100% weekly usage. A reset may be spent within the next couple of minutes.",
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
