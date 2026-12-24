import { Logger } from "@hov-router/logger";
import type { DatabaseRetryConfig } from "./database-operations";

const logger = new Logger("db-retry");

/**
 * Error codes that indicate database lock contention or transient errors and should trigger retries
 */
const RETRYABLE_SQLITE_ERRORS = [
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"database is locked",
	"database table is locked",
];

/**
 * Check if an error is retryable (indicates database lock contention)
 */
function isRetryableError(error: unknown): boolean {
	if (!error) return false;

	const errorMessage = error instanceof Error ? error.message : String(error);
	const errorCode =
		typeof error === "object" && error !== null && "code" in error
			? error.code
			: undefined;

	return RETRYABLE_SQLITE_ERRORS.some(
		(retryableError) =>
			errorMessage.includes(retryableError) || errorCode === retryableError,
	);
}

/**
 * Calculate delay for exponential backoff with jitter
 */
function calculateDelay(
	attempt: number,
	config: Required<DatabaseRetryConfig>,
): number {
	const baseDelay = config.delayMs * config.backoff ** attempt;
	const jitter = Math.random() * 0.1 * baseDelay; // Add 10% jitter
	const delayWithJitter = baseDelay + jitter;

	return Math.min(delayWithJitter, config.maxDelayMs);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms: number): void {
	// Synchronous sleep using Bun.sleepSync if available, otherwise Node.js fallback
	if (typeof Bun !== "undefined" && Bun.sleepSync) {
		Bun.sleepSync(ms);
	} else {
		// Try Node.js child_process.spawnSync as fallback
		try {
			const { spawnSync } = require("node:child_process");
			const sleepCommand = process.platform === "win32" ? "timeout" : "sleep";
			const sleepArg =
				process.platform === "win32"
					? `/t ${Math.ceil(ms / 1000)}`
					: `${ms / 1000}`;

			spawnSync(sleepCommand, [sleepArg], {
				stdio: "ignore",
				shell: process.platform === "win32",
			});
		} catch (error) {
			// If child_process is not available or fails, throw an error instead of busy waiting
			throw new Error(
				`Synchronous sleep not supported in this environment. ` +
					`Bun.sleepSync is not available and Node.js child_process failed: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}
}

function executeWithRetrySync<T>(
	operation: () => T,
	config: Required<DatabaseRetryConfig>,
	operationName: string,
): T {
	let lastError: unknown;

	for (let attempt = 0; attempt < config.attempts; attempt++) {
		try {
			const result = operation();

			if (attempt > 0) {
				logger.info(`${operationName} succeeded after ${attempt + 1} attempts`);
			}

			return result;
		} catch (error) {
			lastError = error;

			if (!isRetryableError(error)) {
				logger.debug(
					`${operationName} failed with non-retryable error:`,
					error,
				);
				throw error;
			}

			if (attempt === config.attempts - 1) {
				logger.error(
					`${operationName} failed after ${config.attempts} attempts:`,
					error,
				);
				throw error;
			}

			const delay = calculateDelay(attempt, config);
			logger.warn(
				`${operationName} failed (attempt ${attempt + 1}/${config.attempts}), retrying in ${delay.toFixed(0)}ms:`,
				error instanceof Error ? error.message : String(error),
			);

			sleepSync(delay);
		}
	}

	// This should never be reached, but TypeScript requires it
	throw lastError;
}

/**
 * Async retry logic - uses iterative approach to avoid recursive Promise chains
 */
async function executeWithRetryAsync<T>(
	operation: () => T | Promise<T>,
	config: Required<DatabaseRetryConfig>,
	operationName: string,
): Promise<T> {
	let lastError: unknown;

	for (let attempt = 0; attempt < config.attempts; attempt++) {
		try {
			const result = await operation();

			if (attempt > 0) {
				logger.info(`${operationName} succeeded after ${attempt + 1} attempts`);
			}

			return result;
		} catch (error) {
			lastError = error;

			if (!isRetryableError(error)) {
				logger.debug(
					`${operationName} failed with non-retryable error:`,
					error,
				);
				throw error;
			}

			if (attempt === config.attempts - 1) {
				logger.error(
					`${operationName} failed after ${config.attempts} attempts:`,
					error,
				);
				throw error;
			}

			const delay = calculateDelay(attempt, config);
			logger.warn(
				`${operationName} failed (attempt ${attempt + 1}/${config.attempts}), retrying in ${delay.toFixed(0)}ms:`,
				error instanceof Error ? error.message : String(error),
			);

			await sleep(delay);
		}
	}

	// This should never be reached, but TypeScript requires it
	throw lastError;
}

/**
 * Retry wrapper for database operations with exponential backoff
 */
export async function withDatabaseRetry<T>(
	operation: () => T | Promise<T>,
	config: DatabaseRetryConfig = {},
	operationName = "database operation",
): Promise<T> {
	const retryConfig: Required<DatabaseRetryConfig> = {
		attempts: 3,
		delayMs: 100,
		backoff: 2,
		maxDelayMs: 5000,
		...config,
	};

	return executeWithRetryAsync(operation, retryConfig, operationName);
}

/**
 * Synchronous retry wrapper for database operations
 */
export function withDatabaseRetrySync<T>(
	operation: () => T,
	config: DatabaseRetryConfig = {},
	operationName = "database operation",
): T {
	const retryConfig: Required<DatabaseRetryConfig> = {
		attempts: 3,
		delayMs: 100,
		backoff: 2,
		maxDelayMs: 5000,
		...config,
	};

	return executeWithRetrySync(operation, retryConfig, operationName);
}
