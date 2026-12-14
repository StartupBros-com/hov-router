import type { RenewalInterval } from "@hov-router/core";

/**
 * Save one renewal-date dialog's choice (#1274). The dialog can be dismissed,
 * and another one opened, while the request is in flight, so dialog state is
 * touched only while `isCurrent()` says this save's dialog is still the open
 * one. The write itself and the list reload happen either way; a failure the
 * dismissed dialog can no longer show goes to the page instead.
 */
export async function saveRenewalForDialog(input: {
	account: { id: string; name: string };
	date: string | null;
	interval: RenewalInterval;
	isCurrent: () => boolean;
	save: (
		accountId: string,
		date: string | null,
		interval: RenewalInterval,
	) => Promise<unknown>;
	setSaving: () => void;
	showDialogError: (message: string) => void;
	closeDialog: () => void;
	reload: () => Promise<unknown>;
	showPageError: (message: string | null) => void;
	formatError: (error: unknown) => string;
}): Promise<void> {
	input.setSaving();
	try {
		await input.save(input.account.id, input.date, input.interval);
	} catch (error) {
		const message = input.formatError(error);
		if (input.isCurrent()) input.showDialogError(message);
		else
			input.showPageError(
				`Could not save the renewal date for ${input.account.name}: ${message}`,
			);
		return;
	}
	// The write succeeded; close its dialog even if the reload fails.
	if (input.isCurrent()) input.closeDialog();
	try {
		await input.reload();
		input.showPageError(null);
	} catch (error) {
		input.showPageError(input.formatError(error));
	}
}
