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
	onConfirm,
	onClose,
}: {
	accountName: string;
	weeklyFull: boolean;
	onConfirm: () => void;
	onClose: () => void;
}) {
	return (
		<>
			<DialogHeader>
				<DialogTitle>{`Use banked resets automatically on ${accountName}?`}</DialogTitle>
				<DialogDescription>
					A spent reset cannot be given back.
				</DialogDescription>
			</DialogHeader>
			<div className="space-y-3 text-sm">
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
			<DialogFooter>
				<Button size="touch" variant="outline" autoFocus onClick={onClose}>
					No, go back
				</Button>
				<Button size="touch" onClick={onConfirm}>
					Turn on
				</Button>
			</DialogFooter>
		</>
	);
}

/** Asks before the automatic-use switch goes on. Turning it off needs no dialog. */
export function CodexAutoRedeemDialog({
	account,
	onConfirm,
	onClose,
}: {
	account: Account;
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
			<DialogContent className="max-w-md">
				<CodexAutoRedeemPanel
					accountName={account.name}
					weeklyFull={weeklyWindowReadsFull(account)}
					onConfirm={onConfirm}
					onClose={onClose}
				/>
			</DialogContent>
		</Dialog>
	);
}
