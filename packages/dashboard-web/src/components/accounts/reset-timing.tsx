import type {
	AccountResponse,
	AnthropicUsageData,
	ResetAdvisoriesResponse,
	ResetAdvisory,
} from "@hov-router/types";
import { useEffect, useState } from "react";
import {
	openAutomaticRequestId,
	resetActionAvailability,
} from "./reset-redemption-flow";

const HOUR = 60 * 60_000;
// Leave time for the next usage checks. A target is not proof of a refill.
const RECHECK = 5 * 60_000;
const COUNT_FRESHNESS = 10 * 60_000;

export interface ResetTimingContext {
	account: AccountResponse;
	bulletin: ResetAdvisoriesResponse;
}

/** Refresh the recommendation without changing the request or account the operator opened. */
export function liveResetTiming(
	opened: AccountResponse,
	accounts: AccountResponse[] | undefined,
	bulletin: ResetAdvisoriesResponse | undefined,
): ResetTimingContext | undefined {
	if (bulletin?.status !== "current") return;
	const account = accounts?.find(
		(row) =>
			row.id === opened.id &&
			row.created === opened.created &&
			row.name === opened.name,
	);
	if (account) return { account, bulletin };
}

export function matchesPlan(item: ResetAdvisory, account?: AccountResponse) {
	if (!item.plans) return true;
	const usage = account?.usageData;
	const plan = usage && "plan_type" in usage ? usage.plan_type : null;
	return (
		typeof plan === "string" &&
		item.plans.some(
			(name) => name.trim().toLowerCase() === plan.trim().toLowerCase(),
		)
	);
}

export const localResetTime = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
});

/** The announcement must come before relief and not exclude a still-full window. */
function coversFullWindows(
	account: AccountResponse,
	item: ResetAdvisory,
	now: number,
	automatic: boolean,
) {
	const usage = account.usageData as AnthropicUsageData | null;
	const expected = Date.parse(item.expectedAt);
	let later = false;
	for (const key of ["seven_day", "five_hour"] as const) {
		const window = usage?.[key];
		const full =
			typeof window?.utilization === "number" && window.utilization >= 100;
		const refill = Date.parse(window?.resets_at ?? "");
		if (automatic && key === "seven_day" && (!full || refill - now < HOUR))
			return false;
		if (!full) continue;
		if (!(refill > now)) return false;
		if (refill <= expected) continue;
		if (item.windows && !item.windows.includes(key)) return false;
		later = true;
	}
	return later;
}

export function compareResetTiming(
	{ account, bulletin }: ResetTimingContext,
	item: ResetAdvisory,
	now: number,
	automatic = false,
) {
	const held = account.bankedResets;
	const expected = Date.parse(item.expectedAt);
	if (
		bulletin.status !== "current" ||
		!(Date.parse(bulletin.validUntil) > now) ||
		!(Date.parse(item.expiresAt) > now) ||
		!(expected + RECHECK > now) ||
		account.provider !== "codex" ||
		account.paused ||
		account.requiresReauth ||
		account.codexCreditDrainActive ||
		!held ||
		!resetActionAvailability(held).enabled ||
		openAutomaticRequestId(held) ||
		held.observedAt == null ||
		held.observedAt > now ||
		now - held.observedAt >= COUNT_FRESHNESS ||
		!matchesPlan(item, account) ||
		!coversFullWindows(account, item, now, automatic)
	)
		return null;
	if (
		bulletin.observations?.some(
			(row) =>
				row.accountId === account.id &&
				row.advisoryId === item.id &&
				(row.status === "early" ||
					row.status === "scheduled" ||
					row.status === "possible_redemption"),
		)
	)
		return null;
	const expiry = held.soonestExpiresAt;
	if (expiry == null || !(expiry > now)) return null;
	const expiring = expiry <= expected + RECHECK;
	return {
		item,
		expected,
		expiring: expiring ? expiry : null,
		armed: Boolean(account.codexAutoRedeemEnabled),
		canWait: !expiring && !account.codexAutoRedeemEnabled,
		until: Math.min(
			Date.parse(bulletin.validUntil),
			Date.parse(item.expiresAt),
			held.observedAt + COUNT_FRESHNESS,
			expiry,
			expected + RECHECK,
		),
	};
}

function nearest(
	context: ResetTimingContext | undefined,
	now: number,
	automatic: boolean,
) {
	if (!context) return null;
	const items = context.bulletin.advisories
		.filter((item) => Date.parse(item.expectedAt) <= now + HOUR)
		.sort((a, b) => Date.parse(a.expectedAt) - Date.parse(b.expectedAt));
	for (const item of items) {
		const result = compareResetTiming(context, item, now, automatic);
		if (result) return result;
	}
	return null;
}

// An unchanged query result need not rerender a dialog at a time boundary.
export function useResetTiming(
	context: ResetTimingContext | undefined,
	now: number,
	automatic = false,
) {
	const [tick, setTick] = useState(now);
	const at = Math.max(now, tick);
	const hint = nearest(context, at, automatic);
	const until = hint?.until;
	const expected = hint?.expected;
	useEffect(() => {
		if (until == null || expected == null) return;
		const next = expected > at ? Math.min(expected, until) : until;
		const timer = setTimeout(
			() => setTick(Date.now()),
			Math.max(1, next - Date.now()),
		);
		return () => clearTimeout(timer);
	}, [at, expected, until]);
	return hint && { ...hint, elapsed: hint.expected <= at };
}

export function ResetTimingHint({
	hint,
}: {
	hint: NonNullable<ReturnType<typeof useResetTiming>>;
}) {
	const { item, expected, elapsed, expiring, armed } = hint;
	return (
		<p role="status" className="rounded-md bg-muted p-3 text-sm">
			<strong className="font-medium">
				Codex reset {elapsed ? "was expected" : "expected"} {item.timing}{" "}
				<time dateTime={item.expectedAt}>
					{localResetTime.format(expected)}
				</time>
				.
			</strong>{" "}
			Eligibility unconfirmed.{" "}
			{expiring != null &&
				`Your banked reset expires ${localResetTime.format(expiring)}. `}
			{armed && "Automatic use is on. Closing this won't pause it."}
			{hint.canWait &&
				(elapsed
					? "Check usage again in a few minutes."
					: "Waiting could save one reset.")}
		</p>
	);
}
