import { beforeEach, describe, expect, it, mock } from "bun:test";
import * as React from "react";
import type { RequestPayload, RequestSummary } from "../api";
import { makeRequestSummary } from "../hooks/__tests__/request-summary-fixture";
import * as queries from "../hooks/queries";

let hooks: unknown[] = [];
let cursor = 0;
let data: {
	requests: RequestPayload[];
	detailsMap: Map<string, RequestSummary>;
};
mock.module("react", () => ({
	...React,
	useMemo: <T,>(create: () => T) => create(),
	useRef: <T,>(initial: T) => {
		const index = cursor++;
		if (!(index in hooks)) hooks[index] = { current: initial };
		return hooks[index];
	},
	useState: <T,>(initial: T) => {
		const index = cursor++;
		if (!(index in hooks)) hooks[index] = initial;
		return [
			hooks[index],
			(next: T) => {
				hooks[index] = next;
			},
		];
	},
}));
mock.module("../hooks/queries", () => ({
	...queries,
	useRequests: () => ({
		data,
		isLoading: false,
		error: null,
		refetch: () => {},
	}),
	useRequestsInRange: () => ({ data: rangeData, isError: false }),
	useAccounts: () => ({ data: [] }),
	useApiKeys: () => ({ data: [] }),
}));
mock.module("../hooks/useRequestStream", () => ({
	useRequestStream: () => {},
}));
let rangeData: typeof data | undefined;
function Modal() {
	return null;
}
mock.module("./RequestDetailsModal", () => ({ RequestDetailsModal: Modal }));
const { RequestsTab } = await import("./RequestsTab");
type Element = React.ReactElement<Record<string, unknown>>;
function find(
	node: unknown,
	predicate: (element: Element) => boolean,
): Element | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = find(child, predicate);
			if (found) return found;
		}
		return;
	}
	if (!React.isValidElement(node)) return;
	const element = node as Element;
	if (predicate(element)) return element;
	return find(element.props.children, predicate);
}
function render() {
	cursor = 0;
	return RequestsTab();
}
function request(id: string): RequestPayload {
	return {
		id,
		request: { headers: {}, body: null },
		response: null,
		meta: {
			timestamp: 1,
			path: "/v1/messages",
			method: "POST",
			pending: true,
			bodiesOmitted: true,
		},
	} as RequestPayload;
}
function summary(id: string, statusCode: number): RequestSummary {
	return makeRequestSummary({
		id,
		model: "test-model",
		statusCode,
		success: statusCode === 200,
		inputTokens: 1,
		outputTokens: 2,
	});
}
function select() {
	const button = find(
		render(),
		(element) => element.props.title === "View Details",
	);
	expect(button).toBeDefined();
	if (!button) throw new Error("Details button is missing");
	(button.props.onClick as () => void)();
}
function modal() {
	const element = find(render(), (element) => element.type === Modal);
	if (!element) throw new Error("Details modal is missing");
	return element;
}

beforeEach(() => {
	hooks = [];
	cursor = 0;
	rangeData = undefined;
	data = {
		requests: [request("first")],
		detailsMap: new Map([["first", summary("first", 0)]]),
	};
});

describe("RequestsTab SSE modal retention", () => {
	it("retains the last live payload and summary after bounded-list eviction", () => {
		select();
		expect((modal().props.summary as RequestSummary).id).toBe("first");
		const completed = {
			...request("first"),
			response: { status: 200, headers: {}, body: null },
			meta: { ...request("first").meta, pending: false },
		};
		const latest = summary("first", 200);
		data = { requests: [completed], detailsMap: new Map([["first", latest]]) };
		expect(modal().props.request).toBe(completed);
		expect(modal().props.summary).toBe(latest);
		data = {
			requests: [request("second")],
			detailsMap: new Map([["second", summary("second", 0)]]),
		};
		expect(modal().props.summary).toBe(latest);
		expect((modal().props.request as RequestPayload).meta.pending).toBe(false);
		expect(modal().props.request).toBe(completed);

		const refreshed = {
			...completed,
			meta: { ...completed.meta, accountName: "refreshed-account" },
		};
		data = { requests: [refreshed], detailsMap: new Map() };
		expect(modal().props.request).toBe(refreshed);
		expect(modal().props.summary).toBe(latest);
		data = { requests: [], detailsMap: new Map() };
		expect(modal().props.request).toBe(refreshed);
	});
	it("never carries an evicted summary into a different request's modal", () => {
		select();
		modal();
		(modal().props.onClose as () => void)();
		render();
		data = { requests: [request("second")], detailsMap: new Map() };
		select();
		expect(modal().props.summary).toBeUndefined();
		expect((modal().props.request as RequestPayload).id).toBe("second");
	});
	it("discards retained payload and summary when changing the selected request", () => {
		select();
		modal();
		const second = request("second");
		data = { requests: [second], detailsMap: new Map() };
		select();
		expect(modal().props.request).toBe(second);
		expect(modal().props.summary).toBeUndefined();
		data = { requests: [], detailsMap: new Map() };
		expect(modal().props.request).toBe(second);
		expect(modal().props.summary).toBeUndefined();
	});
	it("clears retained data on close before reopening the same request ID", () => {
		select();
		const completed = {
			...request("first"),
			meta: { ...request("first").meta, pending: false },
		};
		data = {
			requests: [completed],
			detailsMap: new Map([["first", summary("first", 200)]]),
		};
		expect(modal().props.request).toBe(completed);
		(modal().props.onClose as () => void)();
		render();
		const reopened = request("first");
		data = { requests: [reopened], detailsMap: new Map() };
		select();
		data = { requests: [], detailsMap: new Map() };
		expect(modal().props.request).toBe(reopened);
		expect(modal().props.summary).toBeUndefined();
	});
});

