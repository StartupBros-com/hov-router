import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { api } from "./api";

// Keys stored under this name survive upgrades.
const STORAGE_KEY = "hov-router-api-key";

const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let storage: Map<string, string>;

beforeEach(() => {
	storage = new Map();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		writable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
	});
});

afterEach(() => {
	if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("dashboard API key storage", () => {
	test("stores, reads and clears the key under its fixed name", () => {
		api.setApiKey("btr-example");
		expect([...storage.keys()]).toEqual([STORAGE_KEY]);
		expect(api.getApiKey()).toBe("btr-example");
		api.clearApiKey();
		expect(storage.size).toBe(0);
		expect(api.hasApiKey()).toBe(false);
	});
});
