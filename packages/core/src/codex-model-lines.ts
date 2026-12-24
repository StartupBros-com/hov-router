/** Stable route families, not a list of releases. Availability comes from the
 * selected account's own, visibility-filtered Codex catalog. */
export const CODEX_MODEL_LINES = ["gpt-astra", "gpt-sol"] as const;
export type CodexModelLine = (typeof CODEX_MODEL_LINES)[number];

function parseLineModel(modelId: string): {
	line: CodexModelLine;
	version: number[];
} | null {
	if (modelId.length > 64) return null;
	const match = /^gpt-([0-9]+(?:\.[0-9]+)*)-([a-z]+)$/.exec(modelId);
	// `$` also matches before a final newline; model identities are exact.
	if (!match || match[0] !== modelId) return null;
	const line = CODEX_MODEL_LINES.find((family) => family === `gpt-${match[2]}`);
	if (!line) return null;
	const components = match[1].split(".");
	if (components.some((part) => part.length > 1 && part.startsWith("0"))) {
		return null;
	}
	const version = components.map(Number);
	if (version[0] === 0 || version.some((part) => !Number.isSafeInteger(part))) {
		return null;
	}
	return { line, version };
}

/** Recognize only canonical, versioned family IDs, not preview/alias suffixes. */
export function codexModelLine(modelId: string): CodexModelLine | null {
	return parseLineModel(modelId)?.line ?? null;
}

/** Numeric version order, independent of catalog rank or cross-family upgrades.
 * This selects only from the supplied catalog; it grants no account entitlement
 * or protocol capabilities. Equivalent versions prefer the shorter canonical ID. */
export function newestCodexLineModel(
	line: string,
	modelIds: readonly string[],
): string | null {
	let newest: { id: string; version: number[] } | null = null;
	for (const id of modelIds) {
		const parsed = parseLineModel(id);
		if (!parsed || parsed.line !== line) continue;
		let order = 0;
		if (newest) {
			for (
				let i = 0;
				i < Math.max(parsed.version.length, newest.version.length);
				i++
			) {
				order = (parsed.version[i] ?? 0) - (newest.version[i] ?? 0);
				if (order !== 0) break;
			}
		}
		if (!newest || order > 0 || (order === 0 && id.length < newest.id.length)) {
			newest = { id, version: parsed.version };
		}
	}
	return newest?.id ?? null;
}
