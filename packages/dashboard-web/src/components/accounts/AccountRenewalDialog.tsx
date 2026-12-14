import { useState } from "react";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

export type RenewalIntervalChoice = "monthly" | "yearly";

interface AccountRenewalDialogProps {
	isOpen: boolean;
	accountName: string;
	/** Stored `YYYY-MM-DD` date, or null when none. */
	initialDate: string | null;
	/** Stored interval; null reads as monthly. */
	initialInterval: string | null;
	/** Period end from the ChatGPT sign-in, `YYYY-MM-DD`, shown as a hint. */
	syncedPeriodEnd?: string | null;
	onClose: () => void;
	/** `date` null clears the renewal date. */
	onSave: (date: string | null, interval: RenewalIntervalChoice) => void;
	isLoading?: boolean;
	/** Server error (e.g. the 400 message). */
	error?: string | null;
}

/** Form body, split out so tests can render it without the Radix portal. */
export function AccountRenewalForm({
	accountName,
	initialDate,
	initialInterval,
	syncedPeriodEnd = null,
	onClose,
	onSave,
	isLoading = false,
	error = null,
}: Omit<AccountRenewalDialogProps, "isOpen">) {
	const [date, setDate] = useState(initialDate ?? "");
	const [interval, setInterval] = useState<RenewalIntervalChoice>(
		initialInterval === "yearly" ? "yearly" : "monthly",
	);
	const [localError, setLocalError] = useState("");

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		if (!date) {
			setLocalError(
				initialDate ? "Choose a date, or use Clear" : "Choose a date",
			);
			return;
		}
		setLocalError("");
		onSave(date, interval);
	};

	const shownError = localError || error;

	return (
		<form onSubmit={handleSubmit}>
			<DialogHeader>
				<DialogTitle>Renewal date</DialogTitle>
				<DialogDescription>
					When the subscription for account "{accountName}" renews.
				</DialogDescription>
			</DialogHeader>
			<div className="grid gap-4 py-4">
				<div className="grid gap-2">
					<Label htmlFor="renewal-date">A renewal date</Label>
					<Input
						id="renewal-date"
						data-test="renewal-date"
						type="date"
						value={date}
						onChange={(e) => {
							setDate(e.target.value);
							setLocalError("");
						}}
						autoFocus
						disabled={isLoading}
					/>
					<p className="text-xs text-muted-foreground">
						Any past or future billing date. The next one is shown on the
						account. Routing never reads it.
					</p>
					<Label htmlFor="renewal-interval">Renews</Label>
					<select
						id="renewal-interval"
						data-test="renewal-interval"
						className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
						value={interval}
						onChange={(e) =>
							setInterval(e.target.value === "yearly" ? "yearly" : "monthly")
						}
						disabled={isLoading}
					>
						<option value="monthly">Monthly</option>
						<option value="yearly">Yearly</option>
					</select>
					{syncedPeriodEnd && (
						<p
							className="text-xs text-muted-foreground"
							data-test="renewal-synced"
						>
							The ChatGPT sign-in reported a paid period ending{" "}
							{syncedPeriodEnd}. A date set here replaces it.
						</p>
					)}
					{shownError && (
						<p className="text-sm text-destructive" role="alert">
							{shownError}
						</p>
					)}
				</div>
			</div>
			<DialogFooter>
				<Button
					size="touch"
					type="button"
					variant="outline"
					onClick={onClose}
					disabled={isLoading}
				>
					Cancel
				</Button>
				{initialDate && (
					<Button
						size="touch"
						type="button"
						variant="outline"
						data-test="renewal-clear"
						onClick={() => onSave(null, interval)}
						disabled={isLoading}
					>
						Clear
					</Button>
				)}
				<Button size="touch" type="submit" disabled={isLoading}>
					{isLoading ? "Saving..." : "Save"}
				</Button>
			</DialogFooter>
		</form>
	);
}

export function AccountRenewalDialog({
	isOpen,
	onClose,
	...formProps
}: AccountRenewalDialogProps) {
	// Accounts mounts this controller-owned dialog without a DialogTrigger.
	// Capture the opener before the date input autofocuses.
	const [returnFocusTo] = useState(() =>
		typeof document !== "undefined" &&
		document.activeElement instanceof HTMLElement
			? document.activeElement
			: null,
	);
	return (
		<Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				onCloseAutoFocus={(event) => {
					if (!returnFocusTo?.isConnected) return;
					event.preventDefault();
					returnFocusTo.focus();
				}}
			>
				<AccountRenewalForm {...formProps} onClose={onClose} />
			</DialogContent>
		</Dialog>
	);
}
