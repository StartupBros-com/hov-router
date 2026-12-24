import { describe, expect, it } from "bun:test";
import {
	distillClaudeCodeForkRequest,
	FORK_COMPACT_MAX_CHARS,
	FORK_RECAP_MAX_CHARS,
} from "../claude-code-fork-distiller";

const BILLING_SYSTEM = [
	{
		type: "text",
		text: "x-anthropic-billing-header: cc_version=2.1.341; cc_entrypoint=cli;",
	},
	{
		type: "text",
		text: "You are Claude Code, Anthropic's official CLI for Claude.",
	},
];

const TOOLS = [
	{
		name: "Bash",
		description: "Run command",
		input_schema: {
			type: "object",
			properties: { command: { type: "string" } },
		},
	},
	{
		type: "web_search_20250305",
		name: "web_search",
	},
];

describe("distillClaudeCodeForkRequest", () => {
	it("strips tools, tool_choice, thinking, output_config.effort, and clear_thinking edits on fork_recap while preserving system header and flattening historical tool blocks", () => {
		const body: Record<string, unknown> = {
			model: "claude-haiku-5-5",
			system: BILLING_SYSTEM,
			tools: TOOLS,
			tool_choice: { type: "auto" },
			thinking: { type: "adaptive" },
			output_config: { effort: "xhigh" },
			context_management: {
				edits: [
					{ type: "clear_thinking_20251015" },
					{ type: "clear_tool_uses_20250919" },
				],
			},
			messages: [
				{ role: "user", content: "Fix the auth middleware bug." },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "internal reasoning", signature: "" },
						{ type: "text", text: "Let me inspect auth.ts." },
						{
							type: "tool_use",
							id: "toolu_1",
							name: "Read",
							input: { file_path: "src/auth.ts" },
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: "export function verifyToken() { return false; }",
						},
					],
				},
				{
					role: "assistant",
					content: [
						{ type: "text", text: "Found the null check bug in auth.ts." },
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "The user stepped away and is coming back. Recap in under 40 words.",
						},
					],
				},
			],
		};

		const stats = distillClaudeCodeForkRequest(body, "fork_recap");
		expect(stats.kind).toBe("fork_recap");
		expect(stats.flattenedToolBlocks).toBe(2);

		// System billing + Claude Code identity preserved intact
		expect(body.system).toEqual(BILLING_SYSTEM);
		// Tools, tool_choice, thinking, output_config.effort stripped
		expect(body.tools).toBeUndefined();
		expect(body.tool_choice).toBeUndefined();
		expect(body.thinking).toBeUndefined();
		expect(body.output_config).toBeUndefined();
		// clear_thinking stripped, other context_management edits kept
		expect(body.context_management).toEqual({
			edits: [{ type: "clear_tool_uses_20250919" }],
		});

		// Zero tool_use, tool_result, or thinking blocks remain anywhere in messages
		const serialized = JSON.stringify(body.messages);
		expect(serialized).not.toContain('"type":"tool_use"');
		expect(serialized).not.toContain('"type":"tool_result"');
		expect(serialized).not.toContain('"type":"thinking"');
		expect(serialized).toContain("Read(src/auth.ts)");
		expect(serialized).toContain("verifyToken");
		expect(serialized).toContain("The user stepped away and is coming back.");
	});

	it("strips thinking, output_config.effort, historical thinking blocks, and clear_thinking edits on fork_compact while preserving PreCompact hook instructions verbatim", () => {
		const preCompactMarker =
			"Preserve these in the summary, verbatim where present in the conversation:\n1. Work tracking: PR #1216\n2. XYZZY-VERBATIM-MARKER";
		const body: Record<string, unknown> = {
			model: "claude-sonnet-5-5",
			system: BILLING_SYSTEM,
			tools: TOOLS,
			tool_choice: { type: "none" },
			thinking: { type: "adaptive" },
			output_config: { effort: "xhigh" },
			context_management: {
				edits: [{ type: "clear_thinking_20251015" }],
			},
			messages: [
				{ role: "user", content: "GOAL_ANCHOR: build native agy parity" },
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "prior reasoning",
							signature: "sig-abc123",
						},
						{ type: "text", text: "Starting analysis." },
					],
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation.",
						},
						{ type: "text", text: preCompactMarker },
					],
				},
			],
		};

		const stats = distillClaudeCodeForkRequest(body, "fork_compact");

		expect(body.system).toEqual(BILLING_SYSTEM);
		expect(body.tools).toBeUndefined();
		expect(body.tool_choice).toBeUndefined();
		// clear_thinking was the only edit -> context_management deleted completely
		expect(body.context_management).toBeUndefined();
		// fork_compact strips thinking and output_config.effort so helperModel stays fast and never 400s on Haiku
		expect(body.thinking).toBeUndefined();
		expect(body.output_config).toBeUndefined();
		expect(stats.strippedThinkingBlocks).toBe(1);
		expect(JSON.stringify(body.messages)).not.toContain('"type":"thinking"');
		const msgs = body.messages as Array<{
			role: string;
			content: Array<{ type: string; text: string }>;
		}>;
		const last = msgs[msgs.length - 1];
		expect(last.content[1].text).toBe(preCompactMarker);

		// Also verify enabled thinking + non-effort output_config fields preserved cleanly
		const bodyWithFormat: Record<string, unknown> = {
			system: BILLING_SYSTEM,
			thinking: { type: "enabled", budget_tokens: 4096 },
			output_config: { effort: "high", format: { type: "text" } },
			messages: [
				{
					role: "user",
					content:
						"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nSummarize.",
				},
			],
		};
		distillClaudeCodeForkRequest(bodyWithFormat, "fork_compact");
		expect(bodyWithFormat.thinking).toBeUndefined();
		expect(bodyWithFormat.output_config).toEqual({
			format: { type: "text" },
		});
	});

	it("applies recency + goal-anchored budget when history exceeds threshold while keeping alternating roles, omitted human directives, and verbatim final prompt", () => {
		expect(FORK_RECAP_MAX_CHARS).toBe(60_000);
		expect(FORK_COMPACT_MAX_CHARS).toBe(520_000);

		const preCompactInstructions =
			"Preserve these verbatim:\n- UNIQUE_PRECOMPACT_INSTRUCTION_999";
		const midConstraint =
			"CONSTRAINT_MID_TURN: never modify packages/billing/ and always run pnpm typecheck.";
		const messages: Array<{ role: string; content: unknown }> = [
			{
				role: "user",
				content:
					"OPENING_GOAL_ANCHOR: migrate billing pipeline to idempotent queue",
			},
			{ role: "assistant", content: `EARLY_FILLER_0 ${"a".repeat(25_000)}` },
			{ role: "user", content: `MIDDLE_FILLER_1 ${"b".repeat(25_000)}` },
			{ role: "assistant", content: `MIDDLE_FILLER_2 ${"c".repeat(25_000)}` },
			{ role: "user", content: midConstraint },
			{ role: "assistant", content: `MIDDLE_FILLER_4 ${"e".repeat(25_000)}` },
			{ role: "user", content: "RECENT_USER_TURN: verify retry backoff test" },
			{
				role: "assistant",
				content: "RECENT_ASSISTANT_TURN: retry backoff test passed 12/12.",
			},
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation.",
					},
					{ type: "text", text: preCompactInstructions },
				],
			},
		];
		const body: Record<string, unknown> = {
			system: BILLING_SYSTEM,
			tools: TOOLS,
			messages,
		};

		const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
			maxChars: 12_000,
		});
		expect(stats.omittedMessages).toBeGreaterThan(0);
		expect(stats.preservedOmittedUserDirectives).toBe(1);

		const distilled = body.messages as Array<{
			role: string;
			content: unknown;
		}>;
		const serialized = JSON.stringify(distilled);
		expect(serialized.length).toBeLessThanOrEqual(12_000);
		// Opening goal anchored
		expect(serialized).toContain("OPENING_GOAL_ANCHOR");
		// Concise mid-session user directive survived omission!
		expect(serialized).toContain("CONSTRAINT_MID_TURN");
		// Recent turns preserved
		expect(serialized).toContain("RECENT_USER_TURN");
		expect(serialized).toContain("RECENT_ASSISTANT_TURN");
		// Huge middle filler dropped
		expect(serialized).not.toContain("MIDDLE_FILLER_1");
		expect(serialized).not.toContain("MIDDLE_FILLER_2");
		// PreCompact instructions preserved verbatim in the final user turn
		const last = distilled[distilled.length - 1];
		expect(last.role).toBe("user");
		expect(
			(last.content as Array<{ type: string; text: string }>)[1]?.text,
		).toBe(preCompactInstructions);
		// Valid Anthropic role alternation: starts with user, alternates strictly
		expect(distilled[0].role).toBe("user");
		for (let i = 1; i < distilled.length; i++) {
			expect(distilled[i].role).not.toBe(distilled[i - 1].role);
		}
	});

	for (const tail of [
		[],
		[
			{ role: "user", content: "Review status" },
			{ role: "assistant", content: "Checking" },
		],
	]) {
		it(`delivers counted excerpts without a founding user anchor (tail ${tail.length})`, () => {
			const last = { role: "user", content: "Summarize this session." };
			const body = {
				messages: [
					{ role: "assistant", content: "Ready" },
					{ role: "user", content: "Do not edit ORCHID_DOCUMENT." },
					{ role: "assistant", content: "x".repeat(30_000) },
					...tail,
					last,
				],
			};
			const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
				maxChars: 6000,
			});
			expect(stats.preservedOmittedUserDirectives).toBe(1);
			expect(JSON.stringify(body.messages)).toContain("ORCHID_DOCUMENT");
			expect(body.messages[0].role).toBe("user");
			expect(body.messages.at(-1)).toEqual(last);
		});
	}

	it("omits pasted and nonhuman records from the excerpt digest and preserves a late correction", () => {
		const body = {
			messages: [
				{ role: "user", content: "Goal" },
				{ role: "user", isMeta: true, content: "META_BAIT" },
				{ role: "user", origin: { kind: "agent" }, content: "AGENT_BAIT" },
				{
					role: "user",
					content:
						'Review this <pasted_content id="abc">PASTE_BAIT</pasted_content> instead',
				},
				{
					role: "user",
					content: `${"Details. ".repeat(80)}Never publish LATEST_VETO.`,
				},
				{ role: "assistant", content: "x".repeat(30_000) },
				{ role: "user", content: "Summarize." },
			],
		};
		const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
			maxChars: 12_000,
		});
		const sent = JSON.stringify(body.messages);
		expect(sent).not.toContain("_BAIT");
		expect(sent).toContain("LATEST_VETO");
		expect(sent).not.toContain("Verbatim human");
		expect(stats.preservedOmittedUserDirectives).toBeGreaterThan(0);
	});

	it("keeps a typed message that mentions the reminder tag in the excerpt digest, and drops the injected block", () => {
		const mention =
			"Our hook prints <system-reminder> into the log. Do NOT delete the log_KEEP.";
		for (const typed of [mention, `<system-reminder> is the tag. ${mention}`]) {
			const body = {
				messages: [
					{ role: "user", content: "Goal" },
					{
						role: "user",
						content: `<system-reminder>INJECTED_BAIT</system-reminder>\n${typed}`,
					},
					{ role: "assistant", content: "x".repeat(30_000) },
					{ role: "user", content: "Summarize." },
				],
			};
			distillClaudeCodeForkRequest(body, "fork_compact", { maxChars: 12_000 });
			const sent = JSON.stringify(body.messages);
			expect(sent).toContain("Do NOT delete the log_KEEP");
			expect(sent).not.toContain("INJECTED_BAIT");
		}
	});

	it("counts none of a reminder block whose own text holds a tag alone on a line as the human's words", () => {
		const O = "<system-reminder>";
		const C = "</system-reminder>";
		for (const injected of [
			`${O}\nhead\n${C}\nINJECTED_TAIL_BAIT\n${C}`,
			`${O}\nINJECTED_HEAD_BAIT\nwrap a note with\n${O}\nmore\n${C}`,
			`${O}\nhead\n${C}\nINJECTED_MIDDLE_BAIT\n${O}\ntail\n${C}`,
		]) {
			// A message whose only block is text is replayed as one string in a later request, so the reminder is
			// read the same way in both forms.
			for (const content of [[{ type: "text", text: injected }], injected]) {
				const body = {
					messages: [
						{ role: "user", content: "Goal" },
						{ role: "user", content: "Do NOT delete the log_KEEP." },
						{ role: "user", content },
						{ role: "assistant", content: "x".repeat(30_000) },
						{ role: "user", content: "Summarize." },
					],
				};
				const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
					maxChars: 12_000,
				});
				expect(stats.omittedMessages).toBeGreaterThan(0);
				const sent = JSON.stringify(body.messages);
				expect(sent).toContain("Do NOT delete the log_KEEP");
				expect(sent).not.toContain("_BAIT");
			}
		}
	});

	it("the cost of that rule: a typed line between two reminders in one block or one string goes with them", () => {
		const O = "<system-reminder>";
		const C = "</system-reminder>";
		const between = `${O}\nnote\n${C}\nNever touch the vault_TYPED.\n${O}\nnote\n${C}`;
		for (const content of [[{ type: "text", text: between }], between]) {
			const body = {
				messages: [
					{ role: "user", content: "Goal" },
					{ role: "user", content: "Do NOT delete the log_KEEP." },
					{ role: "user", content },
					{ role: "assistant", content: "x".repeat(30_000) },
					{ role: "user", content: "Summarize." },
				],
			};
			const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
				maxChars: 12_000,
			});
			expect(stats.omittedMessages).toBeGreaterThan(0);
			const sent = JSON.stringify(body.messages);
			expect(sent).toContain("Do NOT delete the log_KEEP");
			expect(sent).not.toContain("vault_TYPED");
		}
	});

	it("counts none of an injected block that names the reminder tag as the human's words", () => {
		const written =
			"<system-reminder>\nINJECTED_HEAD_BAIT: notes inside <system-reminder> blocks are background context.\nINJECTED_TAIL_BAIT\n</system-reminder>";
		// A layout Claude Code is not known to write, holding a whole block in its own text.
		const offLayout =
			"<system-reminder>INJECTED_HEAD_BAIT\nSee <system-reminder>x</system-reminder> for the shape\nINJECTED_TAIL_BAIT\n</system-reminder>";
		for (const injected of [written, offLayout]) {
			const body = {
				messages: [
					{ role: "user", content: "Goal" },
					{ role: "user", content: injected },
					{
						role: "user",
						content: `Do NOT delete the log_KEEP.\n${injected}`,
					},
					{ role: "assistant", content: "x".repeat(30_000) },
					{ role: "user", content: "Summarize." },
				],
			};
			distillClaudeCodeForkRequest(body, "fork_compact", { maxChars: 12_000 });
			const sent = JSON.stringify(body.messages);
			expect(sent).toContain("Do NOT delete the log_KEEP");
			expect(sent).not.toContain("_BAIT");
		}
	});

	it("fits serialized UTF-8 messages to an input budget without truncating the final instruction", () => {
		const last = { role: "user", content: "Preserve this verbatim." };
		const body = {
			messages: [
				{ role: "user", content: "First" },
				{ role: "assistant", content: "界".repeat(3500) },
				{ role: "user", content: "Latest" },
				{ role: "assistant", content: "Status" },
				last,
			],
		};
		const stats = distillClaudeCodeForkRequest(body, "fork_compact", {
			maxMessageBytes: 6000,
		});
		expect(
			Buffer.byteLength(JSON.stringify(body.messages)),
		).toBeLessThanOrEqual(6000);
		expect(stats.omittedMessages).toBeGreaterThan(0);
		expect(body.messages.at(-1)).toEqual(last);
		expect(JSON.stringify(body.messages)).toContain("Latest");
	});

	it("uses recency-aware tiered tool limits and preserves structured file:line ranges on fork_compact", () => {
		const messages: Array<{ role: string; content: unknown }> = [];
		// Older turn (well before the 16-message recent working set)
		messages.push(
			{ role: "user", content: "Inspect legacy module" },
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "tu_old",
						name: "Read",
						input: { file_path: "src/old.ts", offset: 10, limit: 50 },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tu_old",
						content: `OLD_HEAD ${"x".repeat(1_200)} OLD_TAIL`,
					},
				],
			},
		);
		// Push enough filler turns so tu_old falls outside the 16-message recent window
		for (let i = 0; i < 10; i++) {
			messages.push(
				{ role: "assistant", content: `Step ${i}` },
				{ role: "user", content: `Ack ${i}` },
			);
		}
		// Recent turn inside active working set
		const recentBody = `RECENT_HEAD ${"y".repeat(1_600)} RECENT_TAIL`;
		messages.push(
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "tu_recent",
						name: "Grep",
						input: { path: "packages/proxy/src", pattern: "compactModel" },
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tu_recent",
						content: recentBody,
					},
				],
			},
			{
				role: "user",
				content:
					"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation.",
			},
		);

		const body: Record<string, unknown> = {
			system: BILLING_SYSTEM,
			tools: TOOLS,
			messages,
		};
		distillClaudeCodeForkRequest(body, "fork_compact");
		const serialized = JSON.stringify(body.messages);
		// Older tool output truncated past 800 chars, while structured Read range is kept
		expect(serialized).toContain("Read(src/old.ts:10-59)");
		expect(serialized).toContain("OLD_HEAD");
		expect(serialized).not.toContain("OLD_TAIL");
		// Recent tool output (1,624 chars < 2,400 recent limit) kept intact with Grep path + pattern
		expect(serialized).toContain(
			'Grep(packages/proxy/src pattern=\\"compactModel\\")',
		);
		expect(serialized).toContain("RECENT_HEAD");
		expect(serialized).toContain("RECENT_TAIL");
	});
});
