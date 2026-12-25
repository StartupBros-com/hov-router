import { afterEach, describe, expect, it } from "bun:test";
import { encodeToolUseId } from "@hov-router/openai-formats";
import { CODEX_NATIVE_RESPONSES_HEADER, CodexProvider } from "./provider";

const RETENTION_ENV = "HOV_ROUTER_CODEX_REASONING_RETENTION";
const originalRetention = process.env[RETENTION_ENV];

const additionalTools = {
	type: "additional_tools",
	id: "at_1",
	role: "developer",
	tools: [{ type: "custom", name: "exec" }],
};
const history = [
	additionalTools,
	{
		type: "message",
		id: "msg_base",
		role: "developer",
		content: [{ type: "input_text", text: "You are Codex." }],
	},
	{
		type: "message",
		role: "user",
		content: [{ type: "input_text", text: "List the files" }],
	},
	{
		type: "reasoning",
		id: "rs_1",
		summary: [],
		encrypted_content: "cipher",
	},
	{
		type: "message",
		role: "assistant",
		phase: "commentary",
		content: [{ type: "output_text", text: "Looking." }],
	},
	{ type: "custom_tool_call", call_id: "call_1", name: "exec", input: "ls" },
	{ type: "custom_tool_call_output", call_id: "call_1", output: "a.txt" },
	{
		type: "message",
		role: "developer",
		content: [{ type: "input_text", text: "Permissions changed." }],
	},
	{ type: "configuration_update", reasoning: { effort: "high" } },
];

/** The translation the adapter sends beside the native history. */
const translated = {
	model: "claude-sonnet-5-6",
	max_tokens: 4096,
	stream: true,
	system: "You are Codex.",
	messages: [{ role: "user", content: "List the files" }],
	metadata: {
		user_id: JSON.stringify({
			session_id: "11111111-1111-4111-8111-111111111111",
		}),
	},
};

async function send(
	carrier: Record<string, unknown>,
	options: { trusted?: boolean; finalModel?: string } = {},
): Promise<Record<string, unknown>> {
	const transformed = await new CodexProvider().transformRequestBody(
		new Request("https://chatgpt.com/backend-api/codex/responses", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-hov-router-final-model": options.finalModel ?? "gpt-6-astra",
				...(options.trusted === false
					? {}
					: { [CODEX_NATIVE_RESPONSES_HEADER]: "1" }),
			},
			body: JSON.stringify({
				...translated,
				__hov_router_codex_passthrough: { model: "gpt-6-astra", ...carrier },
			}),
		}),
	);
	return (await transformed.json()) as Record<string, unknown>;
}

describe("Codex CLI history on a Codex account", () => {
	afterEach(() => {
		if (originalRetention === undefined) delete process.env[RETENTION_ENV];
		else process.env[RETENTION_ENV] = originalRetention;
	});

	it("reaches the backend item for item", async () => {
		const body = await send({
			input: history,
			additional_tools: [additionalTools],
		});

		expect(body.input).toEqual(history);
		expect(body).not.toHaveProperty("instructions");
	});

	it("keeps the cache key the translated history gives", async () => {
		const before = await send({ additional_tools: [additionalTools] });
		const after = await send({
			input: history,
			additional_tools: [additionalTools],
		});

		expect(before.prompt_cache_key).toBeString();
		expect(after.prompt_cache_key).toBe(before.prompt_cache_key as string);
	});

	it("sends the client's own instructions, not a copy of its messages", async () => {
		const body = await send({ input: history, instructions: "Be brief." });

		expect(body.instructions).toBe("Be brief.");
	});

	it("drops item ids the router made up on a translated route", async () => {
		const [minted, native] = [
			"resp_0123456789abcdef01234567_msg_0",
			"msg_native",
		].map((id) => ({
			type: "message",
			id,
			role: "assistant",
			content: [{ type: "output_text", text: "Hi" }],
		}));

		const body = await send({ input: [additionalTools, minted, native] });

		const { id: _dropped, ...withoutId } = minted;
		expect(body.input).toEqual([additionalTools, withoutId, native]);
	});

	it("gives a tool call the provider's own id back", async () => {
		// A Gemini route packs its thought signature into the call id.
		const call_id = encodeToolUseId("call_9", "S".repeat(900));
		const call = { type: "custom_tool_call", name: "exec", input: "ls" };
		const output = { type: "custom_tool_call_output", output: "a.txt" };

		const body = await send({
			input: [
				{ ...call, call_id },
				{ ...output, call_id },
			],
		});

		expect(body.input).toEqual([
			{ ...call, call_id: "call_9" },
			{ ...output, call_id: "call_9" },
		]);
	});

	it("leaves reasoning out when retention is off", async () => {
		process.env[RETENTION_ENV] = "false";

		const body = await send({ input: history });

		expect(body.input).toEqual(
			history.filter((item) => item.type !== "reasoning"),
		);
	});

	it("ignores a carried history the adapter did not send", async () => {
		const body = await send({ input: history }, { trusted: false });

		expect(body.input).toEqual([
			{
				role: "user",
				content: [{ type: "input_text", text: "List the files" }],
			},
		]);
		expect(body.instructions).toBe("You are Codex.");
	});

	it("forwards the client's own controls to the model it named", async () => {
		const body = await send({
			input: history,
			text: { verbosity: "medium" },
			service_tier: "priority",
			reasoning: { effort: "high", summary: "auto", context: "all_turns" },
		});

		expect(body).toMatchObject({
			text: { verbosity: "medium" },
			service_tier: "priority",
			reasoning: { effort: "high", summary: "auto", context: "all_turns" },
		});
	});

	it("sends only effort for a client on the translated history", async () => {
		const body = await send({
			service_tier: "auto",
			reasoning: { effort: "high", summary: "auto" },
		});

		expect(body.reasoning).toEqual({ effort: "high" });
		expect(body).not.toHaveProperty("service_tier");
	});

	it("ignores a reasoning setting that is not an object", async () => {
		const body = await send({ input: history, reasoning: "high" });

		expect(Object.keys(body.reasoning as object)).toEqual(["effort"]);
	});

	it("forwards an effort level only the client knows", async () => {
		const body = await send({
			input: history,
			reasoning: { effort: "persistent" },
		});

		expect(body.reasoning).toEqual({ effort: "persistent" });
	});

	it("keeps model-specific controls away from a different model", async () => {
		const format = { type: "json_schema", name: "out", schema: {} };
		const body = await send(
			{
				input: history,
				text: { verbosity: "medium", format },
				service_tier: "priority",
				reasoning: { effort: "high", context: "all_turns" },
			},
			{ finalModel: "gpt-6-luna" },
		);

		expect(body.model).toBe("gpt-6-luna");
		expect(body.text).toEqual({ format });
		expect(body).not.toHaveProperty("service_tier");
		expect(body.reasoning).toEqual({ effort: "high" });
		expect(body.input).toEqual(
			history.filter((item) => item.type !== "configuration_update"),
		);
	});
});
