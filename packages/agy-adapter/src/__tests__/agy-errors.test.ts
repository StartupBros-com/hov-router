import { describe, expect, test } from "bun:test";
import {
	agyNotice,
	classifyNotice,
	classifyRpcError,
	finalNotice,
	parseReset,
} from "../agy-errors";

// Texts agy has printed, from its binary's format strings and issue reports (agy #1684, #2116, #2058, #1570), plus
// the suspension notice as Magpie and Avibe match it.
const TOS =
	"⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.";

describe("finalNotice", () => {
	test("is the last ⚠ line when nothing but blank and link lines follow it", () => {
		expect(
			finalNotice(
				`some answer\n\n${TOS}\n\nSubmit Appeal: https://antigravity.google.com/appeal\n`,
			),
		).toBe(TOS);
		expect(finalNotice("\n⚠ RESOURCE_EXHAUSTED (code 429): x\n")).toBe(
			"⚠ RESOURCE_EXHAUSTED (code 429): x",
		);
	});

	test("accepts the emoji-presentation form and agy's terminated-turn line", () => {
		expect(finalNotice("\n⚠️ Individual quota reached.\n")).toBe(
			"⚠️ Individual quota reached.",
		);
		expect(
			finalNotice("{Error Unknown: Agent execution terminated due to error.}"),
		).toBe("{Error Unknown: Agent execution terminated due to error.}");
	});

	test("is null when ordinary text follows the ⚠ line, or there is none", () => {
		expect(finalNotice(`quoted:\n${TOS}\nand then the model went on.`)).toBe(
			null,
		);
		expect(
			finalNotice("\n⚠ API error (attempt 1): transient\nRecovered."),
		).toBe(null);
		expect(finalNotice("plain answer")).toBe(null);
		expect(finalNotice("")).toBe(null);
	});
});

describe("agyNotice", () => {
	test("is agy's notice when the final chunk holds only that line, link lines allowed", () => {
		expect(agyNotice("\n⚠ API error (attempt 3): boom\n")).toBe(
			"⚠ API error (attempt 3): boom",
		);
		expect(
			agyNotice(
				`\n${TOS}\n\nSubmit Appeal: https://antigravity.google.com/appeal\n`,
			),
		).toBe(TOS);
	});

	test("is null when the ⚠ line shares its chunk with the model's own text", () => {
		expect(
			agyNotice("Done.\n⚠ API error responses are now logged with the id.\n"),
		).toBe(null);
		expect(
			agyNotice("⚠ Note: tests hit RESOURCE_EXHAUSTED once.\nAll green now."),
		).toBe(null);
		expect(agyNotice("plain text")).toBe(null);
		expect(agyNotice("")).toBe(null);
	});
});

describe("parseReset", () => {
	test("reads agy's Go durations, hours into the hundreds", () => {
		expect(parseReset("Resets in 130h31m17s.")).toBe(
			(130 * 3600 + 31 * 60 + 17) * 1000,
		);
		expect(parseReset("Resets in 5h38m11s.")).toBe(
			(5 * 3600 + 38 * 60 + 11) * 1000,
		);
		expect(parseReset("Resets in 45s")).toBe(45_000);
		expect(parseReset("Resets in 1.5h")).toBe(5_400_000);
		expect(parseReset("Resets in 5H")).toBe(18_000_000);
	});

	test("a zero reset is no reset", () => {
		expect(parseReset("Resets in 0s")).toBe(null);
	});

	test("reads the managed server's worded form", () => {
		expect(parseReset("Your limit will reset in 4 hours, 33 minutes")).toBe(
			(4 * 3600 + 33 * 60) * 1000,
		);
		expect(parseReset("Resets in 4 hours, 33 minutes")).toBe(
			(4 * 3600 + 33 * 60) * 1000,
		);
	});

	test("is null without a reset", () => {
		expect(
			parseReset(
				"RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
			),
		).toBe(null);
	});
});

