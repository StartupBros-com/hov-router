import type { AnthropicUsageData } from "@hov-router/types";
import { type Ref, useRef, useState } from "react";
import type { Account } from "../../api";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import {
	type ResetTimingContext,
	ResetTimingHint,
	useResetTiming,
} from "./reset-timing";

/**
 * Whether the usage the dashboard already holds shows the account's weekly
 * window (seven_day) at 100% or more. Codex usage arrives in the Anthropic
 * window shape, as UseResetDialog reads it. Anything else is not a reading.
 */
export function weeklyWindowReadsFull(account: Account): boolean {
	const weekly = (account.usageData as AnthropicUsageData | null | undefined)
		?.seven_day;
	const utilization = weekly?.utilization;
	return typeof utilization === "number" && utilization >= 100;
}

const timingChoices = [
	["immediate", "Immediate", "Use a reset as soon as the account qualifies."],
	[
		"wait",
		"Wait for announced refills",
		"Wait up to 24 hours past the expected refill time. Stop earlier for credit expiry or withdrawal.",
	],
	[
		"demand",
		"On demand",
		"Only after a recent eligible request was blocked by quota, even during a rollout.",
	],
] as const;

/** The confirmation's header, body and footer, without the portal. */
export function CodexAutoRedeemPanel({
	accountName,
	weeklyFull,
	supportsWait,
	supportsOnDemand,
	timing,
	onConfirm,
	onClose,
	cancelRef,
}: {
	accountName: string;
	weeklyFull: boolean;
	supportsWait?: boolean;
	supportsOnDemand?: boolean;
	timing?: ResetTimingContext;
	onConfirm: (waitForRefill: boolean, onDemand: boolean) => void;
	onClose: () => void;
	cancelRef?: Ref<HTMLButtonElement>;
}) {
	const [choice, setChoice] =
		useState<(typeof timingChoices)[number][0]>("immediate");
	const hint = useResetTiming(timing, Date.now(), true);
	return (
		<>
			<DialogHeader>
				<DialogTitle className="px-6 leading-tight sm:ps-0">{`Use banked resets automatically on ${accountName}?`}</DialogTitle>
				<DialogDescription>
					A spent reset cannot be given back.
				</DialogDescription>
			</DialogHeader>
			<div className="min-h-24 space-y-2 overflow-y-auto overscroll-contain text-sm">
				{(supportsWait || supportsOnDemand) && (
					<fieldset className="min-w-0">
						<legend className="sr-only">Automatic use timing</legend>
						{timingChoices.map(([value, label, description]) => {
							if (value === "wait" && !supportsWait) return null;
							if (value === "demand" && !supportsOnDemand) return null;
							return (
								<label
									key={value}
									className="flex min-h-11 cursor-pointer items-start gap-2 py-1"
								>
									<input
										type="radio"
										name="codex-auto-redeem-timing"
										value={value}
										className="mt-0.5 size-4 shrink-0"
										checked={choice === value}
										onChange={() => setChoice(value)}
									/>
									<span>
										<strong className="font-medium">{label}</strong>
										<span
											className={
												choice === value && value !== "immediate"
													? "block text-xs text-muted-foreground"
													: "sr-only"
											}
										>
											{description}
										</span>
									</span>
								</label>
							);
						})}
					</fieldset>
				)}
				{weeklyFull && (
					<p data-testid="auto-redeem-weekly-full" className="font-medium">
						Already at 100% weekly usage.
						{choice === "immediate" &&
							" A reset may be spent within the next couple of minutes."}
					</p>
				)}
				{hint && <ResetTimingHint hint={hint} />}
				<p>
					Spend one banked reset when weekly usage reaches 100% and the
					scheduled refill is at least an hour away.
				</p>
				<p className="text-xs text-muted-foreground">
					Another reset requires a usage check showing room first.
				</p>
			</div>
			<DialogFooter className="gap-y-2">
				<Button
					size="touch"
					variant={hint?.canWait ? "default" : "outline"}
					ref={cancelRef}
					onClick={onClose}
				>
					{hint?.canWait ? "Keep off for now" : "No, go back"}
				</Button>
				<Button
					size="touch"
					variant={hint?.canWait ? "outline" : "default"}
					onClick={() => onConfirm(choice === "wait", choice === "demand")}
				>
					Turn on
				</Button>
			</DialogFooter>
		</>
	);
}

/** Asks before the automatic-use switch goes on. Turning it off needs no dialog. */
export function CodexAutoRedeemDialog({
	account,
	timing,
	onConfirm,
	onClose,
}: {
	account: Account;
	timing?: ResetTimingContext;
	onConfirm: (waitForRefill: boolean, onDemand: boolean) => void;
	onClose: () => void;
}) {
	const cancelRef = useRef<HTMLButtonElement>(null);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				className="max-h-[95dvh] max-w-md grid-rows-[auto_minmax(6rem,1fr)_auto] overflow-y-auto overscroll-contain [overflow-wrap:anywhere]"
				onOpenAutoFocus={(event) => {
					if (!cancelRef.current) return;
					event.preventDefault();
					cancelRef.current.focus();
				}}
			>
				<CodexAutoRedeemPanel
					accountName={account.name}
					cancelRef={cancelRef}
					supportsWait={account.codexAutoRedeemWaitForRefill !== undefined}
					supportsOnDemand={account.codexAutoRedeemOnDemand !== undefined}
					timing={timing}
					weeklyFull={weeklyWindowReadsFull(timing?.account ?? account)}
					onConfirm={onConfirm}
					onClose={onClose}
				/>
			</DialogContent>
		</Dialog>
	);
}
