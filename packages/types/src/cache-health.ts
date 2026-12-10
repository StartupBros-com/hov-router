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
): boolean {
	return (
		provider === "anthropic" ||
		provider === "codex" ||
		(provider === "xai" && officialXai)
	);
}
