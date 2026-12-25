import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildConfig, DEFAULT_MAX_IMAGE_BYTES } from "../config";
import {
	adapterLog,
	type Env,
	fakeLog,
	mainBody,
	makeEnv,
	makeProject,
	post,
} from "./fixtures/harness";

const envs: Env[] = [];
const mk = (...a: Parameters<typeof makeEnv>) => {
	const e = makeEnv(...a);
	envs.push(e);
	return e;
};
afterAll(async () => {
	for (const e of envs) await e.cleanup();
});

let n = 0;
const sid = (label: string) => `img-${label}-${++n}-0123456789`;
const setup = (
	label: string,
	overrides: Parameters<typeof makeEnv>[0] = {},
) => {
	const env = mk(overrides);
	const id = sid(label);
	const ws = makeProject(env, label, id);
	return { env, id, ws };
};

const TINY_PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const imgBlock = (data = TINY_PNG_B64, mediaType = "image/png") => ({
	type: "image",
	source: { type: "base64", media_type: mediaType, data },
});

describe("ACP image support", () => {
	test("forwards base64 image blocks alongside text as ACP image content blocks", async () => {
		const { env, id, ws } = setup("img-text");
		const r = await post(
			env,
			id,
			mainBody(ws, [
				{
					role: "user",
					content: [imgBlock(), { type: "text", text: "what color?" }],
				},
			]),
		);
		expect(r.status).toBe(200);
		expect(r.error).toBeNull();
		const sent = fakeLog(env).find((e) => e.ev === "prompt-images");
		expect(sent?.images).toEqual([
			{ mimeType: "image/png", chars: TINY_PNG_B64.length },
		]);
		expect(fakeLog(env).find((e) => e.ev === "prompt")?.text).toBe(
			"what color?",
		);
		expect(
			adapterLog(env).some((e) => e.ev === "request" && e.images === 1),
		).toBe(true);
	});

	test("admits an image-only user message with no text block", async () => {
		const { env, id, ws } = setup("img-only");
		const r = await post(
			env,
			id,
			mainBody(ws, [{ role: "user", content: [imgBlock()] }]),
		);
		expect(r.status).toBe(200);
		expect(r.error).toBeNull();
		const sent = fakeLog(env).find((e) => e.ev === "prompt-images");
		expect(sent?.images).toHaveLength(1);
	});

	test("refuses oversized image prompts with 409 and no retry before sending to agy", async () => {
		const { env, id, ws } = setup("img-big", { maxImageBytes: 200 });
		const big = "A".repeat(400);
		const r = await post(
			env,
			id,
			mainBody(ws, [
				{
					role: "user",
					content: [imgBlock(big), { type: "text", text: "describe" }],
				},
			]),
		);
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.message).toContain("exceeding the 200-byte guard");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("refuses non-base64 image sources and unsupported MIME types with 409", async () => {
		const { env, id, ws } = setup("img-bad");
		const urlImg = await post(
			env,
			id,
			mainBody(ws, [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: { type: "url", url: "https://example.com/a.png" },
						},
					],
				},
			]),
		);
		expect(urlImg.status).toBe(409);
		expect(urlImg.error?.message).toContain("base64");

		const svgImg = await post(
			env,
			id,
			mainBody(ws, [
				{ role: "user", content: [imgBlock(TINY_PNG_B64, "image/svg+xml")] },
			]),
		);
		expect(svgImg.status).toBe(409);
		expect(svgImg.error?.message).toContain("image/svg+xml");
	});

	test("refuses image prompts when agy does not advertise promptCapabilities.image", async () => {
		const { env, id, ws } = setup("img-nocap");
		writeFileSync(join(env.fakeState, "flag-no-image"), "");
		const r = await post(
			env,
			id,
			mainBody(ws, [
				{
					role: "user",
					content: [imgBlock(), { type: "text", text: "look" }],
				},
			]),
		);
		expect(r.status).toBe(409);
		expect(r.headers["x-should-retry"]).toBe("false");
		expect(r.error?.message).toContain("promptCapabilities.image");
		expect(fakeLog(env).filter((e) => e.ev === "prompt")).toHaveLength(0);
	});

	test("maxImageBytes defaults safely below 192 KB and is configurable via flag and env", () => {
		const { env } = setup("img-cfg");
		expect(DEFAULT_MAX_IMAGE_BYTES).toBeLessThan(192_000);
		expect(buildConfig([], {}, env.home).maxImageBytes).toBe(
			DEFAULT_MAX_IMAGE_BYTES,
		);
		expect(
			buildConfig(["--max-image-bytes", "65536"], {}, env.home).maxImageBytes,
		).toBe(65536);
		expect(
			buildConfig(
				[],
				{ HOV_ROUTER_AGY_ADAPTER_MAX_IMAGE_BYTES: "80000" },
				env.home,
			).maxImageBytes,
		).toBe(80000);
	});
});
