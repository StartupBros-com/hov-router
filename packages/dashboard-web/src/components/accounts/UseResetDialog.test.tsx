import { describe, expect, it } from "bun:test";
import type { BankedResets, RedeemResetResponse } from "@hov-router/types";
import { renderToStaticMarkup } from "react-dom/server";
import type { Account } from "../../api";
import type { RedeemResetAnswer } from "../../lib/redeem-reset";
import { Dialog } from "../ui/dialog";
import { resetAccount } from "./reset-account-fixture";
import type { ResetFlowState } from "./reset-redemption-flow";
import { UseResetDialog, UseResetPanel } from "./UseResetDialog";

const ID = "3f2b8c1e-7a4d-4b9e-9c21-5d6e7f8a9b0c";
const NOW = Date.UTC(2026, 10, 3, 12, 0);
const NOV_30 = Date.UTC(2026, 10, 30);
const WEEK_RESET = Date.UTC(2026, 10, 9, 14, 0);
const BANNED =
	/applies now|bonus|free|claim|(?<!al)ready|recommended|today|you can/i;
/** Any wording built on OpenAI's applicable count, which does not tell whether a reset will work (#772). */
const APPLICABILITY =
	/would help|expected to help|expect a reset|did not say whether|nothing needed a reset|usable|applies|applicable|would work/i;

const resets: BankedResets = {
	tracked: true,
	availableCount: 2,
	applicableCount: 2,
	soonestExpiresAt: NOV_30,
	doesNotExpire: false,
	appliesNow: true,
	stale: false,
	observedAt: NOW,
};

function flow(
	phase: ResetFlowState["phase"],
	answer: RedeemResetAnswer | null = null,
): ResetFlowState {
	return { requestId: ID, phase, answer };
}

function response(
	overrides: Partial<RedeemResetResponse> = {},
): RedeemResetAnswer {
	return {
		kind: "result",
		response: {
			requestId: ID,
			accountId: "acc-1",
			state: "done",
			outcome: "reset",
			windowsReset: 2,
			spend: "spent",
			availableBefore: 2,
			availableAfter: 1,
			requestedAt: NOW,
			completedAt: NOW + 1_000,
			...overrides,
		},
	};
}

function render(
	state: ResetFlowState,
	props: Partial<Parameters<typeof UseResetPanel>[0]> = {},
): string {
	return renderToStaticMarkup(
		<Dialog open>
			<UseResetPanel
				accountName="codex-pro-1"
				resets={resets}
				windows={[{ label: "Weekly", resetsAt: WEEK_RESET }]}
				flow={state}
				now={NOW}
				onConfirm={() => {}}
				onClose={() => {}}
				{...props}
			/>
		</Dialog>,
	);
}

