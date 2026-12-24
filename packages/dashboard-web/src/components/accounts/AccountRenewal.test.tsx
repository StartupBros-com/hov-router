import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog } from "../ui/dialog";
import { AccountRenewalForm } from "./AccountRenewalDialog";
import { renewalLabel } from "./renewal-label";

const NOW = Date.UTC(2026, 11, 14, 19);
const NY = "America/New_York";

describe("renewalLabel (#1274)", () => {
	it("labels a hand-set date with the next renewal and days to go", () => {
		expect(renewalLabel({ renewalDate: "2026-08-18" }, NOW, NY)).toEqual({
			text: "Renews Dec 18 (in 4 days)",
			title: "Next renewal 2026-12-18, repeating monthly. Set by hand.",
		});
	});

	it("adds the year outside the current one and says today and tomorrow", () => {
		expect(renewalLabel({ renewalDate: "2026-08-12" }, NOW, NY)?.text).toBe(
			"Renews Jan 12, 2027 (in 29 days)",
		);
		expect(renewalLabel({ renewalDate: "2026-11-14" }, NOW, NY)?.text).toBe(
			"Renews Dec 14 (today)",
		);
		expect(
			renewalLabel(
				{ renewalDate: "2025-12-15", renewalInterval: "yearly" },
				NOW,
				NY,
			),
		).toEqual({
			text: "Renews Dec 15 (tomorrow)",
			title: "Next renewal 2026-12-15, repeating yearly. Set by hand.",
		});
	});

	it("marks a passed ChatGPT period end as an estimate", () => {
		const label = renewalLabel(
			{ subscriptionActiveUntil: Date.UTC(2026, 9, 13, 0, 4, 9) },
			NOW,
			NY,
		);
		expect(label?.text).toBe("Renews ~Jan 12, 2027 (in 29 days)");
		expect(label?.title).toContain("Estimated next renewal 2027-01-12");
	});

	it("shows a future ChatGPT period end as reported", () => {
		expect(
			renewalLabel(
				{ subscriptionActiveUntil: Date.UTC(2026, 11, 20, 12) },
				NOW,
				NY,
			),
		).toEqual({
			text: "Renews Dec 20 (in 6 days)",
			title: "The paid period the ChatGPT sign-in reported ends 2026-12-20.",
		});
	});

	it("lets a hand-set date win over the ChatGPT period end", () => {
		expect(
			renewalLabel(
				{
					renewalDate: "2026-08-18",
					subscriptionActiveUntil: Date.UTC(2026, 11, 20, 12),
				},
				NOW,
				NY,
			)?.text,
		).toBe("Renews Dec 18 (in 4 days)");
	});

	it("is null when nothing is known or the stored value is corrupt", () => {
		expect(renewalLabel({}, NOW, NY)).toBeNull();
		expect(renewalLabel({ renewalDate: "18" }, NOW, NY)).toBeNull();
	});
});

function render(
	props: Partial<Parameters<typeof AccountRenewalForm>[0]> = {},
): string {
	return renderToStaticMarkup(
		<Dialog open>
			<AccountRenewalForm
				accountName="pro-tertiary"
				initialDate={null}
				initialInterval={null}
				onClose={() => {}}
				onSave={() => {}}
				{...props}
			/>
		</Dialog>,
	);
}

describe("AccountRenewalForm", () => {
	it("prefills the stored date and interval", () => {
		const html = render({
			initialDate: "2026-08-18",
			initialInterval: "yearly",
		});
		expect(html).toContain('type="date"');
		expect(html).toContain('value="2026-08-18"');
		expect(html).toContain(
			'<option value="yearly" selected="">Yearly</option>',
		);
	});

	it("defaults to an empty monthly date and offers Clear only for a stored one", () => {
		const empty = render();
		expect(empty).toContain(
			'<option value="monthly" selected="">Monthly</option>',
		);
		expect(empty).not.toContain('data-test="renewal-clear"');
		expect(render({ initialDate: "2026-08-18" })).toContain(
			'data-test="renewal-clear"',
		);
	});

	it("shows the ChatGPT period end only when one is known", () => {
		expect(render({ syncedPeriodEnd: "2026-10-12" })).toContain(
			"reported a paid period ending 2026-10-12",
		);
		expect(render()).not.toContain('data-test="renewal-synced"');
	});

	it("surfaces the server error", () => {
		const html = render({ error: "date must be a real calendar date" });
		expect(html).toContain('role="alert"');
		expect(html).toContain("date must be a real calendar date");
	});
});
