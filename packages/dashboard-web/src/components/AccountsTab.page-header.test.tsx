import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { queryKeys } from "../lib/query-keys";
import { AccountsTab } from "./AccountsTab";

const H1 = '<h1 class="text-2xl font-semibold tracking-tight">Accounts</h1>';
const DESCRIPTION =
	'<p class="text-sm text-muted-foreground">Provider accounts, usage limits and routing settings</p>';

function render(seed: (queryClient: QueryClient) => void = () => undefined) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false, retryOnMount: false } },
	});
	seed(queryClient);
	try {
		return renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<AccountsTab />
			</QueryClientProvider>,
		);
	} finally {
		queryClient.clear();
	}
}

describe("Accounts page header", () => {
	it("stays visible above the loading state, without actions until accounts arrive", () => {
		const html = render();
		expect(html.match(/<h1\b/g)).toHaveLength(1);
		expect(html).toContain(H1 + DESCRIPTION);
		expect(html.indexOf(H1)).toBeLessThan(html.indexOf('role="status"'));
		expect(html).not.toContain("Add Account");
	});

	afterEach(() => setSystemTime());
	it("shows one reset disclosure above Codex accounts without changing the controls", () => {
		// The existing weekly pace markers also depend on the render timestamp.
		setSystemTime(new Date("2030-01-15T12:00:00Z"));
		const now = Date.now();
		const time = (hours: number) =>
			new Date(now + hours * 3600000).toISOString();
		const rows = ["North", "South"].map((name) => ({
			id: name,
			name,
			provider: "codex",
			tokenStatus: "valid",
			priority: 0,
			usageData: { seven_day: { utilization: 100, resets_at: time(6) } },
		}));
		const bulletin = {
			status: "current",
			issuedAt: time(-1),
			validUntil: time(2),
			advisories: [
				{
					id: "notice",
					product: "codex",
					kind: "reset_announced",
					timing: "around",
					sourceZone: "+00:00",
					sourceUrl: "https://example.org/notice",
					plans: null,
					windows: null,
					announcedAt: time(-1),
					expectedAt: time(1),
					expiresAt: time(3),
				},
			],
			observations: [
				{
					advisoryId: "notice",
					accountId: "North",
					status: "early",
					observedAt: now,
				},
			],
		};
		const page = (data: unknown, accounts = rows) =>
			render((client) => {
				client.setQueryData(queryKeys.accounts(), accounts);
				client.setQueryData(queryKeys.resetAdvisories(), data);
			});
		const html = page(bulletin);
		expect(html.match(/Codex reset announced/g)).toHaveLength(1);
		expect(html.indexOf("Codex reset announced")).toBeLessThan(
			html.indexOf("Search accounts"),
		);
		expect(html).toContain("Expected around");
		expect(html).toContain("1 of 2 refilled");
		expect(page(bulletin, [rows[0]])).toContain("1 of 1 refilled");
		expect(page(bulletin, [rows[1]])).not.toContain("1 of 1 refilled");
		expect(html).toContain('href="https://example.org/notice"');
		const disabled = page({ status: "disabled", advisories: [] });
		expect(html.replace(/<aside[^>]*>.*?<\/aside>/s, "")).toBe(disabled);
		expect(page({ ...bulletin, advisories: [] })).toBe(disabled);
		expect(page({ ...bulletin, validUntil: time(-1) })).toBe(disabled);
		expect(
			page(bulletin, [{ ...rows[0], provider: "anthropic" }]),
		).not.toContain("Codex reset announced");
	});

	it("renders a load error below the header", () => {
		const html = render((queryClient) => {
			queryClient
				.getQueryCache()
				.build(queryClient, { queryKey: queryKeys.accounts() })
				.setState({
					status: "error",
					error: new Error("Accounts fetch failed"),
					fetchStatus: "idle",
				});
		});
		expect(html.match(/<h1\b/g)).toHaveLength(1);
		expect(html.indexOf(H1)).toBeLessThan(html.indexOf('role="alert"'));
		expect(html).toContain("Accounts could not load");
	});

	it("keeps the loaded header's classes, description and actions row", () => {
		const html = render((queryClient) => {
			queryClient.setQueryData(queryKeys.accounts(), []);
		});
		expect(html.match(/<h1\b/g)).toHaveLength(1);
		expect(html).toContain(
			`<div class="flex flex-wrap items-center justify-between gap-4"><div>${H1}${DESCRIPTION}</div><div class="flex min-w-0 flex-wrap items-center gap-3">`,
		);
		expect(html).toContain("Add Account");
	});
});
