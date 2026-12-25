import { describe, expect, it } from "bun:test";
import type { BankedResets } from "@hov-router/types";
import { renderToStaticMarkup } from "react-dom/server";
import { StatusPill } from "../ui/status-pill";
import { BankedResetsStatus, bankedResetsRowState } from "./BankedResetsStatus";

const NOV_30 = Date.UTC(2026, 10, 30);
const NOW = Date.UTC(2026, 10, 2, 18, 30);
const OBSERVED = Date.UTC(2026, 10, 3, 14, 5);
const BANNED = /applies now|bonus|free|claim|ready|recommended/i;
/** Any wording built on OpenAI's applicable count, which does not tell whether a reset will work (#772). */
const APPLICABILITY =
	/would help|expected to help|expect a reset|help not reported|did not say whether|nothing needed a reset|usable|applies|applicable|would work/i;
const HELD_DETAIL =
	"Using one resets this account's usage limits early. It is optional and cannot be undone.";

const held: BankedResets = {
	tracked: true,
	availableCount: 2,
	applicableCount: 2,
	soonestExpiresAt: NOV_30,
	doesNotExpire: false,
	appliesNow: true,
	stale: false,
	observedAt: OBSERVED,
};

function render(resets: BankedResets): string {
	return renderToStaticMarkup(
		<BankedResetsStatus resets={resets} accountName="codex-pro-1" now={NOW} />,
	);
}

