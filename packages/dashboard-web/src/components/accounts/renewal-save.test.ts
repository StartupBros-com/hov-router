/**
 * A renewal save that finishes after its dialog was dismissed must not close,
 * or show its result in, the dialog opened since (#1274).
 */
import { describe, expect, it } from "bun:test";
import { saveRenewalForDialog } from "./renewal-save";

function harness(options: { saveFails?: boolean; reloadFails?: boolean } = {}) {
	let current = true;
	let settle: () => void = () => {};
	const events: string[] = [];
	const pending = new Promise<void>((resolve, reject) => {
		settle = () =>
			options.saveFails ? reject(new Error("HTTP 500")) : resolve();
	});
	const run = saveRenewalForDialog({
		account: {
			id: "00000000-0000-4000-8000-000000000001",
			name: "pro-tertiary",
		},
		date: "2026-08-18",
		interval: "monthly",
		isCurrent: () => current,
		save: async (accountId, date, interval) => {
			events.push(`save ${accountId} ${date} ${interval}`);
			await pending;
		},
		setSaving: () => events.push("saving"),
		showDialogError: (message) => events.push(`dialog error: ${message}`),
		closeDialog: () => events.push("close dialog"),
		reload: async () => {
			events.push("reload");
			if (options.reloadFails) throw new Error("reload failed");
		},
		showPageError: (message) => events.push(`page error: ${message}`),
		formatError: (error) => (error as Error).message,
	});
	return {
		events,
		dismiss: () => {
			current = false;
		},
		finish: async () => {
			settle();
			await run;
		},
	};
}

describe("saveRenewalForDialog", () => {
	it("closes its own dialog and reloads after a save", async () => {
		const h = harness();
		await h.finish();
		expect(h.events).toEqual([
			"saving",
			"save 00000000-0000-4000-8000-000000000001 2026-08-18 monthly",
			"close dialog",
			"reload",
			"page error: null",
		]);
	});

	it("leaves a dialog opened since alone when the save lands late", async () => {
		const h = harness();
		h.dismiss();
		await h.finish();
		expect(h.events).not.toContain("close dialog");
		expect(h.events).toContain("reload");
	});

	it("shows a failure in its own dialog", async () => {
		const h = harness({ saveFails: true });
		await h.finish();
		expect(h.events.slice(-1)).toEqual(["dialog error: HTTP 500"]);
		expect(h.events).not.toContain("reload");
	});

	it("moves a late failure to the page instead of another dialog", async () => {
		const h = harness({ saveFails: true });
		h.dismiss();
		await h.finish();
		expect(h.events.some((e) => e.startsWith("dialog error"))).toBe(false);
		expect(h.events.slice(-1)).toEqual([
			"page error: Could not save the renewal date for pro-tertiary: HTTP 500",
		]);
	});

	it("still closes the dialog when only the reload fails", async () => {
		const h = harness({ reloadFails: true });
		await h.finish();
		expect(h.events).toContain("close dialog");
		expect(h.events.slice(-1)).toEqual(["page error: reload failed"]);
	});
});
