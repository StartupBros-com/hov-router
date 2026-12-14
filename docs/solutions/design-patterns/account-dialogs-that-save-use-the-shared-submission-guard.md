---
title: An Accounts dialog that saves goes through useDialogSubmission, because disabled buttons do not stop a dismissal
date: 2026-12-14
category: design-patterns
module: dashboard-accounts
problem_type: design_pattern
component: frontend
severity: medium
applies_when:
  - Adding a dialog to the Accounts page that awaits an API call before it closes
  - Changing how an account dialog closes, or what its save does once the request returns
  - Reviewing a dialog whose state lives in one useState slot shared by every account
root_cause: incorrect_assumption
resolution_type: code_fix
related_components:
  - AccountsTab
  - useDialogSubmission
  - Radix Dialog
tags:
  - dashboard
  - accounts-page
  - dialog
  - async-save
  - stale-completion
  - radix
---

# An Accounts dialog that saves goes through useDialogSubmission, because disabled buttons do not stop a dismissal

## Context

PR #1275 added a renewal-date dialog to the Accounts page, modelled on the public-value dialog. It:
- kept its state (account, error, saving flag) in one `useState` slot in `AccountsTab`;
- disabled its Cancel and Save buttons while saving;
- closed through `onOpenChange={(open) => !open && onClose()}`.

The save handler awaited the API call, then wrote that slot. Success closed the dialog; failure set its error.

The ChatGPT Pro review of #1275 found that a late save could reach the wrong dialog. Disabling the buttons does not stop Radix's own dismissal. Escape still calls `onOpenChange(false)`, and by Radix's default for a modal dialog so does a click outside it. So a user can dismiss a dialog that is still saving, then open the same dialog for another account. Both share one state slot, so when the first save returns:
- success closes the new dialog;
- failure shows its error inside the new dialog.

The repo already had the answer: `useDialogSubmission` in `packages/dashboard-web/src/hooks/useDialogSubmission.ts`, added in PR #810. It guards both halves:
- its `close` ignores a dismissal while a save is pending;
- a save run through it drops its completion when the dialog's target changed, or the dialog closed, since the save started.

The priority, custom-endpoint, model-mappings, rename and delete dialogs use it. #1275 did not find it. It fixed the renewal dialog with a third, local guard instead: `saveRenewalForDialog` in `packages/dashboard-web/src/components/accounts/renewal-save.ts`, plus a per-open counter in `AccountsTab`. That covers the late completion but still lets the dialog close while saving. The public-value dialog still has the unguarded shape. Moving both onto the hook and deleting the local guard is issue #1278, open as of this writing.

## Guidance

- **Use `useDialogSubmission` for any dialog that awaits a save.** `AccountPriorityDialog` is the reference shape:
  - route Radix's `onOpenChange` through `submission.close(...)`;
  - pass `closeDisabled` to `DialogContent` while the save is pending;
  - run the save with `submission.submit(work, onSuccess)`.
- **Disabled Cancel and Save buttons are not "cannot close".** Escape and outside clicks reach `onOpenChange` regardless of them.
- **A save completion must not write dialog state once its dialog has gone.** The hook already handles this. If its failure can no longer be shown in the dialog, send it to the page's error banner rather than dropping it.
- **Do not add another local guard.** If the hook does not fit a dialog, change the hook so there is still one way.

## Why This Matters

The failure is silent and confusing. The user sees one account's dialog close by itself, or it shows an error that belongs to another account's save, and nothing on screen names the other account. A save that succeeded can look like it failed. Unit tests whose API mock resolves at once never open the window between the request and its answer, so the bug only shows up with a request held open.

## When to Apply

- Building or reviewing any Accounts dialog that awaits a request before closing.
- Any dialog whose open state is one `useState` slot reused for every account, so two openings share it.
- Re-login dialogs (Anthropic, Codex, Qwen) have a timer-based variant of the same race. Issue #1278 lists it as unconfirmed.

## Examples

Before: the renewal dialog as first written. The public-value dialog still looks like this.

```tsx
<Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>

const handleSave = async (label: string) => {
	setDialog((s) => ({ ...s, error: null, isSaving: true }));
	const outcome = await save(label);
	if (!outcome.ok) {
		setDialog((s) => ({ ...s, error: outcome.error, isSaving: false }));
		return;
	}
	// Closes whichever dialog is open now, even another account's.
	setDialog({ account: null, error: null, isSaving: false });
};
```

After: the shared shape, as `AccountPriorityDialog` uses it.

```tsx
const submission = useDialogSubmission(account?.id, isOpen);

await submission.submit(
	() => onUpdatePriority(account.id, priorityValue),
	() => onOpenChange(false),
);

<Dialog
	open={isOpen}
	onOpenChange={(open) => submission.close(() => onOpenChange(open))}
>
	<DialogContent closeDisabled={isUpdating}>
```

### Reproducing the race in a browser

The request has to stay open while you act. In headless Chromium:
1. Enable the DevTools `Fetch` domain with a pattern for the save's URL, for example `/api/accounts/*/renewal`. The POST then pauses at `Fetch.requestPaused`.
2. Press Escape and open the dialog for another account. Wait a moment after Escape. When this was reproduced for #1275, a click sent straight after Escape was lost because the page was still briefly blocking pointer events.
3. Release the request with `Fetch.continueRequest` (the success case) or `Fetch.failRequest` (the failure case).

The dashboard's API client retries once after a network failure or a 5xx response, but not after a 4xx or a timeout (`retries: 1` in its constructor in `packages/dashboard-web/src/api.ts`). A failure reproduced with `Fetch.failRequest` is a network failure, so both attempts have to be failed.

## Related

- PR #1275: where the renewal dialog's race was found and fixed with the local guard.
- Issue #1278: move the public-value and renewal-date dialogs onto `useDialogSubmission`.
- PR #810: added `useDialogSubmission`. Its tests include "old completion cannot close or report errors to a new target".
- Issue #1274: the renewal-date feature.
- `docs/solutions/design-patterns/accounts-row-says-each-fact-once.md`: the Accounts row these dialogs edit.
