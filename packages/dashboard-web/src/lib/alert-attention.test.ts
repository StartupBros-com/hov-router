import { describe, expect, it } from "bun:test";
import { alertBadgeLabel, formatElapsed } from "./alert-attention";

describe("alertBadgeLabel (#1202)", () => {
	it("hides the badge when attention count is zero or missing", () => {
		expect(alertBadgeLabel(undefined)).toBeUndefined();
		expect(alertBadgeLabel({ attention: 0 })).toBeUndefined();
	});

	it("renders exact counts up to 99 and caps at 99+", () => {
		expect(alertBadgeLabel({ attention: 1 })).toBe("1");
		expect(alertBadgeLabel({ attention: 12 })).toBe("12");
		expect(alertBadgeLabel({ attention: 99 })).toBe("99");
		expect(alertBadgeLabel({ attention: 100 })).toBe("99+");
	});
});

describe("formatElapsed", () => {
	it("formats seconds, minutes, hours, and days concisely", () => {
		expect(formatElapsed(30_000)).toBe("30s");
		expect(formatElapsed(5 * 60_000)).toBe("5m");
		expect(formatElapsed(95 * 60_000)).toBe("1h 35m");
		expect(formatElapsed(26 * 3_600_000)).toBe("1d 2h");
	});
});
