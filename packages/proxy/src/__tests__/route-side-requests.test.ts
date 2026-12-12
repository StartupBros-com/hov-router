import { describe, expect, it } from "bun:test";
import { classifyClaudeCodeRequest } from "@hov-router/core";
// The adapter's own classifier, read across the package boundary on purpose:
// the Router must agree with it on what the adapter answers itself (#1178, #1216).
import {
	isCompaction,
	isMainThread,
	isRecap,
	isSubagent,
	isTitle,
	newestHuman,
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
const OUTPUT_LIMIT_REMINDER =
	"<system-reminder>\nOutput token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.\n</system-reminder>";
const system = (entrypoint: string, extra = "") => [
	{ type: "text", text: `${BILLING} cc_entrypoint=${entrypoint};${extra}` },
	{ type: "text", text: "You are Claude Code." },
];

// Shapes seen in the adapter log on 2026-12-08 through 12-10, plus planted negatives.
// Each fixture is checked against both Router side-request routing and agy-adapter admission.
const FIXTURES: ReadonlyArray<{
	label: string;
	body: Body;
	headers?: Record<string, string>;
	expected: "served" | "helper" | "compact" | "agent";
	expectedKind:
		| "main_turn"
		| "title"
		| "helper"
		| "agent"
		| "fork_recap"
		| "fork_compact";
	adapterLocalFallback: boolean;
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
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		label: "headless main turn",
		body: { system: system("sdk-cli"), tools: [TOOL], messages: user("go") },
		expected: "served",
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		// Claude Code 2.1.346 after a max_tokens stop (captured 2026-12-11, trimmed): the adapter attaches it to the turn
		// still running in agy, so the Router must serve it.
		label: "continuation after max_tokens",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: [
				...user("say hi"),
				{
					role: "system",
					content: "# Environment\n - Primary working directory: /w",
				},
				{ role: "assistant", content: [{ type: "text", text: "PART-1" }] },
				{
					role: "user",
					content: [{ type: "text", text: OUTPUT_LIMIT_REMINDER }],
				},
			],
		},
		expected: "served",
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		label: "continuation after a compaction and max_tokens",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: dripping.",
						},
						{ type: "text", text: OUTPUT_LIMIT_REMINDER },
					],
				},
				{
					role: "system",
					content: [{ type: "text", text: "Today's date is 2026-12-11." }],
				},
			],
		},
		expected: "served",
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		label: "main turn quoting recap mid-sentence (planted negative)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user(
				'Explain why "The user stepped away and is coming back." appeared.',
			),
		},
		expected: "served",
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		label: "main turn quoting compaction mid-sentence (planted negative)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user(
				'Debug why "Your task is to create a detailed summary of the conversation" ran.',
			),
		},
		expected: "served",
		expectedKind: "main_turn",
		adapterLocalFallback: false,
	},
	{
		label: "away recap (main-shaped fork)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user("The user stepped away and is coming back."),
		},
		expected: "helper",
		expectedKind: "fork_recap",
		adapterLocalFallback: true,
	},
	{
		label: "compaction (main-shaped fork)",
		body: {
			system: system("cli"),
			tools: [TOOL],
			messages: user(
				"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation",
			),
		},
		expected: "compact",
		expectedKind: "fork_compact",
		adapterLocalFallback: true,
	},
	{
		label: "session title",
		body: {
			system: system("cli"),
			messages: user("<session>fix the bug</session>"),
			output_config: TITLE_FORMAT,
		},
		expected: "helper",
		expectedKind: "title",
		adapterLocalFallback: true,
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
		expectedKind: "helper",
		adapterLocalFallback: false,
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
		expectedKind: "helper",
		adapterLocalFallback: false,
	},
	{
		label: "call with no system prompt",
		body: { messages: user("hi"), output_config: { effort: "low" } },
		expected: "helper",
		expectedKind: "helper",
		adapterLocalFallback: false,
	},
	{
		label: "subagent marked by header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: { "x-claude-code-agent-id": "agent-1" },
		expected: "agent",
		expectedKind: "agent",
		adapterLocalFallback: false,
	},
	{
		label: "nested subagent marked by parent header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: { "x-claude-code-parent-agent-id": "agent-1" },
		expected: "agent",
		expectedKind: "agent",
		adapterLocalFallback: false,
	},
	{
		label: "subagent marked only on the system billing line",
		body: {
			system: system("cli", " cc_is_subagent=true;"),
			tools: [TOOL],
			messages: user("search"),
		},
		expected: "agent",
		expectedKind: "agent",
		adapterLocalFallback: false,
	},
	{
		label: "subagent marked only by the billing header",
		body: { system: system("cli"), tools: [TOOL], messages: user("search") },
		headers: {
			"x-anthropic-billing-header": "cc_version=2.1.340; cc_is_subagent=true",
		},
		expected: "agent",
		expectedKind: "agent",
		adapterLocalFallback: false,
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
		expectedKind: "agent",
		adapterLocalFallback: false,
	},
];

describe("classifyRouteSideRequest", () => {
	it.each(FIXTURES)("$label is $expected ($expectedKind)", ({
		body,
		headers,
		expected,
		expectedKind,
	}) => {
		const h = new Headers(headers);
		expect(classifyRouteSideRequest(body, h)).toBe(expected);
		expect(classifyClaudeCodeRequest(body, h)).toBe(expectedKind);
	});

	it.each(FIXTURES)("agrees with the adapter on $label", ({
		body,
		headers,
		adapterLocalFallback,
	}) => {
		const h = new Headers(headers);
		const routerClass = classifyRouteSideRequest(body, h);
		const adapterAdmits = Boolean(isTitle(body) || isMainThread(body, h));
		if (routerClass === "served") {
			// Only real main turns reach agy: adapter admits them AND does not intercept as title/recap/compact.
			expect(adapterAdmits).toBe(true);
			expect(isTitle(body)).toBe(false);
			const { parts, resume } = newestHuman(body.messages as unknown[]);
			expect(isRecap(parts)).toBe(false);
			expect(isCompaction(parts)).toBe(false);
			expect(parts.length > 0 || resume !== null).toBe(true);
		} else if (routerClass === "helper") {
			expect(isSubagent(h, body)).toBe(false);
			// Locally-handled helpers (title, fork_recap) stay admitted by agy-adapter as fallbacks
			// when sideRequests is unset; pure tool-less helpers are refused by agy-adapter.
			expect(adapterAdmits).toBe(adapterLocalFallback);
			if (adapterLocalFallback && !isTitle(body)) {
				const { parts } = newestHuman(body.messages as unknown[]);
				expect(isRecap(parts)).toBe(true);
			}
		} else if (routerClass === "compact") {
			expect(isSubagent(h, body)).toBe(false);
			expect(adapterAdmits).toBe(true);
			const { parts } = newestHuman(body.messages as unknown[]);
			expect(isCompaction(parts)).toBe(true);
		} else if (routerClass === "agent") {
			expect(adapterAdmits).toBe(false);
			const tools = body.tools;
			const hasTools = Array.isArray(tools) && tools.length > 0;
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
