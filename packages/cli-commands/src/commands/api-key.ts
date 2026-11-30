import type { DatabaseOperations } from "@hov-router/database";
import {
	type ApiKeyGenerationResult,
	type ApiKeyResponse,
	type ApiKeyRole,
	NodeCryptoUtils,
	toApiKeyResponse,
} from "@hov-router/types";

/**
 * Who asked for a key change. `byLogin` is a dashboard caller signed in by a
 * Tailscale login, with no key. A login is dashboard admin, but it cannot
 * leave itself admin access that outlives its place on the allowed list, or
 * turn authentication off. The CLI on the router's host and admin keys pass
 * nothing and keep every capability.
 */
export interface ApiKeyCaller {
	byLogin?: boolean;
}

/** A refusal the HTTP API answers with 403: allowed in, but not to do this. */
export class ApiKeyActionForbidden extends Error {
	readonly statusCode = 403;
}

const CREATE_ADMIN_ON_HOST =
	"Create it on the router's host: hov-router --generate-api-key <name> --admin";

function refuseLogin(message: string): never {
	throw new ApiKeyActionForbidden(message);
}

/**
 * Generate a new API key
 */
export async function generateApiKey(
	dbOps: DatabaseOperations,
	name: string,
	role: ApiKeyRole = "api-only",
	caller: ApiKeyCaller = {},
): Promise<ApiKeyGenerationResult> {
	if (!name || name.trim().length === 0) {
		throw new Error("API key name cannot be empty");
	}

	const trimmedName = name.trim();

	if (trimmedName.length > 100) {
		throw new Error("API key name cannot exceed 100 characters");
	}

	if (caller.byLogin) {
		if (role === "admin") {
			refuseLogin(
				`A Tailscale login cannot create an admin key. ${CREATE_ADMIN_ON_HOST}`,
			);
		}
		if ((await dbOps.countActiveApiKeys()) === 0) {
			refuseLogin(
				`This router has no active key yet, and its first key must be an admin key, which a Tailscale login cannot create. ${CREATE_ADMIN_ON_HOST}`,
			);
		}
	}

	if (await dbOps.apiKeyNameExists(trimmedName)) {
		throw new Error(`API key with name '${trimmedName}' already exists`);
	}

	// Prevent creating api-only key when no other keys exist (would lock user out of dashboard)
	if (role === "api-only" && (await dbOps.countActiveApiKeys()) === 0) {
		throw new Error(
			"Cannot create an API-only key as your first key. " +
				"API-only keys cannot access the dashboard, which would lock you out. " +
				"Please create an Admin key first using: --admin",
		);
	}

	const crypto = new NodeCryptoUtils();
	const apiKey = await crypto.generateApiKey();
	const hashedKey = await crypto.hashApiKey(apiKey);
	const prefixLast8 = apiKey.slice(-8);

	const id = globalThis.crypto.randomUUID();
	const now = Date.now();

	await dbOps.createApiKey({
		id,
		name: trimmedName,
		hashedKey,
		prefixLast8,
		createdAt: now,
		isActive: true,
		role,
	});

	return {
		id,
		name: trimmedName,
		apiKey,
		prefixLast8,
		createdAt: new Date(now).toISOString(),
		role,
	};
}

/**
 * List all API keys
 */
export async function listApiKeys(
	dbOps: DatabaseOperations,
): Promise<ApiKeyResponse[]> {
	const apiKeys = await dbOps.getApiKeys();
	return apiKeys.map(toApiKeyResponse);
}

/**
 * Disable an API key (soft delete)
 */
