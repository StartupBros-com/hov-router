import { describe, expect, test } from "bun:test";
import { finishedToolText, runningToolText, toolFileName } from "../tool-lines";

// Frame shapes recorded from agy 1.5.26 over ACP on 2026-12-08 (acp-trace.ndjson), paths shortened.
const readCall = {
	sessionUpdate: "tool_call",
	toolCallId: "c1",
	name: "read_file",
	status: "in_progress",
	kind: "read",
	title: "File calc.py",
	rawInput: { Path: "/ws/calc.py" },
};
const readDone = {
	sessionUpdate: "tool_call_update",
	toolCallId: "c1",
	name: "read_file",
	status: "completed",
	kind: "read",
	title: "File calc.py",
	rawOutput: "Showing lines 1-2 of 2\n1: def add(a, b):\n2:     return a + b",
};
const execDone = (output: string, exit_code: number) => ({
	sessionUpdate: "tool_call_update",
	toolCallId: "c3",
	name: "run_command",
	status: exit_code === 0 ? "completed" : "failed",
	kind: "execute",
	title: "python3 test_calc.py",
	rawInput: { CommandLine: "python3 test_calc.py", toolSummary: "Run tests" },
	rawOutput: { output, exit_code },
});

describe("finishedToolText", () => {
	test("a finished read is one status line with the file name", () => {
		expect(finishedToolText(readCall, readDone)).toBe("› Read calc.py\n");
	});

	test("an edit shows a trimmed diff of what changed", () => {
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c2",
			name: "edit_file",
			status: "completed",
			kind: "edit",
			title: "File calc.py",
			content: [
				{
					type: "diff",
					path: "/ws/calc.py",
					oldText: "def add(a, b):\n    return a + b\n",
					newText:
						"def add(a, b):\n    return a + b\n\n\ndef subtract(a, b):\n    return a - b\n",
				},
			],
		});
		expect(text).toBe(
			[
				"› Edited calc.py",
				"```diff",
				"      return a + b",
				"+ ",
				"+ ",
				"+ def subtract(a, b):",
				"+     return a - b",
				"```",
				"",
			].join("\n"),
		);
	});

	test("a new file shows its lines as additions, capped at 15", () => {
		const newText = `${Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c4",
			name: "write_file",
			status: "completed",
			kind: "edit",
			title: "File notes.txt",
			rawOutput: {},
			content: [{ type: "diff", path: "/ws/notes.txt", newText }],
		});
		const lines = text.split("\n");
		expect(lines[0]).toBe("› Edited notes.txt");
		expect(lines[1]).toBe("```diff");
		expect(lines[2]).toBe("+ line 1");
		expect(lines[16]).toBe("+ line 15");
		expect(lines[17]).toBe("… 5 more lines");
		expect(lines[18]).toBe("```");
	});

	test("a command shows the last lines of its output", () => {
		const output =
			"Command exited with code 0.\n\nCommand output:\nstep 1\r\nstep 2\r\n\r\nstep 3\r\nstep 4\r\nstep 5\r\nAll tests passed\r\n";
		expect(finishedToolText(undefined, execDone(output, 0))).toBe(
			[
				"› Ran `python3 test_calc.py`",
				"```",
				"step 2",
				"step 3",
				"step 4",
				"step 5",
				"All tests passed",
				"```",
				"",
			].join("\n"),
		);
	});

	test("a long output line is cut, so one JSON line cannot fill the screen", () => {
		// live 2026-12-09: supabase-api printed one JSON line of ~24 KB, agy cut out its middle, and the five-line tail
		// still put ~10k characters on screen
		const long = `{"ok": true, "rows": [${'{"key": "value"}, '.repeat(270)}]}`;
		const marker =
			"<truncated 13972 of 23866 bytes from the middle of the output>";
		const output = `Command exited with code 0.\n\nCommand output:\n${long}\n${marker}\n${long}\n`;
		const text = finishedToolText(undefined, execDone(output, 0));
		const cut = `${long.slice(0, 200)}… (${long.length - 200} more characters)`;
		expect(text).toBe(
			["› Ran `python3 test_calc.py`", "```", cut, marker, cut, "```", ""].join(
				"\n",
			),
		);
	});

	test("a long line in an edit is cut too", () => {
		const minified = `var a=${"1+".repeat(300)}1;`;
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c8",
			name: "write_file",
			status: "completed",
			kind: "edit",
			title: "File app.min.js",
			rawOutput: {},
			content: [{ type: "diff", path: "/ws/app.min.js", newText: minified }],
		});
		const line = `+ ${minified}`;
		expect(text).toBe(
			[
				"› Edited app.min.js",
				"```diff",
				`${line.slice(0, 200)}… (${line.length - 200} more characters)`,
				"```",
				"",
			].join("\n"),
		);
	});

	test("a command with no output is one line", () => {
		const output = "Command exited with code 0.\n\nNo output from the command.";
		expect(finishedToolText(undefined, execDone(output, 0))).toBe(
			"› Ran `python3 test_calc.py`\n",
		);
	});

	test("a command that exits non-zero says so and keeps its output", () => {
		const output =
			"Command exited with code 1.\n\nCommand output:\nAssertionError\r\n";
		expect(finishedToolText(undefined, execDone(output, 1))).toBe(
			[
				"› Ran `python3 test_calc.py` (exit 1)",
				"```",
				"AssertionError",
				"```",
				"",
			].join("\n"),
		);
	});

	test("a command that was stopped says it was stopped", () => {
		const output =
			"Command was terminated by signal or canceled.\n\nNo output from the command.";
		expect(finishedToolText(undefined, execDone(output, -1))).toBe(
			"› Stopped `python3 test_calc.py`\n",
		);
	});

	test("a refused tool names the refusal's first line", () => {
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c5",
			name: "run_command",
			status: "failed",
			kind: "execute",
			title: "git status --short",
			rawOutput:
				'permission check failed for command "git status --short": user denied permission to run command:\ngit status --short\nDo not attempt to circumvent this denial.',
		});
		expect(text).toBe(
			'› Failed `git status --short`: permission check failed for command "git status --short": user denied permission to run command: …\n',
		);
	});

	test("a sparse failed update falls back to the tool_call it belongs to", () => {
		const text = finishedToolText(readCall, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c1",
			name: "read_file",
			status: "failed",
			title: "File calc.py",
		});
		expect(text).toBe("› Failed: read calc.py\n");
	});

	test("names and reasons show as written, not as markdown", () => {
		// render lab round 4: a bare __init__.py rendered as a bold "init.py", and [x](y) as a link
		expect(
			finishedToolText(undefined, {
				...readDone,
				title: "File pkg/__init__.py",
			}),
		).toBe("› Read pkg/\\_\\_init\\_\\_.py\n");
		expect(toolFileName(undefined, { ...readDone, title: "File *.log" })).toBe(
			"\\*.log",
		);
		expect(
			finishedToolText(undefined, {
				sessionUpdate: "tool_call_update",
				toolCallId: "c7",
				status: "failed",
				kind: "edit",
				title: "File a_b.txt",
				rawOutput: "denied <outside> [x](y) **now**",
			}),
		).toBe(
			"› Failed: edit a\\_b.txt: denied \\<outside\\> \\[x\\](y) \\*\\*now\\*\\*\n",
		);
		// a command is inline code, which markdown leaves alone
		expect(
			finishedToolText(undefined, execDone("Command output:\nok\n", 0)),
		).toStartWith("› Ran `python3 test_calc.py`\n");
	});

	test("other tools show their kind and title", () => {
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c6",
			name: "search_web",
			status: "completed",
			kind: "fetch",
			title: "Search agy release notes",
		});
		expect(text).toBe("› fetch: Search agy release notes\n");
	});

	test("a long or multi-line command is cut to its first line", () => {
		const title = `cat <<'EOF' > notes.md\n${"word ".repeat(60)}\nEOF`;
		const text = finishedToolText(undefined, {
			...execDone("Command exited with code 0.\n\nNo output.", 0),
			title,
		});
		expect(text.split("\n").length).toBe(2);
		expect(text.startsWith("› Ran `cat <<'EOF' > notes.md …`")).toBe(true);
	});

	test("a backtick in a command or a fence in its output cannot break the block", () => {
		const output =
			"Command exited with code 0.\n\nCommand output:\n```js\n\u001b[32mok\u001b[0m\n```\r\n";
		const text = finishedToolText(undefined, {
			...execDone(output, 0),
			title: "echo `date`",
		});
		expect(text).toBe(
			[
				"› Ran `` echo `date` ``",
				"````",
				"```js",
				"ok",
				"```",
				"````",
				"",
			].join("\n"),
		);
	});

	test("an edit whose title is not a file title is named by its path", () => {
		const call = {
			toolCallId: "c9",
			kind: "edit",
			title: "Run client_create_file?",
			locations: [{ path: "/ws/sub/a.txt" }],
		};
		expect(
			finishedToolText(call, {
				sessionUpdate: "tool_call_update",
				toolCallId: "c9",
				status: "completed",
			}),
		).toBe("› Edited a.txt\n");
	});

	test("a command still running gets its own line", () => {
		expect(
			runningToolText({
				kind: "execute",
				title: "bun run build",
				toolCallId: "c8",
			}),
		).toBe("› Running `bun run build` …\n");
	});

	test("long reasons are cut so one status line stays one line", () => {
		const text = finishedToolText(undefined, {
			sessionUpdate: "tool_call_update",
			toolCallId: "c7",
			name: "run_command",
			status: "failed",
			kind: "execute",
			title: "make",
			rawOutput: "x".repeat(400),
		});
		expect(text.length).toBeLessThan(200);
		expect(text.endsWith("…\n")).toBe(true);
	});
});
