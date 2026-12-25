import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TailscaleDashboardLink } from "./ApiKeyAuthDialog";

describe("TailscaleDashboardLink", () => {
	it("is a plain same-tab link to the Tailscale page", () => {
		const html = renderToStaticMarkup(
			<TailscaleDashboardLink href="https://router.example.ts.net/accounts" />,
		);
		expect(html).toContain('href="https://router.example.ts.net/accounts"');
		expect(html).toContain("Open on Tailscale");
		expect(html).toContain("without a key");
		expect(html).not.toContain("target=");
	});
});
