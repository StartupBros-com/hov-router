import { describe, expect, test } from "bun:test";

import { hasLoneSurrogate, isScalarBoundary } from "./unicode-scalar";

const PAIR = "𐀀";

describe("hasLoneSurrogate", () => {
	test("accepts empty text, BMP text, and a well-formed pair", () => {
		expect(hasLoneSurrogate("")).toBe(false);
		expect(hasLoneSurrogate("plain")).toBe(false);
		expect(hasLoneSurrogate(PAIR)).toBe(false);
		expect(hasLoneSurrogate(`a${PAIR}b`)).toBe(false);
	});

	test("rejects a trailing high surrogate", () => {
		expect(hasLoneSurrogate("\ud800")).toBe(true);
		expect(hasLoneSurrogate("bad\ud800")).toBe(true);
	});

	test("rejects a lone low surrogate and a high surrogate with a non-low next unit", () => {
		expect(hasLoneSurrogate("\udfff")).toBe(true);
		expect(hasLoneSurrogate("bad\udfffvalue")).toBe(true);
		expect(hasLoneSurrogate("\ud800A")).toBe(true);
	});
});

describe("isScalarBoundary", () => {
	test("treats the ends of a string as boundaries", () => {
		expect(isScalarBoundary("", 0)).toBe(true);
		expect(isScalarBoundary(PAIR, 0)).toBe(true);
		expect(isScalarBoundary(PAIR, PAIR.length)).toBe(true);
		expect(isScalarBoundary("ab", 1)).toBe(true);
	});

	test("rejects an index that splits a surrogate pair", () => {
		expect(isScalarBoundary(PAIR, 1)).toBe(false);
		expect(isScalarBoundary(`x${PAIR}y`, 2)).toBe(false);
	});
});
