import { describe, expect, it } from "bun:test";
import {
	classifyAdapterSideRequest,
	classifyClaudeCodeRequest,
	claudeCodeSystemText,
	extractClaudeCodeBillingFields,
	extractClaudeCodeEntrypoint,
	isClaudeCodeCompactionRequest,
	isClaudeCodeMainThreadRequest,
	isClaudeCodeRecapRequest,
	isClaudeCodeSubagentRequest,
	isClaudeCodeTitleRequest,
	stripSystemReminders,
} from "../claude-code-wire";

const TOOL = {
	name: "Bash",
	description: "Run command",
	input_schema: { type: "object", properties: {} },
};

const RECAP_TEXT =
	"The user stepped away and is coming back. Recap in under 40 words, 1-2 plain sentences, no markdown.";
const COMPACT_CRITICAL_TEXT =
	"CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\nYour task is to create a detailed summary of the conversation so far.";
const COMPACT_SUMMARY_TEXT =
	"Your task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests.";

describe("stripSystemReminders", () => {
	// Claude Code writes a block with each tag alone on its own line.
	const block = (inner: string) =>
		`<system-reminder>\n${inner}\n</system-reminder>`;

	it("removes a whole block whose own text names the opening tag", () => {
		const one = block(
			"Memory: notes inside <system-reminder> blocks are background context.",
		);
		expect(stripSystemReminders(one)).toBe("");
		expect(stripSystemReminders(`please fix the bug\n${one}`)).toBe(
			"please fix the bug\n",
		);
		const two = block(
			"A <system-reminder> opens a block.\nSo <system-reminder> is its tag.",
		);
		expect(stripSystemReminders(`${two}\nfix it`)).toBe("\nfix it");
	});

	it("removes a whole block whose own text names the closing tag mid-line or holds a one-line block", () => {
		const closing = block(
			"A block ends with </system-reminder> on a line of its own.\nMORE_CONTEXT",
		);
		expect(stripSystemReminders(`${closing}\nfix it`)).toBe("\nfix it");
		const example = block(
			"Example: <system-reminder>x</system-reminder> is a block.\nMORE_CONTEXT",
		);
		expect(stripSystemReminders(`${example}\nfix it`)).toBe("\nfix it");
	});

	it("removes a whole one-line block whose own text names the opening tag", () => {
		const oneLine =
			"<system-reminder>note mentions <system-reminder> tag</system-reminder>";
		expect(stripSystemReminders(`${oneLine}\nfix`)).toBe("\nfix");
		expect(stripSystemReminders(`fix\r\n${oneLine}\r\nit`)).toBe(
			"fix\r\n\r\nit",
		);
		// Two one-line blocks with typed words between them: the words stay.
		expect(
			stripSystemReminders(
				"<system-reminder>a</system-reminder> keep <system-reminder>b</system-reminder>",
			),
		).toBe(" keep ");
		// A typed line that only starts with the tag is not a block.
		const typed = "<system-reminder> is the tag my hook prints";
		expect(stripSystemReminders(`${typed}\n${oneLine}`)).toBe(`${typed}\n`);
	});

	it("removes a block inside a block, and two blocks in a row", () => {
		const nested = block(`outer\n${block("inner")}\nouter again`);
		expect(stripSystemReminders(`${nested}\ntyped`)).toBe("\ntyped");
		expect(stripSystemReminders(`${block("a")}\n${block("b")}\ntyped`)).toBe(
			"\n\ntyped",
		);
		expect(stripSystemReminders(block("a").replaceAll("\n", "\r\n"))).toBe("");
	});

	it("keeps typed lines that hold only a tag when no block pairs with them", () => {
		const typed =
			"I see this line in my prompt:\n<system-reminder>\nwhat is it?";
		expect(stripSystemReminders(typed)).toBe(typed);
		expect(stripSystemReminders(`${typed}\n${block("ctx")}`)).toBe(
			`${typed}\n`,
		);
		const closer = "and this one:\n</system-reminder>\nwhy?";
		expect(stripSystemReminders(closer)).toBe(closer);
	});

	it("known limit: a block whose own text has the opening tag alone on a line keeps its first part", () => {
		// The closing line pairs with the nearest opening line. The outer opening tag then has nothing to pair with
		// and stays, with the text under it. Pairing the closing line with the first opening line instead would take
		// the typed words in the test above, which is the loss #1294 reported.
		const text =
			"<system-reminder>\nhead\n<system-reminder>\ntail\n</system-reminder>\ntyped";
		expect(stripSystemReminders(text)).toBe("<system-reminder>\nhead\n\ntyped");
	});

	it("removes a block even when that brings the halves of a tag together", () => {
		const halves =
			"<system-rem<system-reminder>x</system-reminder>inder>y</system-reminder>z";
		expect(stripSystemReminders(halves)).toBe("z");
	});

	it("takes time that grows with the text, not with its tags times the text", () => {
		const closers = "line of text\n</system-reminder>".repeat(16000);
		const openers = `${"a <system-reminder> b\n".repeat(16000)}</system-reminder>`;
		const inline = "<system-reminder>x</system-reminder>".repeat(16000);
		const began = performance.now();
		expect(stripSystemReminders(closers)).toBe(closers);
		expect(stripSystemReminders(openers).length).toBeLessThan(openers.length);
		expect(stripSystemReminders(inline)).toBe("");
		expect(performance.now() - began).toBeLessThan(400);
	});

	it("removes complete blocks, nested ones included, and keeps a typed mention of the tag", () => {
		expect(stripSystemReminders("a<system-reminder>x</system-reminder>b")).toBe(
			"ab",
		);
		expect(
			stripSystemReminders(
				"<system-reminder>a <system-reminder>b</system-reminder> c</system-reminder>",
			),
		).toBe("");
		// An unclosed tag (typed mention) is kept with its text, and a real block after it is still removed.
		expect(
			stripSystemReminders(
				"mention <system-reminder> tag. real:<system-reminder>ctx</system-reminder> keep",
			),
		).toBe("mention <system-reminder> tag. real: keep");
		expect(stripSystemReminders("only a mention <system-reminder> here")).toBe(
			"only a mention <system-reminder> here",
		);
	});
});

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

	it("detects anchored recap and compaction forks while rejecting mid-sentence quotes (planted negatives)", () => {
		// Positive recaps: plain string, after wrapper/reminder, merged after prior turn
		expect(
			isClaudeCodeRecapRequest({
				messages: [{ role: "user", content: RECAP_TEXT }],
			}),
		).toBe(true);
		expect(
			isClaudeCodeRecapRequest({
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "<system-reminder>hook note</system-reminder>",
							},
							{ type: "text", text: "continue" },
							{
								type: "text",
								text: `<system-reminder>note</system-reminder>\n${RECAP_TEXT}`,
							},
						],
					},
				],
			}),
		).toBe(true);

		// Planted negative: mid-sentence quote of recap prefix
		expect(
			isClaudeCodeRecapRequest({
				messages: [
					{
						role: "user",
						content: `Why did Claude send "${RECAP_TEXT}" during our session?`,
					},
				],
			}),
		).toBe(false);

		// Positive compactions: CRITICAL prefix, anchored summary prefix, with PreCompact instructions appended
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: COMPACT_CRITICAL_TEXT },
							{
								type: "text",
								text: "Preserve these in the summary, verbatim: PR #1216",
							},
						],
					},
				],
			}),
		).toBe(true);
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "<local-command-caveat>caveat</local-command-caveat>",
							},
							{ type: "text", text: COMPACT_SUMMARY_TEXT },
						],
					},
				],
			}),
		).toBe(true);

		// Planted negative: mid-sentence quote of compaction phrasing MUST return false
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content:
							'Check why the prompt "Your task is to create a detailed summary of the conversation" failed in logs.',
					},
				],
			}),
		).toBe(false);
		expect(
			isClaudeCodeCompactionRequest({
				messages: [
					{
						role: "user",
						content:
							'In tests we check "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." as a prefix.',
					},
				],
			}),
		).toBe(false);
	});

	it("classifies the 2-layer taxonomy (detailed kind + side-request partition) with exact parity", () => {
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
				body: { tools: [TOOL], messages: [{ role: "user", content: "hi" }] },
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "main turn quoting recap mid-sentence (planted negative)",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: `Explain: ${RECAP_TEXT}` }],
				},
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "main turn quoting compaction mid-sentence (planted negative)",
				body: {
					tools: [TOOL],
					messages: [
						{
							role: "user",
							content: `Audit why "${COMPACT_SUMMARY_TEXT}" fired early.`,
						},
					],
				},
				expectedKind: "main_turn" as const,
				expectedSide: "served" as const,
				adapterAdmits: true,
			},
			{
				label: "title",
				body: { output_config: titleFormat, messages: [] },
				expectedKind: "title" as const,
				expectedSide: "helper" as const,
				adapterAdmits: true,
			},
			{
				label: "main-thread fork recap",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: RECAP_TEXT }],
				},
				expectedKind: "fork_recap" as const,
				expectedSide: "helper" as const,
				adapterAdmits: true,
			},
			{
				label: "main-thread fork compact",
				body: {
					tools: [TOOL],
					messages: [{ role: "user", content: COMPACT_CRITICAL_TEXT }],
				},
				expectedKind: "fork_compact" as const,
				expectedSide: "compact" as const,
				adapterAdmits: true,
			},
			...[
				{
					label: "missing tools",
					fields: {},
					kind: "fork_compact",
					side: "compact",
				},
				{
					label: "empty tools and effort only",
					fields: { tools: [], output_config: { effort: "high" } },
					kind: "fork_compact",
					side: "compact",
				},
				{
					label: "structured output",
					fields: { output_config: otherFormat },
					kind: "helper",
					side: "helper",
				},
				{
					label: "subagent",
					fields: { tools: [] },
					headers: { "x-claude-code-agent-id": "sub-compact" },
					kind: "agent",
					side: "agent",
				},
				{
					label: "quoted prompt",
					fields: {},
					text: `> ${COMPACT_SUMMARY_TEXT}`,
					kind: "helper",
					side: "helper",
				},
				{
					label: "away recap without tools",
					fields: {},
					text: RECAP_TEXT,
					kind: "helper",
					side: "helper",
				},
			].map(({ label, fields, headers, text, kind, side }) => ({
				label,
				body: {
					...fields,
					messages: [{ role: "user", content: text ?? COMPACT_SUMMARY_TEXT }],
				},
				headers,
				expectedKind: kind,
				expectedSide: side,
				adapterAdmits: false,
			})),
			{
				label: "tool-less helper without format",
				body: { tools: [], messages: [] },
				expectedKind: "helper" as const,
				expectedSide: "helper" as const,
				adapterAdmits: false,
			},
			{
				label: "tool-less structured status check",
				body: { output_config: otherFormat, messages: [] },
				expectedKind: "helper" as const,
				expectedSide: "helper" as const,
				adapterAdmits: false,
			},
			{
				label: "subagent with tools",
				body: { tools: [TOOL], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-1" },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
			{
				label: "subagent without tools",
				body: { tools: [], messages: [] },
				headers: { "x-claude-code-agent-id": "sub-2" },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
			{
				label: "headless structured-output agent with tools",
				body: { tools: [TOOL], output_config: otherFormat, messages: [] },
				expectedKind: "agent" as const,
				expectedSide: "agent" as const,
				adapterAdmits: false,
			},
		];

		for (const c of cases) {
			const h = new Headers(c.headers);
			expect(classifyClaudeCodeRequest(c.body, h)).toBe(c.expectedKind);
			expect(classifyAdapterSideRequest(c.body, h)).toBe(c.expectedSide);
			const localAdmit =
				isClaudeCodeTitleRequest(c.body) ||
				isClaudeCodeMainThreadRequest(c.body, h);
			expect(localAdmit).toBe(c.adapterAdmits);
		}
	});
});