export async function disableApiKey(
	dbOps: DatabaseOperations,
	name: string,
	caller: ApiKeyCaller = {},
): Promise<boolean> {
	const apiKey = await dbOps.getApiKeyByName(name);
	if (!apiKey) {
		throw new Error(`API key '${name}' not found`);
	}

	if (!apiKey.isActive) {
		throw new Error(`API key '${name}' is already disabled`);
	}

	// Prevent disabling the last active admin key if other keys exist
	if (apiKey.role === "admin") {
		const allKeys = await dbOps.getApiKeys();
		const activeAdminKeys = allKeys.filter(
			(k) => k.isActive && k.role === "admin",
		);

		// If this is the only admin key but there are other non-admin keys
		if (activeAdminKeys.length === 1) {
			const otherActiveKeys = allKeys.filter(
				(k) => k.isActive && k.id !== apiKey.id,
			);

			if (otherActiveKeys.length > 0) {
				// There are other keys, so this admin key is needed for dashboard access
				throw new Error(
					"Cannot disable the last active admin key. " +
						"This would lock you out of the dashboard. " +
						"Create another admin key first, or disable an API-only key instead.",
				);
			}
			// If this is the only key (last key overall), we allow disabling
			// which will effectively disable authentication and unlock the dashboard
		}
	}

	const success = caller.byLogin
		? await dbOps.disableApiKeyKeepingOneActive(apiKey.id)
		: await dbOps.disableApiKey(apiKey.id);
	if (!success) {
		if (caller.byLogin && (await dbOps.getApiKeyByName(name))?.isActive) {
			refuseLogin(lastActiveKeyRefusal("disable"));
		}
		throw new Error(`Failed to disable API key '${name}'`);
	}

	return true;
}

function lastActiveKeyRefusal(action: "disable" | "delete"): string {
	return `A Tailscale login cannot ${action} the router's last active key: with no active key, the router stops asking clients for one. Create another key first.`;
}

/**
 * Enable a previously disabled API key
 */
export async function enableApiKey(
	dbOps: DatabaseOperations,
	name: string,
	caller: ApiKeyCaller = {},
): Promise<boolean> {
	const apiKey = await dbOps.getApiKeyByName(name);
	if (!apiKey) {
		throw new Error(`API key '${name}' not found`);
	}

	if (apiKey.isActive) {
		throw new Error(`API key '${name}' is already active`);
	}

	if (caller.byLogin && apiKey.role === "admin") {
		refuseLogin(
			`A Tailscale login cannot re-enable an admin key. Use an admin key, or on the router's host run: hov-router --enable-api-key <name>`,
		);
	}

	const success = await dbOps.enableApiKey(apiKey.id);
	if (!success) {
		throw new Error(`Failed to enable API key '${name}'`);
	}

	return true;
}

/**
 * Delete an API key permanently
 */
export async function deleteApiKey(
	dbOps: DatabaseOperations,
	name: string,
	caller: ApiKeyCaller = {},
): Promise<boolean> {
	const apiKey = await dbOps.getApiKeyByName(name);
	if (!apiKey) {
		throw new Error(`API key '${name}' not found`);
	}

	// Prevent deleting the last active admin key if other keys exist
	if (apiKey.isActive && apiKey.role === "admin") {
		const allKeys = await dbOps.getApiKeys();
		const activeAdminKeys = allKeys.filter(
			(k) => k.isActive && k.role === "admin",
		);

		// If this is the only admin key but there are other non-admin keys
		if (activeAdminKeys.length === 1) {
			const otherActiveKeys = allKeys.filter(
				(k) => k.isActive && k.id !== apiKey.id,
			);

			if (otherActiveKeys.length > 0) {
				// There are other keys, so this admin key is needed for dashboard access
				throw new Error(
					"Cannot delete the last active admin key. " +
						"This would lock you out of the dashboard. " +
						"Create another admin key first, or delete an API-only key instead.",
				);
			}
			// If this is the only key (last key overall), we allow deletion
			// which will disable authentication and unlock the dashboard
		}
	}

	const success = caller.byLogin
		? await dbOps.deleteApiKeyKeepingOneActive(apiKey.id)
		: await dbOps.deleteApiKey(apiKey.id);
	if (!success) {
		if (caller.byLogin && (await dbOps.getApiKeyByName(name))?.isActive) {
			refuseLogin(lastActiveKeyRefusal("delete"));
		}
		throw new Error(`Failed to delete API key '${name}'`);
	}

	return true;
}

/**
 * Update an API key's role
 */
