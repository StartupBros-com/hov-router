import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fillVerifySection, verifySection } from "../router-release-notes";

const section = verifySection({
	tag: "v6.2.1",
	sha: "786722ba026b7095e31aef91ca62f34bda79d490",
	digest: "d6af6b2fa24873b6876ffd86bd41513f97536160bf7cd75670f1393e8edc2011",
	bundleSha: "066a87ca559a3476a5c47317b9bb997073890dfb54bfc6e5c34d70cbf7aeff61",
});

test("writes the same checks as the guide's block, which binary-install.test.ts runs", () => {
	const guide = readFileSync(
		join(import.meta.dir, "../../docs/hov-router-releases.md"),
		"utf8",
	)
		.split("<!-- router-release-provenance-v6.2.1 -->\n")[1]
		.split("```\n")[0];
	// The notes' block runs beside the downloaded files instead of on an install.
	const block = section
		.slice(section.indexOf("```bash"), section.lastIndexOf("```"))
		.replace(
			"binary=./hov-router-linux-amd64",
			'binary="$HOME/.local/lib/hov-router/6.2.1/hov-router"',
		)
		.replace("  sha256sum --check --strict SHA256SUMS\n", "");
	expect(block).toBe(guide);
});

test("fills the one verify section and nothing else, however often it runs", () => {
	const notes =
		"Summary.\n\n## Highlights\n\n- One\n\n## Verify the download\n\nold\n\n## Changes\n\n### Bug Fixes\n";
	const filled = fillVerifySection(notes, section);
	expect(filled).toBe(
		notes.replace("## Verify the download\n\nold\n", section),
	);
	expect(fillVerifySection(filled, section)).toBe(filled);
	expect(fillVerifySection("Hi.\n\n## Verify the download\n", section)).toBe(
		`Hi.\n\n${section}`,
	);
});

test("refuses notes without exactly one verify heading", () => {
	for (const notes of [
		"Hi.\n",
		`${section}\n${section}`,
		"### Verify the download\n",
	])
		expect(() => fillVerifySection(notes, section)).toThrow("need one");
});
