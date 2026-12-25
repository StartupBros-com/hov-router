import { describe, expect, it, mock } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import * as React from "react";
import * as queries from "../../hooks/queries";

let states: unknown[] = [];
let cursor = 0;
mock.module("react", () => ({
	...React,
	useState: (initial: unknown) => {
		const index = cursor++;
		if (!(index in states)) states[index] = initial;
		return [
			states[index],
			(next: unknown) => {
				states[index] = typeof next === "function" ? next(states[index]) : next;
			},
		];
	},
}));
const sent: unknown[] = [];
mock.module("../../hooks/queries", () => ({
	...queries,
	useUpdateCombo: () => ({
		mutate: (params: unknown, options?: { onSuccess?: () => void }) => {
			sent.push(params);
			options?.onSuccess?.();
		},
	}),
}));
const { ComboDetailsForm } = await import("./ComboDetailsForm");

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

const combo = (name: string, description: string) =>
	({ id: "c1", name, description }) as Parameters<
		typeof ComboDetailsForm
	>[0]["combo"];

function form(current: ReturnType<typeof combo>) {
	const render = () => {
		cursor = 0;
		return ComboDetailsForm({ combo: current });
	};
	const element = (id: string) => {
		const found = find(render(), (e) => e.props.id === id);
		if (!found) throw new Error(`${id} is missing`);
		return found;
	};
	return {
		value: (id: string) => element(id).props.value,
		type: (id: string, value: string) =>
			(element(id).props.onChange as (e: unknown) => void)({
				target: { value },
			}),
		saveDisabled: () =>
			find(render(), (e) => e.props.type === "submit")?.props.disabled,
		save: () =>
			(render().props.onSubmit as (e: unknown) => void)({
				preventDefault() {},
			}),
	};
}

describe("ComboDetailsForm", () => {
	it("follows a newer saved name in a field the person has not touched", () => {
		states = [];
		expect(form(combo("old", "")).value("combo-edit-name")).toBe("old");

		const refreshed = form(combo("renamed", ""));

		expect(refreshed.value("combo-edit-name")).toBe("renamed");
		expect(refreshed.saveDisabled()).toBe(true);
	});

	it("sends only the fields the person changed", () => {
		states = [];
		sent.length = 0;
		const edit = form(combo("pair", "fast"));
		edit.type("combo-edit-description", "faster ");

		edit.save();

		expect(sent).toEqual([{ id: "c1", description: "faster" }]);
	});

	it("is unchanged when only surrounding space differs", () => {
		states = [];
		const edit = form(combo("pair", "fast"));
		edit.type("combo-edit-description", "fast ");

		expect(edit.saveDisabled()).toBe(true);
	});
});

describe("saving a combo", () => {
	it("refreshes the query the edit dialog reads", async () => {
		const client = new QueryClient();
		client.setQueryData(["combo", "c1"], { combo: combo("old", "") });

		await queries
			.getUpdateComboMutationOptions(client)
			.onSuccess(undefined, { id: "c1" });

		expect(client.getQueryState(["combo", "c1"])?.isInvalidated).toBe(true);
		client.clear();
	});
});
