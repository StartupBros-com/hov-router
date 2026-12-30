import { BaseRepository } from "./base.repository";

/**
 * The route one caller's Claude Code session last chose. A null profile records
 * a switch back to a native model.
 */
export interface StoredModelRouteBinding {
	readonly routeProfileId: string | null;
	/** When the route was chosen or last used, to within the save interval. */
	readonly touchedAt: number;
}

/** One row per caller and session, so a new process keeps the routes the last one had (#1135). */
export class ModelRouteBindingRepository extends BaseRepository<StoredModelRouteBinding> {
	async read(
		apiKeyId: string,
		sessionId: string,
	): Promise<StoredModelRouteBinding | null> {
		const row = await this.getOffThread<{
			route_profile_id: string | null;
			touched_at: number;
		}>(
			"SELECT route_profile_id, touched_at FROM model_route_bindings WHERE api_key_id = ? AND session_id = ?",
			[apiKeyId, sessionId],
			"interactive",
		);
		return row
			? {
					routeProfileId: row.route_profile_id,
					touchedAt: Number(row.touched_at),
				}
			: null;
	}

	/**
	 * The write stamped newest wins, whichever lands last: during a deploy the old
	 * process can still be writing while the new one serves the same session.
	 */
	async save(
		apiKeyId: string,
		sessionId: string,
		binding: StoredModelRouteBinding,
	): Promise<void> {
		await this.run(
			`INSERT INTO model_route_bindings (api_key_id, session_id, route_profile_id, touched_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT (api_key_id, session_id) DO UPDATE SET
				route_profile_id = excluded.route_profile_id,
				touched_at = excluded.touched_at
			 WHERE excluded.touched_at >= model_route_bindings.touched_at`,
			[apiKeyId, sessionId, binding.routeProfileId, binding.touchedAt],
		);
	}

	async deleteUntouchedSince(cutoffMs: number): Promise<void> {
		await this.run("DELETE FROM model_route_bindings WHERE touched_at < ?", [
			cutoffMs,
		]);
	}
}
