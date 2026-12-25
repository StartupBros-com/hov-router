import { describe, expect, it, mock } from "bun:test";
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
				states[index] = next;
			},
		];
	},
}));
const deleted: string[] = [];
const combo = {
	id: "combo-1",
	name: "fast-pair",
	enabled: true,
	slot_count: 2,
};
mock.module("../../hooks/queries", () => ({
	...queries,
	useCombos: () => ({ data: { combos: [combo] } }),
	useFamilies: () => ({ data: { families: [] } }),
	useEffectiveRouting: () => ({ data: undefined }),
	useDeleteCombo: () => ({ mutate: (id: string) => deleted.push(id) }),
	useUpdateCombo: () => ({ mutate: () => {} }),
}));
mock.module("../../hooks/useApiError", () => ({
	useApiError: () => ({ formatError: String }),
}));
const { CombosTab } = await import("./CombosTab");
const { ComboCard } = await import("./ComboCard");
const { DeleteComboDialog } = await import("./DeleteComboDialog");

type Element = React.ReactElement<Record<string, () => void>>;
function find(node: unknown, type: unknown): Element | undefined {
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = find(child, type);
			if (found) return found;
		}
		return;
	}
	if (!React.isValidElement(node)) return;
	const element = node as Element;
	if (element.type === type) return element;
	return find((element.props as { children?: unknown }).children, type);
}
function render() {
	cursor = 0;
	return CombosTab();
}

describe("deleting a combo", () => {
	it("asks first and deletes only on confirmation", () => {
		states = [];
		find(render(), ComboCard)?.props.onDelete();
		expect(deleted).toEqual([]);

		find(render(), DeleteComboDialog)?.props.onCancel();
		expect(find(render(), DeleteComboDialog)).toBeUndefined();
		expect(deleted).toEqual([]);

		find(render(), ComboCard)?.props.onDelete();
		find(render(), DeleteComboDialog)?.props.onConfirm();
		expect(deleted).toEqual(["combo-1"]);
		expect(find(render(), DeleteComboDialog)).toBeUndefined();
	});
});
