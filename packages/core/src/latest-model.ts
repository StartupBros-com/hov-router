import type { ComboFamily } from "@hov-router/types";
import { CONCRETE_CLAUDE_MODEL_ID_PATTERN } from "./model-mappings";
import { LATEST_MODEL_BY_FAMILY } from "./models";

/**
 * A source of the newest model in a family, registered once at startup by the
 * proxy (which owns the live catalog). Returns `null` when it has no answer.
 */
export type LatestModelResolver = (family: ComboFamily) => string | null;

let resolver: LatestModelResolver | null = null;

/** Install (or, with `null`, remove) the process-wide resolver. */
export function registerLatestModelResolver(
	next: LatestModelResolver | null,
): void {
	resolver = next;
}

/**
 * The model a bare family alias ("opus") means right now: the registered
 * resolver's answer, or the compiled `LATEST_MODEL_BY_FAMILY` constant when
 * there is no resolver, it has no answer, it throws, or its answer is not a
 * well-formed concrete id of that family.
 */
export function latestModelForFamily(family: ComboFamily): string {
	if (resolver) {
		try {
			const resolved = resolver(family);
			if (
				typeof resolved === "string" &&
				CONCRETE_CLAUDE_MODEL_ID_PATTERN.test(resolved) &&
				resolved.toLowerCase().startsWith(`claude-${family}-`)
			) {
				return resolved;
			}
		} catch {
			// A failing source must never fail routing; use the floor.
		}
	}
	return LATEST_MODEL_BY_FAMILY[family];
}