/** Visible text, with React's entity escapes decoded. */
function text(html: string): string {
	return html
		.replace(/<[^>]+>/g, " ")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

/** Each button's opening tag and label, in document order. */
function buttons(html: string): Array<{ tag: string; label: string }> {
	return [...html.matchAll(/(<button\b[^>]*>)([\s\S]*?)<\/button>/g)].map(
		(match) => ({ tag: match[1], label: text(match[2]) }),
	);
}

const minute = 60_000;
const iso = (minutes: number) => new Date(NOW + minutes * minute).toISOString();
const timingAccount = resetAccount(NOW, "acc-1", "codex-pro-1", 100, {
	...resets,
	appliesNow: false,
	applicableCount: 0,
});
const announcement = {
	id: "refill",
	kind: "reset_announced",
	product: "codex",
	sourceUrl: "https://example.org/reset",
	sourceZone: "+00:00",
	announcedAt: iso(-90),
	expectedAt: iso(20),
	expiresAt: iso(90),
	timing: "by",
	plans: null,
	windows: null,
} as const;
const bulletin = {
	status: "current" as const,
	issuedAt: iso(-1),
	validUntil: iso(25),
	advisories: [announcement],
};

describe("Reset timing at the point of use", () => {
	it("offers waiting before an unconfirmed refill without blocking manual use or relying on the applicable count", () => {
		const html = render(flow("confirm"), {
			resets: timingAccount.bankedResets,
			timing: { account: timingAccount, bulletin },
		});
		expect(text(html)).toContain("Codex reset expected by");
		expect(html).toContain(announcement.expectedAt);
		expect(text(html)).toContain("Eligibility unconfirmed");
		expect(buttons(html).map((b) => b.label)).toEqual([
			"Wait for now",
			"Use 1 reset",
		]);
		expect(buttons(html)[0].tag).toContain("autofocus");
		expect(buttons(html)[1].tag).not.toMatch(/\sdisabled(?:\s|=|>)/);
	});

	it("warns instead of suggesting a wait through expiry or while automatic use is on", () => {
		for (const minutes of [10, 20, 25]) {
			const credit = { ...resets, soonestExpiresAt: NOW + minutes * minute };
			const out = text(
				render(flow("confirm"), {
					resets: credit,
					timing: {
						account: { ...timingAccount, bankedResets: credit },
						bulletin,
					},
				}),
			);
			expect(out).toContain("Your banked reset expires");
			expect(out).not.toContain("Wait for now");
			expect(out).toContain("Use 1 reset");
		}
		const armed = text(
			render(flow("confirm"), {
				timing: {
					account: { ...timingAccount, codexAutoRedeemEnabled: true },
					bulletin,
				},
			}),
		);
		expect(armed).toContain("Automatic use is on");
		expect(armed).not.toContain("Wait for now");
	});

	it("ignores stale or missing evidence, unrelated scopes, open requests and no longer exhausted accounts", () => {
		for (const credit of [
			{ ...resets, stale: true },
			{ ...resets, tracked: false },
			{ ...resets, availableCount: null },
			{ ...resets, availableCount: 0 },
			{ ...resets, observedAt: NOW - 11 * minute },
			{ ...resets, observedAt: null },
			{ ...resets, soonestExpiresAt: null },
			{ ...resets, soonestExpiresAt: NOW },
			{ ...resets, lastAutomaticUse: unanswered.lastAutomaticUse },
		]) {
			expect(
				text(
					render(flow("confirm"), {
						timing: {
							account: { ...timingAccount, bankedResets: credit },
							bulletin,
						},
					}),
				),
			).not.toContain("Codex reset expected");
		}
		for (const changed of [
			{ status: "stale" as const },
			{ validUntil: iso(0) },
			{ advisories: [] },
			{ advisories: [{ ...announcement, expiresAt: iso(0) }] },
			{ issuedAt: iso(1) },
			{ advisories: [{ ...announcement, plans: ["Plus"] }] },
			{ advisories: [{ ...announcement, windows: ["five_hour" as const] }] },
			{
				observations: [
					{
						accountId: "acc-1",
						advisoryId: announcement.id,
						status: "early" as const,
						observedAt: NOW,
					},
				],
			},
		]) {
			expect(
				text(
					render(flow("confirm"), {
						timing: {
							account: timingAccount,
							bulletin: { ...bulletin, ...changed },
						},
					}),
				),
			).not.toContain("Wait for now");
		}
		for (const weekly of [
			{ utilization: 99, resets_at: iso(120) },
			{ utilization: 100, resets_at: iso(20) },
			{ utilization: 100, resets_at: null },
		]) {
			const account = {
				...timingAccount,
				usageData: { seven_day: weekly },
			} as Account;
			expect(
				text(render(flow("confirm"), { timing: { account, bulletin } })),
			).not.toContain("Wait for now");
		}
		const timing = { account: timingAccount, bulletin };
		expect(text(render(flow("sending"), { timing }))).not.toContain(
			"Wait for now",
		);
		expect(
			text(render(flow("answered", response()), { timing })),
		).not.toContain("Wait for now");
		expect(
			text(
				render(
					{ ...flow("confirm"), requestId: OPEN_AUTO_ID },
					{ resets: unanswered, timing },
				),
			),
		).not.toContain("Wait for now");
	});

	it("recognizes multi-hour propagation and honors the earliest matching change", () => {
		const out = (offset: number) =>
			text(
				render(flow("confirm"), {
					timing: {
						account: timingAccount,
						bulletin: {
							...bulletin,
							advisories: [{ ...announcement, expectedAt: iso(offset) }],
						},
					},
				}),
			);
		expect(out(-1)).toContain("Codex reset was expected by");
		expect(out(0)).toContain("Wait for now");
		expect(out(61)).toContain("Wait for now");
		expect(out(-5)).toContain("Wait for now");
		expect(out(-345)).toContain("can take hours");
		expect(out(-1440)).not.toContain("Wait for now");
		const html = render(flow("confirm"), {
			timing: {
				account: timingAccount,
				bulletin: {
					...bulletin,
					advisories: [
						announcement,
						{
							...announcement,
							plans: [" PRO "],
							expectedAt: iso(10),
							timing: "around",
						},
						{ ...announcement, expectedAt: iso(3), plans: ["Plus"] },
					],
				},
			},
		});
		expect(text(html)).toContain("Codex reset expected around");
		expect(html).toContain(iso(10));
	});

	it("compares the full five-hour window too, without assuming a weekly announcement clears it", () => {
		const five_hour = { utilization: 100, resets_at: iso(100) };
		const account = { ...timingAccount, usageData: { five_hour } } as Account;
		const timing = {
			account,
			bulletin: {
				...bulletin,
				advisories: [{ ...announcement, windows: ["five_hour" as const] }],
			},
		};
		expect(text(render(flow("confirm"), { timing }))).toContain("Wait for now");
		const both = {
			...account,
			usageData: { ...timingAccount.usageData, five_hour },
		} as Account;
		expect(
			text(render(flow("confirm"), { timing: { ...timing, account: both } })),
		).not.toContain("Wait for now");
	});
});

describe("UseResetDialog return focus", () => {
	for (const connected of [true, false]) {
		it(`restores only a still-connected opener (connected=${connected})`, () => {
			const React = require("react");
			const internals =
				React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
			const previous = internals.H;
			const events: string[] = [];
			const opener = {
				isConnected: connected,
				focus: () => events.push("focus"),
			};
			let slot = 0;
			internals.H = {
				useState: () => [slot++ === 0 ? flow("confirm") : opener, () => {}],
				useRef: () => ({ current: false }),
			};
			try {
				const tree = UseResetDialog({
					account: {
						id: "acc-1",
						name: "codex-pro-1",
						bankedResets: resets,
					} as Account,
					redeem: async () => ({ kind: "no_answer" }),
					onClose: () => {},
				});
				expect(tree).not.toBeNull();
				tree?.props.children.props.onCloseAutoFocus({
					preventDefault: () => events.push("prevent"),
				});
				expect(events).toEqual(connected ? ["prevent", "focus"] : []);
			} finally {
				internals.H = previous;
			}
		});
	}
});

const OPEN_AUTO_ID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const unanswered: BankedResets = {
	...resets,
	availableCount: 0,
	lastAutomaticUse: {
		requestId: OPEN_AUTO_ID,
		state: "unknown",
		outcome: "unclear",
		requestedAt: NOW - 60_000,
		completedAt: null,
		attempts: 3,
	},
};

describe("Use reset on an unanswered automatic request (#1114)", () => {
	/** The flow UseResetDialog starts with, read through its first useState. */
	function seededFlow(bankedResets: BankedResets): ResetFlowState {
		const React = require("react");
		const internals =
			React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
		const previous = internals.H;
		const seeded: unknown[] = [];
		internals.H = {
			useState: (init: unknown) => {
				const value = typeof init === "function" ? init() : init;
				seeded.push(value);
				return [value, () => {}];
			},
			useRef: () => ({ current: false }),
		};
		try {
			UseResetDialog({
				account: { id: "acc-1", name: "codex-pro-1", bankedResets } as Account,
				redeem: async () => ({ kind: "no_answer" }),
				onClose: () => {},
			});
		} finally {
			internals.H = previous;
		}
		return seeded[0] as ResetFlowState;
	}

	it("opens on that request's id, so the first send finishes it", () => {
		expect(seededFlow(unanswered)).toEqual({
			requestId: OPEN_AUTO_ID,
			phase: "confirm",
			answer: null,
		});
		expect(seededFlow(resets).requestId).not.toBe(OPEN_AUTO_ID);
		expect(
			seededFlow({
				...unanswered,
				lastAutomaticUse: {
					...(unanswered.lastAutomaticUse as NonNullable<
						BankedResets["lastAutomaticUse"]
					>),
					state: "done",
					outcome: "reset",
				},
			}).requestId,
		).not.toBe(OPEN_AUTO_ID);
	});

	it("says it sends the same request again and cannot use a second reset", () => {
		const html = render(
			{ requestId: OPEN_AUTO_ID, phase: "confirm", answer: null },
			{ resets: unanswered },
		);
		const visible = text(html);
		expect(visible).toContain(
			"This sends the automatic request OpenAI has not answered again. It reuses that request's id, so it cannot use a second reset.",
		);
		expect(visible).not.toContain("It spends");
		const confirm = buttons(html).find(
			(button) => button.label === "Send it again",
		);
		expect(confirm?.tag).toBeDefined();
		expect(confirm?.tag).not.toMatch(/\sdisabled=""/);
	});
});

describe("UseResetPanel confirmation (R9, KTD12)", () => {
	it("states each effect and the cost before anything is sent", () => {
		const visible = text(render(flow("confirm")));
		expect(visible).toContain("Use one banked reset on codex-pro-1?");
		expect(visible).toContain("OpenAI says a reset");
		expect(visible).toContain("resets the 5-hour window");
		expect(visible).toContain("resets the weekly window on Pro plans");
		expect(visible).toContain(
			"moves the weekly reset date to about 7 days after you use it (about Nov 10, 2026 UTC)",
		);
		expect(visible).toContain(
			"It spends the reset that expires soonest, on Nov 30, 2026 UTC.",
		);
		expect(visible).toContain("This cannot be undone.");
	});

	it("lists this account's windows with the times they would reset anyway", () => {
		const visible = text(render(flow("confirm")));
		expect(visible).toContain("Without a reset, this account's windows reset:");
		expect(visible).toContain("Weekly: Nov 9, 14:00 UTC (in 6d 2h)");
		expect(text(render(flow("confirm"), { windows: [] }))).toContain(
			"The router has no reset times for this account yet.",
		);
	});

	it("names a reset that does not expire when no expiry is reported", () => {
		const visible = text(
			render(flow("confirm"), {
				resets: { ...resets, soonestExpiresAt: null, doesNotExpire: true },
			}),
		);
		expect(visible).toContain(
			"It spends one reset. These resets do not expire.",
		);
	});

	it("confirms with the same words and an enabled Use 1 reset, whatever OpenAI's applicable count says (#772)", () => {
		const base = render(flow("confirm"));
		for (const [applicableCount, appliesNow] of [
			[2, true],
			[0, false],
			[null, false],
		] as const) {
			const html = render(flow("confirm"), {
				resets: { ...resets, applicableCount, appliesNow },
			});
			expect(html).toBe(base);
			const visible = text(html);
			expect(visible).not.toMatch(APPLICABILITY);
			expect(visible).not.toMatch(BANNED);
			const confirm = buttons(html).find(
				(button) => button.label === "Use 1 reset",
			);
			expect(confirm?.tag).toBeDefined();
			expect(confirm?.tag).not.toMatch(/\sdisabled=""/);
		}
	});

	it("gives 'No, go back' the initial focus and puts it first", () => {
		const [goBack, confirm] = buttons(render(flow("confirm"))).filter(
			(button) => button.label !== "Close",
		);
		expect(goBack.label).toBe("No, go back");
		expect(goBack.tag).toContain("autofocus");
		expect(confirm.label).toBe("Use 1 reset");
		expect(confirm.tag).not.toContain("autofocus");
	});
});

describe("UseResetPanel while sending", () => {
	it("says it is sending and disables both buttons", () => {
		const html = render(flow("sending"));
		expect(text(html)).toContain("Sending the request to OpenAI");
		const footer = buttons(html).filter((button) => button.label !== "Close");
		expect(footer.map((button) => button.label)).toEqual([
			"No, go back",
			"Sending...",
		]);
		for (const button of footer) expect(button.tag).toContain("disabled");
	});
});

describe("UseResetPanel results (R12, KTD11)", () => {
	it("shows the outcome, the spend from the count, and a Close button only", () => {
		const html = render(flow("answered", response()));
		const visible = text(html);
		expect(visible).toContain("OpenAI reset this account's usage windows.");
		expect(visible).toContain("A banked reset was used.");
		expect(visible).toContain("Banked resets: 2 before, 1 after.");
		expect(buttons(html).map((button) => button.label)).not.toContain(
			"Try again",
		);
		expect(html).toContain('role="status"');
	});

	it("offers a retry that reuses the request when the outcome is unclear", () => {
		const html = render(
			flow(
				"answered",
				response({ state: "unknown", outcome: "unclear", spend: null }),
			),
		);
		expect(text(html)).toContain("Trying again is safe");
		expect(buttons(html).map((button) => button.label)).toContain("Try again");
	});

	it("points a refusal to /usage and Redeem reset in the Codex CLI", () => {
		const html = render(
			flow(
				"answered",
				response({ state: "refused", outcome: "refused", spend: null }),
			),
		);
		expect(text(html)).toContain("OpenAI refused the router's request.");
		expect(html).toContain("<code>/usage</code>");
		expect(html).toContain("<code>Redeem reset</code>");
		expect(buttons(html).map((button) => button.label)).not.toContain(
			"Try again",
		);
	});

	it("renders a 409 naming an open request with a retry", () => {
		const html = render(
			flow("answered", {
				kind: "error",
				status: 409,
				reason: "open_request",
				message: null,
				openRequestId: ID,
			}),
		);
		expect(text(html)).toContain(
			"An earlier request on this account has not finished.",
		);
		expect(buttons(html).map((button) => button.label)).toContain("Try again");
	});

	it("renders 'nothing was sent' with a retry", () => {
		const html = render(
			flow("answered", {
				kind: "error",
				status: 503,
				reason: "not_sent",
				message: null,
				openRequestId: null,
			}),
		);
		expect(text(html)).toContain("Nothing was sent to OpenAI.");
		expect(buttons(html).map((button) => button.label)).toContain("Try again");
	});
});

describe("UseResetPanel copy", () => {
	it("never reads as a prompt to spend, in any phase", () => {
		for (const html of [
			render(flow("confirm")),
			render(flow("sending")),
			render(flow("answered", response())),
			render(
				flow(
					"answered",
					response({ state: "refused", outcome: "refused", spend: null }),
				),
			),
		]) {
			expect(text(html)).not.toMatch(BANNED);
		}
	});
});
