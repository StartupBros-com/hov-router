import { describe, expect, it } from "bun:test";
import {
	associateBufferParsedJson,
	attachRequestBodyMetadata,
	detachBufferParsedJson,
	getBufferParsedJson,
	getRequestBodyMetadata,
} from "../request-body-metadata";

describe("request-body-metadata", () => {
	it("attaches and retrieves metadata strictly by Request identity", () => {
		const buf = new TextEncoder().encode('{"model":"claude-sonnet-4-6"}')
			.buffer as ArrayBuffer;
		const parsed = { model: "claude-sonnet-4-6" };
		const req = attachRequestBodyMetadata(
			new Request("http://localhost/v1/messages", {
				method: "POST",
				body: new Uint8Array(buf),
			}),
			{ buffer: buf, parsed, parsedMutable: false },
		);
		expect(getRequestBodyMetadata(req)).toEqual({
			buffer: buf,
			parsed,
			parsedMutable: false,
		});
		expect(getBufferParsedJson(buf)).toBe(parsed);

		// A fresh Request rebuilt from the same URL starts with no stale metadata.
		const replacement = new Request(req.url, {
			method: "POST",
			body: '{"model":"other"}',
		});
		expect(getRequestBodyMetadata(replacement)).toBeUndefined();
	});

	it("supports associating and detaching ArrayBuffer parsed JSON entries", () => {
		const buf = new TextEncoder().encode('{"a":1}').buffer as ArrayBuffer;
		const parsed = { a: 1 };
		associateBufferParsedJson(buf, parsed);
		expect(getBufferParsedJson(buf)).toBe(parsed);
		detachBufferParsedJson(buf);
		expect(getBufferParsedJson(buf)).toBeUndefined();
	});
});
