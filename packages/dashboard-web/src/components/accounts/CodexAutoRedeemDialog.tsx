import type { AnthropicUsageData } from "@hov-router/types";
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
	timing,
	onConfirm,
	onClose,
}: {
	accountName: string;
	weeklyFull: boolean;
	timing?: ResetTimingContext;
	onConfirm: () => void;
	onClose: () => void;
}) {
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
				{hint && <ResetTimingHint hint={hint} />}
				<p>
					The router will spend one banked reset by itself when this account's
					weekly limit is full and its own reset is more than an hour away.
				</p>
				<p>
					A spent reset cannot be given back. After it spends one, it waits for
					a usage check to show room in the weekly limit before it can spend
					another.
				</p>
				{weeklyFull && (
					<p data-testid="auto-redeem-weekly-full" className="font-medium">
						This account's weekly usage already reads 100% or more. The router
						may spend a banked reset within the next couple of minutes.
					</p>
				)}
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
					onClick={onConfirm}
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
	onConfirm: () => void;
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
					timing={timing}
					weeklyFull={weeklyWindowReadsFull(timing?.account ?? account)}
					onConfirm={onConfirm}
					onClose={onClose}
				/>
			</DialogContent>
		</Dialog>
	);
}
