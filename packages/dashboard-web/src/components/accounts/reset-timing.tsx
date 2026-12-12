import {
	AUTOMATIC_POLL_BUFFER,
	RESET_LOOKAHEAD as HOUR,
	matchesResetPlan,
	RESET_RECHECK as RECHECK,
	refillTarget,
} from "@hov-router/core/reset-timing";
import type {
	AccountResponse,
	ResetAdvisoriesResponse,
	ResetAdvisory,
} from "@hov-router/types";
import { useEffect, useState } from "react";
import {
	openAutomaticRequestId,
	resetActionAvailability,
} from "./reset-redemption-flow";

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
	return matchesResetPlan(item, account?.usageData);
}

export const localResetTime = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
});

export function compareResetTiming(
	{ account, bulletin }: ResetTimingContext,
	item: ResetAdvisory,
	now: number,
	automatic = false,
) {
	const held = account.bankedResets;
	const expected = refillTarget(
		bulletin,
		item,
		account.id,
		account.usageData,
		now,
		automatic,
	);
	if (
		bulletin.status !== "current" ||
		expected == null ||
		account.provider !== "codex" ||
		account.paused ||
		account.requiresReauth ||
		account.codexCreditDrainActive ||
		!held ||
		!resetActionAvailability(held).enabled ||
		openAutomaticRequestId(held) ||
		held.observedAt == null ||
		held.observedAt > now ||
		now - held.observedAt >= COUNT_FRESHNESS
	)
		return null;
	const expiry =
		held.soonestExpiresAt ??
		(automatic && held.doesNotExpire ? Infinity : null);
	if (expiry == null || !(expiry > now)) return null;
	const expiring =
		expiry <= expected + RECHECK + (automatic ? AUTOMATIC_POLL_BUFFER : 0);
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
