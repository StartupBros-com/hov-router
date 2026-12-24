/** Server-owned request cache accounting facts captured at dispatch. */
export interface RequestAccountingContext {
	accountGeneration: number | null;
	provider: string;
	/** Physical attempt target, used only when observed response usage has no model. */
	model?: string | null;
	nativeCache: boolean;
	internal: boolean;
}

/** Compatibility zeros are recorded telemetry, not proof of upstream measurement. */
export function isNativeCacheHealthRoute(
	provider: string,
	officialXai: boolean,
	path?: string,
): boolean {
	// Token-counting endpoints only return an input_tokens estimate and never
	// carry prompt-cache telemetry or a response model.
	if (path === "/v1/messages/count_tokens") {
		return false;
	}
	return (
		provider === "anthropic" ||
		provider === "codex" ||
		(provider === "xai" && officialXai)
	);
}
