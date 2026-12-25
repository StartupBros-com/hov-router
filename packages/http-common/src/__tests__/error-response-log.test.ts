import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { errorResponse } from "../responses";

const spies: Array<{ mockRestore(): void }> = [];

function captureErrorLog(): () => string {
	const spy = spyOn(console, "error").mockImplementation(() => {});
	spies.push(spy);
	return () =>
		spy.mock.calls
			.map((args) =>
				args
					.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
					.join(" "),
			)
			.join("\n");
}

afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("errorResponse logs the cause of an unhandled error", () => {
	test("a plain Error is logged with its name and message", async () => {
		const logged = captureErrorLog();
		const response = errorResponse(
			new Error("off-thread reader busy: read waited 120000ms: SELECT 1"),
		);
		expect(response.status).toBe(500);
		expect(logged()).toContain(
			"Error: off-thread reader busy: read waited 120000ms: SELECT 1",
		);
		expect(logged()).not.toContain("[Empty error object]");
	});

	test("an Error subclass keeps its own name", () => {
		class ReaderTimeout extends Error {
			constructor(message: string) {
				super(message);
				this.name = "ReaderTimeout";
			}
		}
		const logged = captureErrorLog();
		errorResponse(new ReaderTimeout("timed out"));
		expect(logged()).toContain("ReaderTimeout: timed out");
	});

	test("a secret in the message is redacted in the log", () => {
		const logged = captureErrorLog();
		errorResponse(new Error("refresh failed: token=abc123 for account"));
		expect(logged()).toContain("token=[REDACTED]");
		expect(logged()).not.toContain("abc123");
	});

	test("an Error's extra fields are still logged and redacted", () => {
		const logged = captureErrorLog();
		errorResponse(
			Object.assign(new Error("bad input"), {
				context: { apiKey: "sk-secret", field: "model" },
			}),
		);
		expect(logged()).toContain("Error: bad input");
		expect(logged()).toContain("model");
		expect(logged()).not.toContain("sk-secret");
	});

	test("an empty non-Error object is still reported as empty", () => {
		const logged = captureErrorLog();
		errorResponse({});
		expect(logged()).toContain("[Empty error object]");
	});
});
