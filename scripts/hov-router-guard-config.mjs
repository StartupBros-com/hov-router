// Stable configuration shared by the owner and versioned serving handlers.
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
	return {
		maxActive,
		maxQueue,
		maxBodyReaders,
		maxRecoveryWaits,
		maxBufferedRequestBodyBytes,
	};
}