describe("classifyNotice", () => {
	test("the suspension notice", () => {
		expect(classifyNotice(TOS)?.kind).toBe("suspended");
	});

	test("quota with and without a reset", () => {
		const q = classifyNotice(
			"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 130h31m17s.",
		);
		expect(q?.kind).toBe("quota");
		expect(q?.resetMs).toBe((130 * 3600 + 31 * 60 + 17) * 1000);
		expect(
			classifyNotice(
				"⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 5h38m11s.",
			)?.kind,
		).toBe("quota");
		const credits = classifyNotice(
			"⚠ Your AI credits balance is too low to continue.",
		);
		expect(credits?.kind).toBe("quota");
		expect(credits?.resetMs).toBe(null);
	});

	test("a bare RESOURCE_EXHAUSTED is a rate limit, not a quota: it can come from content on a healthy account", () => {
		expect(
			classifyNotice(
				"⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).",
			)?.kind,
		).toBe("rate-limited");
	});

	test("capacity, sign-in and provider failures", () => {
		expect(
			classifyNotice(
				"⚠ UNAVAILABLE (code 503): No capacity available for model gemini-4-neon on the server",
			)?.kind,
		).toBe("capacity");
		expect(
			classifyNotice(
				"⚠ agent executor error: generating and executing: Error 401 UNAUTHENTICATED",
			)?.kind,
		).toBe("auth");
		for (const line of [
			"⚠ INTERNAL (code 500): something broke",
			"⚠ agent executor error: boom",
			"⚠ API error (attempt 3): boom",
			"⚠ The stream was interrupted. Please try again.",
			"⚠ failed to construct executor: boom",
			"⚠ There was a network issue. Please try again.",
			"⚠ Model produced invalid output.",
			"{Error Unknown: Agent execution terminated due to error.}",
		])
			expect(classifyNotice(line)?.kind).toBe("provider");
	});

	test("an unrecognised ⚠ line is not a failure", () => {
		expect(classifyNotice("⚠ Heads up: the repo has uncommitted changes")).toBe(
			null,
		);
	});
});

describe("classifyRpcError", () => {
	const rpc = (code: number, message: string, data?: unknown) =>
		Object.assign(new Error(message), { code, data });

	test("the suspension in a JSON-RPC error's message or data", () => {
		expect(
			classifyRpcError(
				rpc(
					-32603,
					"Your account is blocked due to a Terms of Service violation.",
				),
			)?.kind,
		).toBe("suspended");
		expect(
			classifyRpcError(rpc(-32603, "forbidden", { reason: "TOS_VIOLATION" }))
				?.kind,
		).toBe("suspended");
	});

	test("sign-in, lost session, rejected config value, quota", () => {
		expect(classifyRpcError(rpc(-32000, "Authentication required"))?.kind).toBe(
			"auth",
		);
		expect(classifyRpcError(rpc(-32002, "Session not found"))?.kind).toBe(
			"session-gone",
		);
		expect(
			classifyRpcError(rpc(-32602, "Unknown config option: auto"))?.kind,
		).toBe("rejected");
		expect(
			classifyRpcError(
				rpc(-32603, "Individual quota reached. Resets in 2h0m0s."),
			)?.kind,
		).toBe("quota");
	});

	test("the words decide before the code: a quota or capacity error under any code keeps its class", () => {
		const q = classifyRpcError(
			rpc(-32000, "Individual quota reached. Resets in 2h0m0s."),
		);
		expect(q?.kind).toBe("quota");
		expect(q?.resetMs).toBe(7_200_000);
		expect(
			classifyRpcError(
				rpc(-32602, "No capacity available for model gemini-4-neon"),
			)?.kind,
		).toBe("capacity");
	});

	test("TOS_VIOLATION counts only as a reason, not anywhere in echoed data", () => {
		expect(
			classifyRpcError(
				rpc(-32602, "invalid params", { prompt: "fix TOS_VIOLATION handling" }),
			)?.kind,
		).toBe("rejected");
		expect(
			classifyRpcError(
				rpc(-32603, "forbidden", {
					error: { details: [{ reason: "TOS_VIOLATION" }] },
				}),
			)?.kind,
		).toBe("suspended");
	});

	test("words in error data never classify: the data may echo the request", () => {
		expect(
			classifyRpcError(rpc(-32602, "invalid params", { prompt: TOS }))?.kind,
		).toBe("rejected");
		expect(
			classifyRpcError(
				rpc(-32602, "invalid params", {
					prompt: "Individual quota reached. Resets in 2h0m0s.",
				}),
			)?.kind,
		).toBe("rejected");
	});

	test("anything else is unclassified", () => {
		expect(classifyRpcError(rpc(-32603, "trajectory not found"))).toBe(null);
		expect(classifyRpcError(new Error("connection closed"))).toBe(null);
	});
});
