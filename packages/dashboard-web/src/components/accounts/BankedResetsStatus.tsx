import type { BankedResets, BankedResetsAutomaticUse } from "@hov-router/types";
import { ChevronDown } from "lucide-react";
import { useId } from "react";
import { cn } from "../../lib/utils";
import { Button, touchTargetClass } from "../ui/button";
import { StatusPill } from "../ui/status-pill";
import {
	bankedResetExpiryParts,
	describeBankedResetExpiry,
	formatBankedResetObserved,
} from "./BankedResetsSummary";
import { cardResetAction, outcomeSentence } from "./reset-redemption-flow";
import { localResetTime } from "./reset-timing";

export type BankedResetsRowKind = "not_tracked" | "unknown" | "none" | "held";

export interface BankedResetsRowState {
	kind: BankedResetsRowKind;
	/** The values are the last known ones; only shown for none and held. */
	stale: boolean;
}

/**
 * What one account's banked-resets line says: tracking, then the held count.
 * OpenAI's applicable count is not shown. It read 0 on a full account whose
 * reset then worked, and OpenAI's own apps show only the held count (#772).
 */
export function bankedResetsRowState(
	resets: BankedResets,
): BankedResetsRowState {
	const stale = resets.stale;
	if (!resets.tracked) return { kind: "not_tracked", stale };
	if (resets.availableCount === null) return { kind: "unknown", stale };
	if (resets.availableCount === 0) return { kind: "none", stale };
	return { kind: "held", stale };
}

/**
 * The expiry chunk. It may wrap on a narrow screen, but only between its
 * parts: the date and the countdown each stay on one line.
 */
function ExpiryChunk({
	resets,
	now,
	compact = false,
}: {
	resets: BankedResets;
	now: number;
	compact?: boolean;
}) {
	const { soonestExpiresAt, doesNotExpire, availableCount } = resets;
	if (soonestExpiresAt === null) {
		return (
			<span className="whitespace-nowrap text-muted-foreground">
				{doesNotExpire ? "Does not expire" : "Expiry not reported"}
			</span>
		);
	}
	const { date, note } = bankedResetExpiryParts(soonestExpiresAt, now);
	return (
		<span
			className="text-muted-foreground"
			title={describeBankedResetExpiry(soonestExpiresAt)}
		>
			{compact
				? availableCount === 1
					? "expires"
					: "next expires"
				: availableCount === 1
					? "Expires"
					: "Soonest expires"}{" "}
			<span className="whitespace-nowrap">{date}</span>
			{note && (
				<>
					{" "}
					<span className="whitespace-nowrap">({note})</span>
				</>
			)}
			{doesNotExpire && "; at least one does not expire"}
		</span>
	);
}

function staleDetail(observedAt: number | null): string {
	return observedAt === null
		? "Last known values. The router has not been able to refresh them."
		: `Last read ${formatBankedResetObserved(observedAt)}. The router has not been able to refresh it.`;
}

/** The automatic-use switch's attempts allowed before it waits for a person. */
const AUTOMATIC_ATTEMPTS = 3;

/**
 * What the account's automatic-use switch says: on or off, then its latest
 * request when it has made one (#1114). An open request (pending, unknown,
 * retryable) is sent again only by a later full poll while the switch is on
 * and sends remain, or by a person from Use reset; the line says which.
 */
export function describeAutomaticUse(
	enabled: boolean,
	last: BankedResetsAutomaticUse | null | undefined,
): string[] {
	const lines = [enabled ? "Automatic use: on." : "Automatic use: off."];
	if (!last) {
		if (enabled) lines.push("It has not used a reset yet.");
		return lines;
	}
	lines.push(
		`Last automatic use: requested ${formatBankedResetObserved(last.requestedAt)}.`,
	);
	const open =
		last.state === "pending" ||
		last.state === "unknown" ||
		last.state === "retryable";
	if (open) {
		if (last.attempts >= AUTOMATIC_ATTEMPTS) {
			lines.push(
				"Automatic use is waiting until someone resends that request from Use reset.",
			);
		} else if (enabled) {
			lines.push(
				"OpenAI has not answered it yet. Automatic use sends it again only on a later poll that reads the weekly limit full; Use reset sends it again now.",
			);
		} else {
			lines.push(
				"OpenAI has not answered it yet. Automatic use is off, so only Use reset sends it again.",
			);
		}
	} else {
		lines.push(outcomeSentence(last.outcome));
	}
	return lines;
}

