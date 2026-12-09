import { describe, expect, it } from "bun:test";
// The adapter's own classifier, read across the package boundary on purpose:
// the Router must agree with it on what the adapter answers itself (#1178).
import {
	isMainThread,
	isSubagent,
	isTitle,
} from "../../../agy-adapter/src/request";
import { classifyRouteSideRequest } from "../route-side-requests";

type Body = Record<string, unknown>;

const BILLING = "x-anthropic-billing-header: cc_version=2.1.340.ee2;";
const TOOL = {
	name: "Bash",
	description: "Run a command",
	input_schema: { type: "object", properties: {} },
};
const TITLE_FORMAT = {
	format: {
		type: "json_schema",
		schema: { type: "object", properties: { title: { type: "string" } } },
	},
};
const OTHER_FORMAT = {
	format: {
		type: "json_schema",
		schema: { type: "object", properties: { verdict: { type: "string" } } },
	},
};

const user = (text: string) => [{ role: "user", content: text }];
const system = (entrypoint: string, extra = "") => [
	{ type: "text", text: `${BILLING} cc_entrypoint=${entrypoint};${extra}` },
	{ type: "text", text: "You are Claude Code." },
];

// Shapes seen in the adapter log on 2026-12-08 and 12-09, plus the ones the
// adapter answers itself. Each fixture is checked against the adapter below.
const FIXTURES: ReadonlyArray<{
	label: string;
	body: Body;
	headers?: Record<string, string>;
	expected: "served" | "helper" | "agent";
}> = [
	{
		label: "interactive main turn",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user("fix the bug"),
			output_config: { effort: "xhigh" },
		},
		expected: "served",
	},
	{
		label: "headless main turn",
		body: { system: system("sdk-cli"), tools: [TOOL], messages: user("go") },
		expected: "served",
	},
	{
		label: "away recap (main-shaped)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user("The user stepped away and is coming back."),
		},
		expected: "served",
	},
	{
		label: "compaction (main-shaped)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user(
				"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation",
			),
		},
		expected: "served",
	},
	{
		label: "session title",
		body: {
			system: system("cli"),
			messages: user("<session>fix the bug</session>"),
			output_config: TITLE_FORMAT,
		},
		expected: "served",
	},
	{
		label: "headless reader with an empty tool list",
		body: {
			system: system("sdk-cli"),
			tools: [],
			messages: user("Read this session and guess the next question."),
			thinking: { type: "adaptive" },
			output_config: { effort: "high" },
			stream: true,
		},
		expected: "helper",
	},
	{
		label: "status check with no tools key",
		body: {
			system: system("cli"),
			messages: user(
				"A user kicked off a Claude Code agent to do a coding task.",
			),
			output_config: OTHER_FORMAT,
		},
		expected: "helper",
	},
	{
		label: "call with no system prompt",
		body: { messages: user("hi"), output_config: { effort: "low" } },
		expected: "helper",
	},
	{
		label: "subagent marked by header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: { "x-claude-code-agent-id": "agent-1" },
		expected: "agent",
	},
	{
		label: "nested subagent marked by parent header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: { "x-claude-code-parent-agent-id": "agent-1" },
		expected: "agent",
	},
	{
		label: "subagent marked only on the system billing line",
		body: {
			system: system("cli", " cc_is_subagent=true;"),
			tools: [TOOL],
			messages: user("search"),
		},
		expected: "agent",
	},
	{
		label: "subagent marked only by the billing header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: {
			"x-anthropic-billing-header": "cc_version=2.1.340; cc_is_subagent=true",
		},
		expected: "agent",
	},
	{
		label: "headless run with tools and structured output",
		body: {
			system: system("sdk-cli"),
			tools: [TOOL, TOOL],
			messages: [...user("one"), { role: "assistant", content: "two" }],
			output_config: OTHER_FORMAT,
		},
		expected: "agent",
	},
];

describe("classifyRouteSideRequest", () => {
	it.each(FIXTURES)("$label is $expected", ({ body, headers, expected }) => {
		expect(classifyRouteSideRequest(body, new Headers(headers))).toBe(expected);
	});

	it.each(FIXTURES)("agrees with the adapter on $label", ({
		body,
		headers,
	}) => {
		const h = new Headers(headers);
		const adapterServes = Boolean(isTitle(body) || isMainThread(body, h));
		const routerClass = classifyRouteSideRequest(body, h);
		expect(routerClass === "served").toBe(adapterServes);
		const tools = body.tools;
		const hasTools = Array.isArray(tools) && tools.length > 0;
		if (routerClass === "helper") {
			expect(isSubagent(h, body)).toBe(false);
			expect(hasTools).toBe(false);
		} else if (routerClass === "agent") {
			expect(
				isSubagent(h, body) ||
					(hasTools &&
						Boolean((body.output_config as { format?: unknown })?.format)),
			).toBe(true);
		}
	});

	it.each([
		{ body: null },
		{ body: "text" },
		{ body: [] },
		{ body: 7 },
	])("leaves a body that is not a JSON object on the route ($body)", ({
		body,
	}) => {
		expect(classifyRouteSideRequest(body, new Headers())).toBe("served");
	});
});
