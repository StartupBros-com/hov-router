// Stable configuration shared by the owner and versioned serving handlers.
import { readFileSync, statSync } from "node:fs";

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
const boundedLimit = (options, env) => (key, name, fallback, min, max) =>
	configuredBoundedInteger(options[key] ?? env[name], fallback, {
		name,
		min,
		max,
	});

// The permit limit and the two limits sized from it unless they are set.
function permitLimits(options, env, maxActive) {
	const bounded = boundedLimit(options, env);
	return {
		maxActive,
		maxBodyReaders: bounded(
			"maxBodyReaders",
			"GUARD_MAX_BODY_READERS",
			Math.min(256, Math.max(8, maxActive * 2)),
			1,
			256,
		),
		maxRecoveryWaits: bounded(
			"maxRecoveryWaits",
			"GUARD_MAX_RECOVERY_WAITS",
			maxActive,
			1,
			1000000,
		),
	};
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
	const bounded = boundedLimit(options, env);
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
		...permitLimits(options, env, maxActive),
		...(maxActiveFile
			? {
					maxActiveFile,
					ceiling: permitLimits(
						options,
						env,
						Math.max(maxActive, LIVE_MAX_ACTIVE),
					),
				}
			: {}),
		maxQueue,
		maxBufferedRequestBodyBytes,
	};
}

/**
 * Keep a running guard's limits at what a restart with GUARD_MAX_ACTIVE set to
 * the integer in GUARD_MAX_ACTIVE_FILE would give. No file means the configured
 * limit; an unreadable or invalid one keeps the current limit. Returns a
 * function that stops following.
 */
export function followMaxActiveFile(
	options,
	env,
	{ setLimits, log, intervalMs = 2000 },
) {
	const configured = resolveAdmissionLimits(options, env);
	const file = configured.maxActiveFile;
	if (!file) return () => {};
	const max = configured.ceiling.maxActive;
	let current = configured.maxActive;
	let refused = null;
	const read = () => {
		// Reading a pipe would block the guard.
		if (!statSync(file).isFile()) throw new Error("not a regular file");
		const text = readFileSync(file, "utf8").trim();
		const next = /^\d{1,7}$/.test(text) ? Number(text) : 0;
		if (next < 1 || next > max)
			throw new Error(`not an integer from 1 through ${max}`);
		return next;
	};
	const apply = () => {
		let next = configured.maxActive;
		try {
			next = read();
		} catch (error) {
			if (error.code !== "ENOENT") {
				const reason = error.code ?? error.message;
				if (reason !== refused)
					log("guard_max_active_rejected", { maxActive: current, reason });
				refused = reason;
				return;
			}
		}
		refused = null;
		if (next === current) return;
		const limits = permitLimits(options, env, next);
		log("guard_max_active_changed", { from: current, ...limits });
		current = next;
		setLimits(limits);
	};
	apply();
	const timer = setInterval(apply, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}
