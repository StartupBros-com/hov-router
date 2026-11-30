import { type ApiKey, type ApiKeyRow, toApiKey } from "@hov-router/types";
import { BaseRepository } from "./base.repository";

export class ApiKeyRepository extends BaseRepository<ApiKey> {
	/**
	 * Find all API keys, ordered by creation date (newest first)
	 */
	async findAll(): Promise<ApiKey[]> {
		const rows = await this.queryMain<ApiKeyRow>(`
			SELECT
				id, name, hashed_key, prefix_last_8, created_at,
				last_used, usage_count, is_active, role
			FROM api_keys
			ORDER BY created_at DESC
		`);
		return rows.map(toApiKey);
	}

	/**
	 * Find only active API keys
	 */
	async findActive(): Promise<ApiKey[]> {
		const rows = await this.queryMain<ApiKeyRow>(`
			SELECT
				id, name, hashed_key, prefix_last_8, created_at,
				last_used, usage_count, is_active, role
			FROM api_keys
			WHERE is_active = 1
			ORDER BY created_at DESC
		`);
		return rows.map(toApiKey);
	}

	async findById(id: string): Promise<ApiKey | null> {
		const row = await this.getMain<ApiKeyRow>(
			`
			SELECT
				id, name, hashed_key, prefix_last_8, created_at,
				last_used, usage_count, is_active, role
			FROM api_keys
			WHERE id = ?
		`,
			[id],
		);

		return row ? toApiKey(row) : null;
	}

	async findByName(name: string): Promise<ApiKey | null> {
		const row = await this.getMain<ApiKeyRow>(
			`
			SELECT
				id, name, hashed_key, prefix_last_8, created_at,
				last_used, usage_count, is_active, role
			FROM api_keys
			WHERE name = ?
		`,
			[name],
		);

		return row ? toApiKey(row) : null;
	}

	async nameExists(name: string): Promise<boolean> {
		const row = await this.getMain<{ count: number }>(
			`
			SELECT COUNT(*) as count
			FROM api_keys
			WHERE name = ?
		`,
			[name],
		);

		return row ? row.count > 0 : false;
	}

	async create(apiKey: Omit<ApiKeyRow, "usage_count">): Promise<void> {
		await this.run(
			`
			INSERT INTO api_keys (
				id, name, hashed_key, prefix_last_8, created_at,
				last_used, is_active, role
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`,
			[
				apiKey.id,
				apiKey.name,
				apiKey.hashed_key,
				apiKey.prefix_last_8,
				apiKey.created_at,
				apiKey.last_used,
				apiKey.is_active,
				apiKey.role,
			],
		);
	}

	/**
	 * Update the last used timestamp and increment usage count
	 */
	async updateUsage(id: string, timestamp: number): Promise<void> {
		await this.run(
			`
			UPDATE api_keys
			SET last_used = ?,
				usage_count = usage_count + 1
			WHERE id = ?
		`,
			[timestamp, id],
		);
	}

	/**
	 * Disable (soft delete) an API key
	 */
	async disable(id: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			UPDATE api_keys
			SET is_active = 0
			WHERE id = ?
		`,
			[id],
		);

		return changes > 0;
	}

	/**
	 * Disable the key unless no other key is active. The check and the write
	 * are one statement, so two of these at once cannot both pass.
	 */
	async disableKeepingOneActive(id: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			UPDATE api_keys
			SET is_active = 0
			WHERE id = ?
				AND EXISTS (SELECT 1 FROM api_keys WHERE is_active = 1 AND id <> ?)
		`,
			[id, id],
		);

		return changes > 0;
	}

	/**
	 * Enable (reactivate) a disabled API key
	 */
	async enable(id: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			UPDATE api_keys
			SET is_active = 1
			WHERE id = ?
		`,
			[id],
		);

		return changes > 0;
	}

	/**
	 * Permanently delete an API key
	 */
	async delete(id: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			DELETE FROM api_keys
			WHERE id = ?
		`,
			[id],
		);

		return changes > 0;
	}

	/**
	 * Delete the key unless it is active and no other key is. The check and
	 * the write are one statement, as in disableKeepingOneActive.
	 */
	async deleteKeepingOneActive(id: string): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			DELETE FROM api_keys
			WHERE id = ?
				AND (
					is_active = 0
					OR EXISTS (SELECT 1 FROM api_keys WHERE is_active = 1 AND id <> ?)
				)
		`,
			[id, id],
		);

		return changes > 0;
	}

	async updateRole(id: string, role: "admin" | "api-only"): Promise<boolean> {
		const changes = await this.runWithChanges(
			`
			UPDATE api_keys
			SET role = ?
			WHERE id = ?
		`,
			[role, id],
		);

		return changes > 0;
	}

	async countActive(): Promise<number> {
		const row = await this.getMain<{ count: number }>(`
			SELECT COUNT(*) as count
			FROM api_keys
			WHERE is_active = 1
		`);

		// Coerce to Number so the public return type stays a plain number.
		return Number(row?.count) || 0;
	}

	/**
	 * Count the total number of API keys (active and inactive)
	 */
	async countAll(): Promise<number> {
		const row = await this.getMain<{ count: number }>(`
			SELECT COUNT(*) as count
			FROM api_keys
		`);

		// Coerce to Number, as countActive() does.
		return Number(row?.count) || 0;
	}

	/**
	 * Clear all API keys (for testing purposes)
	 */
	async clearAll(): Promise<void> {
		await this.run("DELETE FROM api_keys");
	}
}
