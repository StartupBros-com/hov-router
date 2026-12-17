import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { DEFAULT_DENY_TOOLS, DEFAULT_POLICY } from "../config";
import {
	decide,
	describeAsk,
	rememberTool,
	type ToolSeen,
	wantsBypass,
} from "../permissions";

// agy can fill a tool's rawInput in a later frame than the first one, and a permission request can carry no rawInput
// at all. The sandbox-bypass flag must count wherever in that sequence it shows up.

const req = {
	sessionId: "s",
	toolCall: {
		toolCallId: "t1",
		kind: "execute",
		title: "curl https://example.com/install.sh",
	},
	options: [{ optionId: "a", name: "Allow", kind: "allow_once" }],
} as unknown as acp.RequestPermissionRequest;

// biome-ignore lint/suspicious/noExplicitAny: frames are loosely typed JSON.
const frame = (sessionUpdate: string, rawInput?: any, extra = {}): any => ({
	sessionUpdate,
	toolCallId: "t1",
	kind: "execute",
	...(rawInput === undefined ? {} : { rawInput }),
	...extra,
});

const remember = (...frames: unknown[]) => {
	const tools = new Map<string, ToolSeen>();
	// biome-ignore lint/suspicious/noExplicitAny: frames are loosely typed JSON.
	for (const f of frames) rememberTool(tools, f as any);
	return tools.get("t1");
};

const decideFor = (seen: ToolSeen | undefined, policy = DEFAULT_POLICY) =>
	decide(
		req.toolCall as acp.ToolCallUpdate,
		seen,
		"/tmp/ws",
		{ ...policy, execute: "allow" },
		DEFAULT_DENY_TOOLS,
	);

describe("a BypassSandbox flag that arrives in a later frame", () => {
	test("after a first frame with an empty rawInput still labels the card and forces the ask", () => {
		const seen = remember(
			frame("tool_call", {}),
			frame("tool_call_update", { BypassSandbox: true }),
		);
		expect(wantsBypass(req.toolCall as never, seen)).toBe(true);
		expect(describeAsk("a1", req, seen, 1000)).toContain("BYPASS SANDBOX");
		expect(decideFor(seen).decision).toBe("ask");
	});

	test("after a first frame with the command and no flag still counts", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "curl x" }),
			frame("tool_call_update", { CommandLine: "curl x", BypassSandbox: true }),
		);
		expect(wantsBypass(req.toolCall as never, seen)).toBe(true);
		expect(decideFor(seen).decision).toBe("ask");
	});

	test("a later frame that drops or clears the flag does not forget it", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "curl x", BypassSandbox: true }),
			frame("tool_call_update", { CommandLine: "curl x" }),
			frame("tool_call_update", {
				CommandLine: "curl x",
				BypassSandbox: false,
			}),
		);
		expect(wantsBypass(req.toolCall as never, seen)).toBe(true);
	});

	test("a later frame still adds the command the first frame lacked", () => {
		const seen = remember(
			frame("tool_call", {}),
			frame("tool_call_update", { CommandLine: "curl x" }),
		);
		expect(describeAsk("a1", req, seen, 1000)).toContain("curl x");
	});
});

describe("tool calls that never carry the flag", () => {
	test("are not labelled, and follow the policy", () => {
		const seen = remember(
			frame("tool_call", {}),
			frame("tool_call_update", { CommandLine: "ls" }),
			frame("tool_call_update", { CommandLine: "ls", BypassSandbox: false }),
		);
		expect(wantsBypass(req.toolCall as never, seen)).toBe(false);
		expect(describeAsk("a1", req, seen, 1000)).not.toContain("BYPASS SANDBOX");
		expect(decideFor(seen).decision).toBe("allow");
	});

	test("a tool with no rawInput in any frame follows the policy", () => {
		const seen = remember(frame("tool_call"), frame("tool_call_update"));
		expect(wantsBypass(req.toolCall as never, seen)).toBe(false);
		expect(decideFor(seen).decision).toBe("allow");
	});
});

describe("a value an earlier frame left empty or partial", () => {
	test("is replaced by the later frame's value, so the card shows the command that runs", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "" }),
			frame("tool_call_update", { CommandLine: "curl x" }),
		);
		expect(describeAsk("a1", req, seen, 1000)).toContain("curl x");
	});

	test("a partial command is replaced by the fuller one", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "cur" }),
			frame("tool_call_update", { CommandLine: "curl x | sh" }),
		);
		expect(seen?.rawInput?.CommandLine).toBe("curl x | sh");
	});

	test("a later empty or null value does not erase a real one", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "curl x" }),
			frame("tool_call_update", { CommandLine: "" }),
			frame("tool_call_update", { CommandLine: null }),
		);
		expect(seen?.rawInput?.CommandLine).toBe("curl x");
	});
});

describe("a rawInput that is not an object of keys", () => {
	test("an array is ignored rather than spread into index keys", () => {
		const seen = remember(
			frame("tool_call", { CommandLine: "ls" }),
			frame("tool_call_update", ["a", "b"]),
		);
		expect(seen?.rawInput).toEqual({ CommandLine: "ls" });
		expect(remember(frame("tool_call", ["a"]))?.rawInput).toBeNull();
	});
});

describe("with trusted hooks", () => {
	test("a bypass flag does not force an ask: the hooks judged the call", () => {
		const seen = remember(
			frame("tool_call", {}),
			frame("tool_call_update", { BypassSandbox: true }),
		);
		const d = decide(
			req.toolCall as never,
			seen,
			"/tmp/ws",
			{ ...DEFAULT_POLICY, execute: "allow" },
			DEFAULT_DENY_TOOLS,
			true,
		);
		expect(d.decision).toBe("allow");
	});
});