export async function updateApiKeyRole(
	dbOps: DatabaseOperations,
	id: string,
	role: ApiKeyRole,
	currentApiKeyId?: string,
	caller: ApiKeyCaller = {},
): Promise<boolean> {
	if (caller.byLogin && role === "admin") {
		refuseLogin(
			`A Tailscale login cannot make a key an admin key. Use an admin key, or create a new admin key on the router's host: hov-router --generate-api-key <name> --admin`,
		);
	}

	const apiKey = await dbOps.getApiKey(id);
	if (!apiKey) {
		throw new Error("API key not found");
	}

	// Prevent modifying the currently authenticated key
	if (currentApiKeyId && apiKey.id === currentApiKeyId) {
		throw new Error(
			"Cannot modify the role of the currently authenticated API key to prevent lockouts",
		);
	}

	// Prevent changing the first API key from admin (it should always remain admin)
	// Get all keys ordered by creation date
	const allKeys = await dbOps.getApiKeys();
	const firstKey = allKeys.sort((a, b) => a.createdAt - b.createdAt)[0];

	if (firstKey && apiKey.id === firstKey.id && role === "api-only") {
		throw new Error(
			"Cannot change the first API key to api-only. The first key must remain an admin key to prevent lockouts.",
		);
	}

	// Prevent changing the last active admin key to api-only if other keys exist
	if (apiKey.role === "admin" && role === "api-only") {
		const activeAdminKeys = allKeys.filter(
			(k) => k.isActive && k.role === "admin",
		);

		// If this is the only admin key but there are other non-admin keys
		if (activeAdminKeys.length === 1) {
			const otherActiveKeys = allKeys.filter(
				(k) => k.isActive && k.id !== apiKey.id,
			);

			if (otherActiveKeys.length > 0) {
				// There are other keys, so this admin key is needed for dashboard access
				throw new Error(
					"Cannot change the last active admin key to api-only. " +
						"This would lock you out of the dashboard. " +
						"Create another admin key first, or change an API-only key to admin instead.",
				);
			}
		}
	}

	const success = await dbOps.updateApiKeyRole(apiKey.id, role);
	if (!success) {
		throw new Error("Failed to update API key role");
	}

	return true;
}

/**
 * Get API key statistics
 */
export async function getApiKeyStats(dbOps: DatabaseOperations): Promise<{
	total: number;
	active: number;
	inactive: number;
}> {
	const total = await dbOps.countAllApiKeys();
	const active = await dbOps.countActiveApiKeys();
	const inactive = total - active;

	return {
		total,
		active,
		inactive,
	};
}

/**
 * Format API key for display in CLI
 */
export function formatApiKeyForDisplay(apiKey: ApiKeyResponse): string {
	const status = apiKey.isActive ? "Active" : "Disabled";
	const role = apiKey.role === "admin" ? "Admin" : "API-only";
	const lastUsed = apiKey.lastUsed
		? new Date(apiKey.lastUsed).toLocaleDateString()
		: "Never";

	return `  ${apiKey.name} (${apiKey.prefixLast8})
    Status: ${status}
    Role: ${role}
    Created: ${new Date(apiKey.createdAt).toLocaleDateString()}
    Last Used: ${lastUsed}
    Usage Count: ${apiKey.usageCount}`;
}

/**
 * Format API key generation result for display
 */
export function formatApiKeyGenerationResult(
	result: ApiKeyGenerationResult,
): string {
	const role = result.role === "admin" ? "Admin" : "API-only";
	return `API Key Generated Successfully!

Name: ${result.name}
Role: ${role}
Key: ${result.apiKey}  Save this key now - it won't be shown again
Prefix: ${result.prefixLast8}
Created: ${new Date(result.createdAt).toLocaleString()}

Usage:
  Include this key in your requests using the 'x-api-key' header:
  x-api-key: ${result.apiKey}

Example:
  curl -X POST http://localhost:8080/v1/messages \\
    -H "Content-Type: application/json" \\
    -H "x-api-key: ${result.apiKey}" \\
    -d '{"model": "claude-3-haiku-20240307", "messages": [{"role": "user", "content": "Hello"}]}'
`;
}
