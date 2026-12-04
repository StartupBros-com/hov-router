import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account } from "../../api";
import { Dialog } from "../ui/dialog";
import {
	CodexAutoRedeemPanel,
	weeklyWindowReadsFull,
} from "./CodexAutoRedeemDialog";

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
