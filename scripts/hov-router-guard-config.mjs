// Stable configuration shared by the owner and versioned serving handlers.
import { readFileSync, unwatchFile, watchFile } from "node:fs";

// Highest limit GUARD_MAX_ACTIVE_FILE may set. Admission reserves its phase
// records for this many permits when the file is configured.
const LIVE_MAX_ACTIVE = 256;

export function configuredNumber(value, fallback) {
	if (value == null || value === "") return fallback;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}
export function configuredBoundedInteger(value, fallback, { name, min, max }) {
	if (value == null || value === "") return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
		throw new RangeError(
			`${name} must be an integer from ${min} through ${max}`,
		);
	return parsed;
}
export function resolveAdmissionLimits(
	options = {},
	env = options.env || process.env,
) {
	const maxActive = Math.max(
		1,
		Math.floor(configuredNumber(options.maxActive ?? env.GUARD_MAX_ACTIVE, 4)),
	);
	const maxQueue = Math.max(
		0,
		Math.floor(configuredNumber(options.maxQueue ?? env.GUARD_MAX_QUEUE, 500)),
	);
	const bounded = (key, name, fallback, min, max) =>
		configuredBoundedInteger(options[key] ?? env[name], fallback, {
			name,
			min,
			max,
		});
	const maxBodyReaders = bounded(
		"maxBodyReaders",
		"GUARD_MAX_BODY_READERS",
		Math.min(256, Math.max(8, maxActive * 2)),
		1,
		256,
	);
	const maxRecoveryWaits = bounded(
		"maxRecoveryWaits",
		"GUARD_MAX_RECOVERY_WAITS",
		maxActive,
		1,
		1000000,
	);
	const maxRequestBodyBytes = bounded(
		"maxRequestBodyBytes",
		"GUARD_MAX_REQUEST_BODY_BYTES",
		32 * 1024 * 1024,
		1024,
		32 * 1024 * 1024,
	);
	const maxBufferedRequestBodyBytes = bounded(
		"maxBufferedRequestBodyBytes",
		"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES",
		256 * 1024 * 1024,
		1024,
		256 * 1024 * 1024,
	);
	if (maxBufferedRequestBodyBytes < 2 * maxRequestBodyBytes)
		throw new RangeError(
			"GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES must be at least twice GUARD_MAX_REQUEST_BODY_BYTES",
		);
	const maxActiveFile = options.maxActiveFile ?? env.GUARD_MAX_ACTIVE_FILE;
	return {
		maxActive,
		...(maxActiveFile
			? {
					maxActiveFile,
					maxActiveCeiling: Math.max(maxActive, LIVE_MAX_ACTIVE),
				}
			: {}),
		maxQueue,
		maxBodyReaders,
		maxRecoveryWaits,
		maxBufferedRequestBodyBytes,
	};
}

/**
 * Keep a running guard's permit limit equal to the integer in
 * `limits.maxActiveFile`, so it can be retuned without a restart. No file means
 * the configured limit; an unreadable or invalid one keeps the current limit.
 * Returns a function that stops following.
 */
export function followMaxActiveFile(
	limits,
	{ setMaxActive, log, intervalMs = 2000 },
) {
	const file = limits.maxActiveFile;
	if (!file) return () => {};
	let current = limits.maxActive;
	const apply = () => {
		let next = limits.maxActive;
		try {
			const text = readFileSync(file, "utf8").trim();
			next = /^\d{1,7}$/.test(text) ? Number(text) : 0;
		} catch (error) {
			if (error.code !== "ENOENT") next = 0;
		}
		if (next < 1 || next > limits.maxActiveCeiling) {
			log("guard_max_active_rejected", {
				maxActive: current,
				allowed: `1-${limits.maxActiveCeiling}`,
			});
			return;
		}
		if (next === current) return;
		log("guard_max_active_changed", { from: current, to: next });
		current = next;
		setMaxActive(next);
	};
	apply();
	// Polling sees a file created, replaced or removed after this point.
	watchFile(file, { interval: intervalMs, persistent: false }, apply);
	return () => unwatchFile(file, apply);
}
