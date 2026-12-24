import { describe, expect, it } from "bun:test";
import { codexModelLine, newestCodexLineModel } from "./codex-model-lines";

describe("Codex line resolution", () => {
	it("orders numeric components, not catalog positions", () => {
		const ids = ["gpt-6-astra", "gpt-6.10-astra", "gpt-6.2-astra", "gpt-8-sol"];
		expect(newestCodexLineModel("gpt-astra", ids)).toBe("gpt-6.10-astra");
		expect(newestCodexLineModel("gpt-astra", [...ids].reverse())).toBe(
			"gpt-6.10-astra",
		);
		expect(newestCodexLineModel("gpt-sol", ids)).toBe("gpt-8-sol");
	});

	it.each([
		"astra",
		"sol",
	])("adopts future %s versions without a release list", (family) => {
		const line = `gpt-${family}`;
		expect(
			newestCodexLineModel(line, [`gpt-6-${family}`, `gpt-6.2-${family}`]),
		).toBe(`gpt-6.2-${family}`);
		expect(
			newestCodexLineModel(line, [`gpt-6.10-${family}`, `gpt-7-${family}`]),
		).toBe(`gpt-7-${family}`);
		expect(
			newestCodexLineModel(line, [`gpt-7-${family}`, `gpt-7.0.1-${family}`]),
		).toBe(`gpt-7.0.1-${family}`);
		expect(newestCodexLineModel(line, [`gpt-5.6-${family}`])).toBe(
			`gpt-5.6-${family}`,
		);
		expect(newestCodexLineModel(line, [])).toBeNull();
	});

	it.each([
		"gpt-astra",
		"gpt-07-astra",
		"gpt-7.02-astra",
		"gpt-7.-astra",
		"gpt-7.2-astra-preview",
		"gpt-7-preview-astra",
		"gpt-7.2-astra-20261202",
		"gpt-9007199254740992-astra",
		"gpt-7.9007199254740992-astra",
		"gpt-7-astra\n",
		"gpt-7-astra ",
		"gpt-7-terra",
		"gpt-0-astra",
		"gpt-7..2-astra",
		"gpt--7-astra",
		"gpt-7e2-astra",
		`gpt-${"1.".repeat(40)}1-astra`,
	])("rejects an unrecognized identity: %j", (id) => {
		expect(codexModelLine(id)).toBeNull();
		expect(newestCodexLineModel("gpt-astra", [id])).toBeNull();
	});

	it("does not cross families or invent availability", () => {
		expect(codexModelLine("gpt-6.2-astra")).toBe("gpt-astra");
		expect(codexModelLine("gpt-6.2-sol")).toBe("gpt-sol");
		expect(newestCodexLineModel("gpt-astra", ["gpt-8-sol"])).toBeNull();
		expect(newestCodexLineModel("gpt-sol", ["gpt-8-astra"])).toBeNull();
		expect(newestCodexLineModel("claude-opus", ["gpt-8-astra"])).toBeNull();
	});

	it("breaks equivalent-version ties independently of catalog order", () => {
		const ids = ["gpt-6.2.0-sol", "gpt-6.2-sol"];
		expect(newestCodexLineModel("gpt-sol", ids)).toBe("gpt-6.2-sol");
		expect(newestCodexLineModel("gpt-sol", [...ids].reverse())).toBe(
			"gpt-6.2-sol",
		);
	});
});