/** The visible text of rendered markup, with React's entity escapes decoded. */
function text(html: string): string {
	return html
		.replace(/<[^>]+>/g, " ")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

/** Markup with tags removed and nothing put in their place, for text that runs across inline spans. */
function inline(html: string): string {
	return html.replace(/<[^>]+>/g, "");
}

it("shows an active automatic wait without taking away manual use", () => {
	const view = (until: number) =>
		text(
			renderToStaticMarkup(
				<BankedResetsStatus
					resets={{ ...held, automaticWaitUntil: until }}
					accountName="North"
					now={NOW}
					onUseReset={() => {}}
					autoRedeemEnabled
				/>,
			),
		);
	expect(view(NOW + 60000)).toContain("Waiting for an announced refill until");
	expect(view(NOW + 60000)).toContain("Use reset");
	expect(view(NOW)).not.toContain("Waiting for an announced refill");
});

describe("BankedResetsStatus expiry wrapping", () => {
	it("keeps the date and the countdown each on one line, but lets the chunk wrap", () => {
		const html = render(held);
		expect(html).toContain(
			'<span class="whitespace-nowrap">Nov 30, 2026 UTC</span>',
		);
		expect(html).toContain(
			'<span class="whitespace-nowrap">(in 27d 5h)</span>',
		);
		expect(html).not.toMatch(/whitespace-nowrap[^"]*"[^>]*>Soonest expires/);
	});
});

describe("bankedResetsRowState", () => {
	it("decides from tracking, then the count, never from OpenAI's applicable count", () => {
		expect(bankedResetsRowState({ ...held, tracked: false })).toEqual({
			kind: "not_tracked",
			stale: false,
		});
		expect(bankedResetsRowState({ ...held, availableCount: null })).toEqual({
			kind: "unknown",
			stale: false,
		});
		expect(bankedResetsRowState({ ...held, availableCount: 0 })).toEqual({
			kind: "none",
			stale: false,
		});
		expect(bankedResetsRowState(held)).toEqual({
			kind: "held",
			stale: false,
		});
		expect(
			bankedResetsRowState({ ...held, applicableCount: 0, appliesNow: false }),
		).toEqual({
			kind: "held",
			stale: false,
		});
	});

	it("ignores OpenAI's flag when no reset is held or the count is unknown", () => {
		expect(
			bankedResetsRowState({ ...held, availableCount: 0, appliesNow: true })
				.kind,
		).toBe("none");
		expect(
			bankedResetsRowState({ ...held, availableCount: null, appliesNow: true })
				.kind,
		).toBe("unknown");
	});

	it("carries the stale flag through", () => {
		expect(bankedResetsRowState({ ...held, stale: true })).toEqual({
			kind: "held",
			stale: true,
		});
	});
});

describe("BankedResetsStatus", () => {
	it("is a labelled group", () => {
		const html = render(held);
		expect(html).toStartWith(
			'<fieldset aria-label="Banked resets for codex-pro-1"',
		);
	});

	it("shows the held count, its expiry and what using one does, in plain words", () => {
		const visible = text(render(held));
		expect(visible).toContain("Banked resets: 2");
		expect(visible).toContain("Soonest expires Nov 30, 2026 UTC (in 27d 5h)");
		expect(visible).toContain(HELD_DETAIL);
		expect(visible).not.toMatch(BANNED);
	});

	it("says nothing about OpenAI's applicable count, whatever it reads (#772)", () => {
		for (const [applicableCount, appliesNow] of [
			[2, true],
			[1, true],
			[0, false],
			[null, false],
		] as const) {
			for (const stale of [false, true]) {
				const visible = text(
					render({ ...held, applicableCount, appliesNow, stale }),
				);
				expect(visible).toContain("Banked resets: 2");
				expect(visible).not.toMatch(APPLICABILITY);
			}
		}
	});

	it("never colours a held reset green", () => {
		for (const resets of [held, { ...held, appliesNow: false }]) {
			expect(render(resets)).not.toMatch(/bg-green|text-green/);
		}
	});

	it("gives the same line whether or not OpenAI counts a reset as applying", () => {
		expect(render({ ...held, applicableCount: 0, appliesNow: false })).toBe(
			render(held),
		);
	});

	it("says Expires, not Soonest expires, for a single reset", () => {
		const visible = text(
			render({ ...held, availableCount: 1, applicableCount: 1 }),
		);
		expect(visible).toContain("Expires Nov 30, 2026 UTC (in 27d 5h)");
		expect(visible).not.toContain("Soonest expires");
	});

	it("shows a stale account's last known values with when they were read", () => {
		const html = render({ ...held, stale: true });
		const visible = text(html);
		expect(visible).toContain("Banked resets: 2 Last known");
		expect(visible).toContain("Soonest expires Nov 30, 2026 UTC");
		expect(visible).toContain(
			"Last read Nov 3, 14:05 UTC. The router has not been able to refresh it.",
		);
		expect(visible).not.toMatch(/Banked resets: 0\b/);
		// Said once, by the amber pill, not repeated on every chunk.
		expect(visible.match(/last known/gi)).toHaveLength(1);
		expect(html).toContain(
			renderToStaticMarkup(<StatusPill tone="warning">Last known</StatusPill>),
		);
	});

	it("falls back when a stale account has no read time", () => {
		expect(text(render({ ...held, stale: true, observedAt: null }))).toContain(
			"Last known values. The router has not been able to refresh them.",
		);
	});

	it("shows a stale zero as last known, not as a present fact", () => {
		const visible = text(
			render({
				...held,
				availableCount: 0,
				applicableCount: 0,
				soonestExpiresAt: null,
				appliesNow: false,
				stale: true,
			}),
		);
		expect(visible).toContain("Banked resets: 0 Last known");
		expect(visible).toContain("Last read Nov 3, 14:05 UTC.");
		expect(visible).not.toContain("None held.");
		expect(visible).not.toContain("OpenAI");
	});

	it("says none are held at zero", () => {
		const visible = text(
			render({
				...held,
				availableCount: 0,
				applicableCount: 0,
				soonestExpiresAt: null,
				appliesNow: false,
			}),
		);
		expect(visible).toContain("Banked resets: 0");
		expect(visible).toContain("None held.");
		expect(visible).not.toContain("OpenAI");
	});

	it("says nothing about applicability when OpenAI's flag disagrees with a zero or unknown count", () => {
		for (const availableCount of [0, null]) {
			const visible = text(
				render({ ...held, availableCount, appliesNow: true }),
			);
			expect(visible).not.toMatch(APPLICABILITY);
		}
	});

	it("says a custom-endpoint account is not tracked instead of showing 0", () => {
		const visible = text(
			render({
				...held,
				tracked: false,
				availableCount: null,
				applicableCount: null,
				soonestExpiresAt: null,
				appliesNow: false,
			}),
		);
		expect(visible).toContain("Banked resets: not tracked");
		expect(visible).toContain(
			"Custom endpoint accounts do not report banked resets.",
		);
		expect(visible).not.toMatch(/\b0\b/);
	});

	it("says the count has not been read yet, even when stale", () => {
		const visible = text(
			render({
				...held,
				availableCount: null,
				applicableCount: null,
				soonestExpiresAt: null,
				appliesNow: false,
				stale: true,
				observedAt: null,
			}),
		);
		expect(visible).toContain("Banked resets: not read yet");
		expect(visible).toContain("Waiting for the first usage check.");
		expect(visible).not.toMatch(/last known/i);
		expect(visible).not.toMatch(/\b0\b/);
	});

	it("says when resets do not expire", () => {
		expect(
			text(render({ ...held, soonestExpiresAt: null, doesNotExpire: true })),
		).toContain("Does not expire");
		expect(inline(render({ ...held, doesNotExpire: true }))).toContain(
			"Soonest expires Nov 30, 2026 UTC (in 27d 5h); at least one does not expire",
		);
		expect(text(render({ ...held, soonestExpiresAt: null }))).toContain(
			"Expiry not reported",
		);
	});

	it("leaves the redeem how-to to the summary card", () => {
		const visible = text(render(held));
		expect(visible).not.toContain("/usage");
		expect(visible).not.toContain("Redeem reset");
	});
});

describe("BankedResetsStatus Use reset button (R8)", () => {
	function withButton(resets: BankedResets): string {
		return renderToStaticMarkup(
			<BankedResetsStatus
				resets={resets}
				accountName="codex-pro-1"
				now={NOW}
				onUseReset={() => {}}
			/>,
		);
	}

	/** The Use reset button's markup, or null when it is not rendered. */
	function button(html: string): string | null {
		const match = html.match(/<button\b[^>]*>Use reset<\/button>/);
		return match ? match[0] : null;
	}

	/** The disabled attribute, not the disabled: style variants in its class. */
	const DISABLED = /\sdisabled=""/;

	it("is not rendered unless the card asks for it", () => {
		expect(button(render(held))).toBeNull();
	});

	it("keeps the Details reset action a 44px touch target without a row wrapper", () => {
		expect(button(withButton(held))).toContain("min-h-11");
	});

	it("is enabled on any fresh held count, whatever OpenAI's applicable count says (#772)", () => {
		for (const [applicableCount, appliesNow] of [
			[2, true],
			[0, false],
			[null, false],
		] as const) {
			const html = withButton({ ...held, applicableCount, appliesNow });
			const tag = button(html);
			expect(tag).not.toBeNull();
			expect(tag).not.toMatch(DISABLED);
			// Described by the detail line, which says it is optional and final.
			const describedBy = tag?.match(/aria-describedby="([^"]+)"/)?.[1];
			expect(describedBy).toBeDefined();
			expect(html).toContain(`<p id="${describedBy}"`);
			expect(text(html)).toContain(HELD_DETAIL);
			expect(text(html)).not.toMatch(BANNED);
			expect(text(html)).not.toMatch(APPLICABILITY);
		}
	});

	it("is disabled on a stale count and says a fresh count is needed", () => {
		for (const appliesNow of [true, false]) {
			const html = withButton({ ...held, appliesNow, stale: true });
			expect(button(html)).toMatch(DISABLED);
			expect(text(html)).toContain(
				"Last read Nov 3, 14:05 UTC. The router has not been able to refresh it. Use reset needs a fresh count.",
			);
		}
	});

	it("is not rendered when no reset is held, the count is unknown, or the account is not tracked", () => {
		for (const resets of [
			{ ...held, availableCount: 0, applicableCount: 0 },
			{ ...held, availableCount: null, applicableCount: null },
			{ ...held, tracked: false },
		]) {
			const html = withButton(resets);
			expect(button(html)).toBeNull();
			expect(text(html)).not.toContain("fresh count");
		}
	});
});

it("compact balances disclose explanations and preserve fresh, stale and unknown distinctions", () => {
	for (const resets of [
		held,
		{ ...held, stale: true },
		{ ...held, availableCount: 0 },
		{ ...held, availableCount: null },
	]) {
		const html = renderToStaticMarkup(
			<BankedResetsStatus
				compact
				resets={resets}
				accountName="codex-pro-1"
				now={NOW}
				onUseReset={() => {}}
			/>,
		);
		expect(html).toContain("<details");
		const header = html.slice(0, html.indexOf("</summary>"));
		expect(header).toContain(
			resets.availableCount === null
				? "Banked resets not read yet"
				: `${resets.availableCount} banked`,
		);
		if (resets.availableCount === null)
			expect(header).toContain("not read yet");
		if (resets.stale) {
			expect(header).toContain("Last known");
			expect(html).toContain('disabled=""');
		}
		if (resets.availableCount === 2) {
			expect(header).toContain("Nov 30, 2026 UTC");
			expect(html).toContain("Use reset");
		}
		expect(html).toContain('aria-label="Banked resets for codex-pro-1"');
	}
});

it("compact held balance includes the exact visible expiry and countdown", () => {
	const html = renderToStaticMarkup(
		<BankedResetsStatus
			compact
			resets={held}
			accountName="codex-pro-1"
			now={NOW}
		/>,
	);
	const header = html.slice(0, html.indexOf("</summary>"));
	expect(text(header)).toContain(
		"2 banked next expires Nov 30, 2026 UTC (in 27d 5h)",
	);
	expect(header).not.toContain('class="sr-only">(in 27d 5h)');
	// A single held reset has no "next" one.
	const single = renderToStaticMarkup(
		<BankedResetsStatus
			compact
			resets={{ ...held, availableCount: 1, applicableCount: 1 }}
			accountName="codex-pro-1"
			now={NOW}
		/>,
	);
	expect(text(single.slice(0, single.indexOf("</summary>")))).toContain(
		"1 banked expires Nov 30, 2026 UTC (in 27d 5h)",
	);
});

describe("BankedResetsStatus automatic use (#1114)", () => {
	const REQUESTED = Date.UTC(2026, 10, 3, 14, 5);
	const use = (
		overrides: Partial<NonNullable<BankedResets["lastAutomaticUse"]>> = {},
	) => ({
		requestId: "00000000-0000-4000-8000-000000000001",
		state: "done" as const,
		outcome: "reset" as const,
		requestedAt: REQUESTED,
		completedAt: REQUESTED + 1000,
		attempts: 1,
		...overrides,
	});
	function renderAuto(
		enabled: boolean | undefined,
		last: BankedResets["lastAutomaticUse"],
		compact = false,
	): string {
		return text(
			renderToStaticMarkup(
				<BankedResetsStatus
					resets={{ ...held, lastAutomaticUse: last }}
					accountName="codex-pro-1"
					now={NOW}
					autoRedeemEnabled={enabled}
					compact={compact}
				/>,
			),
		);
	}

	it("says off, and shows nothing when the switch is unknown", () => {
		expect(renderAuto(false, null)).toContain("Automatic use: off.");
		expect(renderAuto(undefined, null)).not.toContain("Automatic use");
	});

	it("says on with no use yet", () => {
		const out = renderAuto(true, null);
		expect(out).toContain("Automatic use: on.");
		expect(out).toContain("It has not used a reset yet.");
	});

	it("shows when the last use was requested and its outcome in dialog words", () => {
		const out = renderAuto(true, use());
		expect(out).toContain("Last automatic use: requested Nov 3, 14:05 UTC.");
		expect(out).toContain("OpenAI reset this account's usage windows.");
		expect(
			renderAuto(true, use({ state: "refused", outcome: "refused" })),
		).toContain("OpenAI refused the router's request.");
	});

	it("says what settles an open request with fewer than 3 attempts while the switch is on", () => {
		for (const state of ["pending", "unknown", "retryable"] as const) {
			const out = renderAuto(
				true,
				use({ state, outcome: "unclear", attempts: 2 }),
			);
			expect(out).toContain(
				"OpenAI has not answered it yet. Automatic use sends it again only on a later poll that reads the weekly limit full; Use reset sends it again now.",
			);
			expect(out).not.toContain("Waiting for OpenAI's answer.");
			expect(out).not.toContain("until someone resends");
		}
	});

	it("names Use reset as the only way to settle an open request once the switch is off", () => {
		const out = renderAuto(
			false,
			use({ state: "unknown", outcome: "unclear", attempts: 1 }),
		);
		expect(out).toContain("Automatic use: off.");
		expect(out).toContain(
			"OpenAI has not answered it yet. Automatic use is off, so only Use reset sends it again.",
		);
		expect(out).not.toContain("Automatic use sends it again");
	});

	it("keeps the Use reset its open-request lines name, even with none held or a stale count", () => {
		const open = use({ state: "unknown", outcome: "unclear", attempts: 3 });
		for (const compact of [false, true]) {
			for (const resets of [
				{ ...held, availableCount: 0, lastAutomaticUse: open },
				{ ...held, stale: true, lastAutomaticUse: open },
			]) {
				const html = renderToStaticMarkup(
					<BankedResetsStatus
						resets={resets}
						accountName="codex-pro-1"
						now={NOW}
						autoRedeemEnabled
						compact={compact}
						onUseReset={() => {}}
					/>,
				);
				const button = html.match(/<button\b[^>]*>Use reset<\/button>/)?.[0];
				expect(button).toBeDefined();
				expect(button).not.toMatch(/\sdisabled=""/);
			}
		}
		// Answered, at zero held, it goes as before.
		const done = renderToStaticMarkup(
			<BankedResetsStatus
				resets={{ ...held, availableCount: 0, lastAutomaticUse: use() }}
				accountName="codex-pro-1"
				now={NOW}
				autoRedeemEnabled
				onUseReset={() => {}}
			/>,
		);
		expect(done).not.toContain(">Use reset</button>");
	});

	it("waits for a person once an open request has 3 attempts", () => {
		const out = renderAuto(
			true,
			use({ state: "retryable", outcome: "retry", attempts: 3 }),
		);
		expect(out).toContain(
			"Automatic use is waiting until someone resends that request from Use reset.",
		);
		expect(out).not.toContain("Waiting for OpenAI's answer.");
	});

	it("shows the line in the compact view too, and not for untracked accounts", () => {
		expect(renderAuto(true, null, true)).toContain("Automatic use: on.");
		const untracked = text(
			renderToStaticMarkup(
				<BankedResetsStatus
					resets={{ ...held, tracked: false }}
					accountName="codex-pro-1"
					autoRedeemEnabled
				/>,
			),
		);
		expect(untracked).not.toContain("Automatic use");
	});
});