function textOf(node: unknown): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(textOf).join("");
	if (!React.isValidElement(node)) return "";
	return textOf((node as Element).props.children);
}

describe("RequestsTab model badge", () => {
	it("shows the requested and routed model on a failed row with no response model (#756)", () => {
		const failed = {
			...request("failed"),
			response: { status: 500, headers: {}, body: null },
			meta: { ...request("failed").meta, pending: false, success: false },
		};
		data = {
			requests: [failed],
			detailsMap: new Map([
				[
					"failed",
					makeRequestSummary({
						id: "failed",
						statusCode: 500,
						success: false,
						errorMessage: "upstream_http_500",
						routeProvenance: {
							profileId: "ai-gateway-chat",
							requestedModel: "claude-sonnet-5-5",
							routedProvider: "openai-compatible",
							routedModel: "chat",
							fallbackRung: null,
							homeAction: "none",
							repinReason: null,
							candidateId: null,
						},
					}),
				],
			]),
		};
		const badge = find(render(), (element) =>
			textOf(element.props.children).startsWith("Requested:"),
		);
		expect(badge).toBeDefined();
		expect(textOf(badge?.props.children)).toBe(
			"Requested: claude-sonnet-5-5 → chat",
		);
	});

	it("keeps the plain response model badge when the row has one", () => {
		const completed = {
			...request("first"),
			meta: { ...request("first").meta, pending: false },
		};
		data = {
			requests: [completed],
			detailsMap: new Map([["first", summary("first", 200)]]),
		};
		const tree = render();
		expect(
			find(tree, (element) => textOf(element.props.children) === "test-model"),
		).toBeDefined();
		expect(
			find(tree, (element) =>
				textOf(element.props.children).startsWith("Requested:"),
			),
		).toBeUndefined();
	});
});

describe("RequestsTab date range", () => {
	it("shows range history the live list does not reach", () => {
		const rowIds = () => {
			const ids: unknown[] = [];
			find(render(), (element) => {
				const id = element.props["data-request-id"];
				if (id) ids.push(id);
				return false;
			});
			return ids;
		};
		const setTo = (value: string) => {
			const toggle = find(
				render(),
				(element) => element.props["aria-expanded"] === false,
			);
			(toggle?.props.onClick as (() => void) | undefined)?.();
			const input = find(render(), (element) => element.props.id === "date-to");
			if (!input) throw new Error("To input is missing");
			(input.props.onChange as (e: unknown) => void)({ target: { value } });
		};
		rangeData = {
			requests: [
				{ ...request("old"), meta: { ...request("old").meta, timestamp: 0 } },
			],
			detailsMap: new Map([["old", summary("old", 200)]]),
		};
		expect(rowIds()).toEqual(["first"]);

		setTo("2026-11-01T00:00");

		expect(rowIds()).toEqual(["first", "old"]);

		const from = find(render(), (element) => element.props.id === "date-from");
		(from?.props.onChange as (e: unknown) => void)({
			target: { value: "2026-10-01T00:00" },
		});
		expect(
			find(
				render(),
				(element) =>
					element.props.title ===
					"No matches in the newest 50 requests of this range",
			),
		).toBeDefined();
	});
});
