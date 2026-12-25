import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Directory for the router's persisted catalog caches (`anthropic-models.json`,
 * `models.dev.json`): `HOV_ROUTER_MODELS_CACHE_DIR` when set, else the router's
 * config directory. Mirrors `getPlatformConfigDir()` in `@hov-router/config`,
 * which this package cannot import; a test in that package ties the two.
 */
export function getRouterCacheDir(): string {
	const override = process.env.HOV_ROUTER_MODELS_CACHE_DIR;
	if (override) return override;
	const base =
		process.platform === "win32"
			? (process.env.LOCALAPPDATA ??
				process.env.APPDATA ??
				join(homedir(), "AppData", "Local"))
			: (process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"));
	return join(base, "hov-router");
}
