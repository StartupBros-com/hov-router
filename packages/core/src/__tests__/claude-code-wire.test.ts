import { describe, expect, it } from "bun:test";
import {
	classifyAdapterSideRequest,
	claudeCodeSystemText,
	extractClaudeCodeBillingFields,
	extractClaudeCodeEntrypoint,
	isClaudeCodeMainThreadRequest,
	isClaudeCodeSubagentRequest,
	isClaudeCodeTitleRequest,
} from "../claude-code-wire";

const TOOL = {
	name: "Bash",
	description: "Run command",
	input_schema: { type: "object", properties: {} },
};

describe("claude-code-wire", () => {
	it("extracts billing fields and entrypoint from system blocks and header", () => {
		const body = {
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.341; cc_entrypoint=sdk-cli;",
				},
				{ type: "text", text: "You are a Claude agent." },
			],
		};
		const headers = new Headers({
			"x-anthropic-billing-header": "cc_is_subagent=true",
		});

		expect(claudeCodeSystemText(body)).toContain("cc_entrypoint=sdk-cli");
		const fields = extractClaudeCodeBillingFields(headers, body);
		expect(fields.get("cc_version")).toBe("2.1.341");
		expect(fields.get("cc_entrypoint")).toBe("sdk-cli");
		expect(fields.get("cc_is_subagent")).toBe("true");
		expect(extractClaudeCodeEntrypoint(headers, body)).toBe("sdk-cli");
	});

	it("distinguishes header-only subagent checks from body-aware checks", () => {
		const bodyWithSystemSubagent = {
			system: "x-anthropic-billing-header: cc_is_subagent=true;",
		};
		const emptyHeaders = new Headers();

		expect(isClaudeCodeSubagentRequest(emptyHeaders)).toBe(false);
		expect(
			isClaudeCodeSubagentRequest(emptyHeaders, bodyWithSystemSubagent),
		).toBe(true);
		expect(
			isClaudeCodeSubagentRequest(
				new Headers({ "x-claude-code-agent-id": "agent-1" }),
			),
		).toBe(true);
		expect(
			isClaudeCodeSubagentRequest(
				new Headers({ "x-claude-code-parent-agent-id": "parent-1" }),
			),
		).toBe(true);
	});

	it("exhaustively partitions requests into served, helper, and agent with exact parity", () => {
		const titleFormat = {
			format: {
				type: "json_schema",
				schema: { properties: { title: { type: "string" } } },
			},
		};
		const otherFormat = {
			format: {
				type: "json_schema",
				schema: { properties: { status: { type: "string" } } },
			},
		};

		const cases = [
			{
				label: "main turn",
				body: { tools: [TOOL], messages: [] },
				expected: "served" as const,
			},
			{
				label: "title",
				body: { output_config: titleFormat, messages: [] },
				expected: "served" as const,
			},
			{
				label: "tool-less helper without format",
				body: { tools: [], messages: [] },
				expected: "helper" as const,
			},
			{
				label: "tool-less structured status check",
				body: { output_config: otherFormat, messages: [] },
				expected: "helper" as const,
			},
			{
				label: "subagent with tools",
				body: { tools: [TOOL], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-1" },
				expected: "agent" as const,
			},
			{
				label: "subagent without tools",
				body: { tools: [], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-2" },
				expected: "agent" as const,
			},
			{
				label: "headless structured-output agent with tools",
				body: { tools: [TOOL], output_config: otherFormat, messages: [] },
				expected: "agent" as const,
			},
		];

		for (const c of cases) {
			const h = new Headers(c.headers);
			const result = classifyAdapterSideRequest(c.body, h);
			expect(result).toBe(c.expected);
			const served =
				isClaudeCodeTitleRequest(c.body) ||
				isClaudeCodeMainThreadRequest(c.body, h);
			expect(result === "served").toBe(served);
		}
	});
});
