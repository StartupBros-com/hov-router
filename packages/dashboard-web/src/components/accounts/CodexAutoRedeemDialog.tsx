import type { AnthropicUsageData } from "@hov-router/types";
import { useState } from "react";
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

/** The confirmation's header, body and footer, without the portal. */
export function CodexAutoRedeemPanel({
	accountName,
	weeklyFull,
	supportsWait,
	timing,
	onConfirm,
	onClose,
}: {
	accountName: string;
	weeklyFull: boolean;
	supportsWait?: boolean;
	timing?: ResetTimingContext;
	onConfirm: (waitForRefill: boolean) => void;
	onClose: () => void;
}) {
	const [waitForRefill, setWaitForRefill] = useState(false);
	const hint = useResetTiming(timing, Date.now(), true);
	return (
		<>
			<DialogHeader>
				<DialogTitle className="px-6 leading-tight sm:ps-0">{`Use banked resets automatically on ${accountName}?`}</DialogTitle>
				<DialogDescription>
					A spent reset cannot be given back.
				</DialogDescription>
			</DialogHeader>
			<div className="min-h-24 space-y-3 overflow-y-auto overscroll-contain text-sm">
				<p>
					Spend one banked reset when weekly usage reaches 100% and the
					scheduled refill is at least an hour away.
				</p>
				{weeklyFull && (
					<p data-testid="auto-redeem-weekly-full" className="font-medium">
						Already at 100% weekly usage. A reset may be spent within the next
						couple of minutes.
					</p>
				)}
				{supportsWait && (
					<label className="flex cursor-pointer items-start gap-2 py-1">
						<input
							type="checkbox"
							className="mt-0.5 size-4 shrink-0"
							checked={waitForRefill}
							onChange={(event) =>
								setWaitForRefill(event.currentTarget.checked)
							}
						/>
						<span>
							<strong className="font-medium">
								Wait for announced refills
							</strong>
							<span className="block text-xs text-muted-foreground">
								Wait up to 65 minutes if a refill is due within an hour. Without
								a matching notice or enough time before expiry, use a reset as
								usual.
							</span>
						</span>
					</label>
				)}
				{hint && <ResetTimingHint hint={hint} />}
				<p className="text-xs text-muted-foreground">
					Another reset requires a usage check showing room first.
				</p>
			</div>
			<DialogFooter className="gap-y-2">
				<Button
					size="touch"
					variant={hint?.canWait ? "default" : "outline"}
					autoFocus
					onClick={onClose}
				>
					{hint?.canWait ? "Keep off for now" : "No, go back"}
				</Button>
				<Button
					size="touch"
					variant={hint?.canWait ? "outline" : "default"}
					onClick={() => onConfirm(waitForRefill)}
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
	onConfirm: (waitForRefill: boolean) => void;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="max-h-[95dvh] max-w-md grid-rows-[auto_minmax(6rem,1fr)_auto] overflow-y-auto overscroll-contain [overflow-wrap:anywhere]">
				<CodexAutoRedeemPanel
					accountName={account.name}
					supportsWait={account.codexAutoRedeemWaitForRefill !== undefined}
					timing={timing}
					weeklyFull={weeklyWindowReadsFull(timing?.account ?? account)}
					onConfirm={onConfirm}
					onClose={onClose}
				/>
			</DialogContent>
		</Dialog>
	);
}
