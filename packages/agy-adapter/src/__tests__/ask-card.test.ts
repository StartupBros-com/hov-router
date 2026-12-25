import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { describeAsk } from "../permissions";

// The permission card is the text the user approves from, and Claude Code renders it as markdown: a bare
// __pycache__ shows as a bold "pycache" and *.log as italics (render lab round 4, 2026-12-09).
const ask = (
	toolCall: Record<string, unknown>,
	options = [
		{ optionId: "o1", name: "Allow", kind: "allow_once" },
		{ optionId: "o2", name: "Reject", kind: "reject_once" },
	],
) =>
	({
		sessionId: "s1",
		toolCall: { toolCallId: "t1", ...toolCall },
		options,
	}) as unknown as acp.RequestPermissionRequest;

const card = (req: acp.RequestPermissionRequest) =>
	describeAsk("a1", req, undefined, 600_000);

describe("permission card", () => {
	test("a command is shown as code, whole", () => {
		const text = card(
			ask({
				kind: "execute",
				title: "rm *.log __pycache__/*.pyc",
				rawInput: { CommandLine: "rm *.log __pycache__/*.pyc" },
			}),
		);
		expect(text).toContain("\n  command: `rm *.log __pycache__/*.pyc`\n");
		expect(text).toContain(
			"\nexecute: rm \\*.log \\_\\_pycache\\_\\_/\\*.pyc\n",
		);
	});

	test("a command with backticks keeps them inside the code", () => {
		const text = card(
			ask({
				kind: "execute",
				title: "echo",
				rawInput: { CommandLine: "echo `date`" },
			}),
		);
		expect(text).toContain("\n  command: `` echo `date` ``\n");
	});

	test("a command over several lines is a fenced block, so its line breaks show", () => {
		const text = card(
			ask({
				kind: "execute",
				title: "script",
				rawInput: { CommandLine: "cd /ws\nrm -r __pycache__\n```" },
			}),
		);
		expect(text).toContain(
			"\n  command:\n````\ncd /ws\nrm -r __pycache__\n```\n````\nOptions:",
		);
	});

	test("paths, the url and option names are shown as written", () => {
		const text = card(
			ask(
				{
					kind: "edit",
					title: "File pkg/__init__.py",
					locations: [{ path: "/ws/pkg/__init__.py" }],
					rawInput: { Url: "https://example.test/a_b_c?x=*y*" },
				},
				[{ optionId: "o1", name: "Allow_this", kind: "allow_once" }],
			),
		);
		expect(text).toContain("\nedit: File pkg/\\_\\_init\\_\\_.py\n");
		expect(text).toContain("\n  path: /ws/pkg/\\_\\_init\\_\\_.py\n");
		expect(text).toContain("\n  url: `https://example.test/a_b_c?x=*y*`\n");
		expect(text).toContain("\n  1. Allow\\_this (allow\\_once)\n");
	});
});