/**
 * One Codex account's banked resets, in its own block below the status line.
 * Every explanation is visible text; nothing here is green, because a held
 * reset is information, not a prompt to spend it. With `onUseReset`, an
 * account holding resets also gets a Use reset button, enabled whenever the
 * router would send the request: on any fresh count (R8, #772).
 */
export function BankedResetsStatus({
	resets,
	accountName,
	now = Date.now(),
	onUseReset,
	compact = false,
	autoRedeemEnabled,
}: {
	compact?: boolean;
	/** The account's automatic-use switch; the line is left out when undefined. */
	autoRedeemEnabled?: boolean;
	resets: BankedResets;
	accountName: string;
	now?: number;
	onUseReset?: () => void;
}) {
	const detailId = useId();
	const { kind, stale } = bankedResetsRowState(resets);
	const action = onUseReset ? cardResetAction(resets) : null;
	const count = resets.availableCount;
	const showsStale = stale && count !== null && kind !== "not_tracked";
	const holdsResets = kind === "held";
	const automatic =
		autoRedeemEnabled === undefined || kind === "not_tracked"
			? null
			: describeAutomaticUse(autoRedeemEnabled, resets.lastAutomaticUse);
	const automaticLine = automatic && (
		<p
			data-testid="auto-redeem-status"
			className="text-xs text-muted-foreground"
		>
			{autoRedeemEnabled &&
			resets.automaticWaitUntil != null &&
			resets.automaticWaitUntil > now &&
			!stale &&
			holdsResets
				? `Waiting for an announced refill until ${localResetTime.format(resets.automaticWaitUntil)}.`
				: automatic.join(" ")}
		</p>
	);

	let value: string;
	let detail: string;
	switch (kind) {
		case "not_tracked":
			value = "not tracked";
			detail = "Custom endpoint accounts do not report banked resets.";
			break;
		case "unknown":
			value = "not read yet";
			detail = "Waiting for the first usage check.";
			break;
		case "none":
			value = "0";
			detail = "None held.";
			break;
		case "held":
			value = String(count);
			detail =
				"Using one resets this account's usage limits early. It is optional and cannot be undone.";
			break;
	}
	// A stale count keeps its last known number, flagged once by the amber pill
	// right after it, and the detail line says when it was read.
	if (showsStale) detail = staleDetail(resets.observedAt);
	if (action?.shown && action.note) detail = `${detail} ${action.note}`;

	if (compact)
		return (
			<fieldset
				aria-label={`Banked resets for ${accountName}`}
				className="min-w-0 text-xs"
			>
				<details className="group">
					<summary
						className={cn(
							touchTargetClass,
							"flex cursor-pointer flex-wrap gap-x-2 gap-y-1 text-muted-foreground",
						)}
					>
						<span className="text-foreground tabular-nums">
							{holdsResets || kind === "none"
								? `${value} banked`
								: `Banked resets ${value}`}
						</span>
						{showsStale && <StatusPill tone="warning">Last known</StatusPill>}
						{holdsResets && <ExpiryChunk resets={resets} now={now} compact />}
						<ChevronDown
							aria-hidden="true"
							className="h-4 w-4 shrink-0 group-open:rotate-180"
						/>
						<span className="sr-only">
							Banked reset details and confirmation
						</span>
					</summary>
					<p id={detailId} className="py-1 text-muted-foreground">
						{detail}
					</p>
					{automaticLine}
					{action?.shown && (
						<Button
							variant="outline"
							size="touch-sm"
							disabled={!action.enabled}
							aria-describedby={detailId}
							onClick={onUseReset}
						>
							Use reset
						</Button>
					)}
				</details>
			</fieldset>
		);

	return (
		// A fieldset is a native group; min-w-0 drops its min-content width so the
		// header row can still wrap on a narrow screen.
		<fieldset
			aria-label={`Banked resets for ${accountName}`}
			className="min-w-0 space-y-1 text-sm"
		>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
				<span className="whitespace-nowrap text-xs text-muted-foreground">
					Banked resets:
				</span>
				<span className="whitespace-nowrap font-medium tabular-nums">
					{value}
				</span>
				{showsStale && <StatusPill tone="warning">Last known</StatusPill>}
				{holdsResets && <ExpiryChunk resets={resets} now={now} />}
				{action?.shown && (
					<Button
						variant="outline"
						size="touch-sm"
						className="ml-auto"
						disabled={!action.enabled}
						aria-describedby={detailId}
						onClick={onUseReset}
					>
						Use reset
					</Button>
				)}
			</div>
			<p id={detailId} className="text-xs text-muted-foreground">
				{detail}
			</p>
			{automaticLine}
		</fieldset>
	);
}
