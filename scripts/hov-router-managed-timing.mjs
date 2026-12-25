// Copied beside immutable managed guard/runner artifacts. No workspace imports.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
export const MANAGED_TIMING_VERSION = "v1";
export const MANAGED_TIMING_HEADER = "x-hov-router-managed-timing";
export const CLIENT_TIMEOUT_HEADER = "x-hov-router-timeout-ms";
export const DEFAULT_ACCEPTED_CAP_MS = 1_470_000;
export const DEFAULT_CLEANUP_RESERVE_MS = 30_000;
const DOMAIN = "hov-router/managed-timing/v1";
const NS_PER_MS = 1_000_000n;
// Cache /proc/uptime for 2ms (1/5 of its 10ms kernel tick quantum) so hot-path
// callers within the same request/burst avoid repeated readFileSync syscalls.
// verifyManagedTiming retries with an uncached read if acceptedAtMonoNs is
// ahead of a cached value across a 10ms cross-process tick boundary.
const UPTIME_CACHE_TTL_NS = 2_000_000n;
const CLAIM_PERIODIC_SWEEP_INTERVAL = 256;
const UPTIME_PATTERN = /^(\d+)\.(\d{2})$/;
const BOOT_ID_PATTERN = /^[0-9a-f-]{36}$/;
const REQUESTED_CAP_PATTERN = /^[1-9]\d{0,6}$/;
const UINT_NS_PATTERN = /^(0|[1-9]\d{0,18})$/;
const HEX32_PATTERN = /^[0-9a-f]{32}$/;
const HEX40_PATTERN = /^[0-9a-f]{40}$/;
const UUID_V4_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const METHOD_PATTERN = /^[A-Z]{3,10}$/;
const CRLF_PATTERN = /[\r\n]/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
let boot;
let hasCachedUptime = false;
let cachedUptimeNs = 0n;
let cachedUptimeHrNs = 0n;
const claimStates = new WeakMap();

function readProcUptimeNs(hrNow) {
	const raw = readFileSync("/proc/uptime", "utf8");
	const space = raw.indexOf(" ");
	const value = space === -1 ? raw : raw.slice(0, space);
	const match = UPTIME_PATTERN.exec(value);
	if (!match) throw new Error("managed timing requires Linux boot-time clock");
	const ns = BigInt(match[1]) * 1_000_000_000n + BigInt(match[2]) * 10_000_000n;
	cachedUptimeNs = ns;
	cachedUptimeHrNs = hrNow;
	hasCachedUptime = true;
	return ns;
}
// Bun 1.4.2 hrtime is process-relative, unlike Node. /proc/uptime is the
// Linux CLOCK_BOOTTIME value shared by both runtimes, published at 10 ms
// precision. Budgets deliberately use that declared precision, not wall time.
export function monotonicNowNs() {
	const hrNow = process.hrtime.bigint();
	if (hasCachedUptime) {
		const elapsed = hrNow - cachedUptimeHrNs;
		if (elapsed >= 0n && elapsed < UPTIME_CACHE_TTL_NS) {
			return cachedUptimeNs;
		}
	}
	return readProcUptimeNs(hrNow);
}
export function bootIdentity() {
	boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	if (!BOOT_ID_PATTERN.test(boot))
		throw new Error("managed timing requires Linux boot identity");
	return boot;
}
export function retirementBudgetMs(appDrainMs) {
	if (
		!Number.isSafeInteger(appDrainMs) ||
		appDrainMs < 0 ||
		appDrainMs > 2_147_403_647
	)
		throw new RangeError("invalid application drain budget");
	return appDrainMs + 15_000 + 5_000;
}
export function createAcceptedTiming(
	acceptedAt,
	requested,
	policyCapMs = DEFAULT_ACCEPTED_CAP_MS,
	responseStartMs = 600_000,
) {
	if (
		typeof acceptedAt !== "bigint" ||
		acceptedAt < 0n ||
		!Number.isSafeInteger(policyCapMs) ||
		policyCapMs < 1 ||
		policyCapMs > DEFAULT_ACCEPTED_CAP_MS
	)
		throw new RangeError("invalid accepted timing policy");
	let effectiveCapMs = policyCapMs;
	if (typeof requested === "string" && REQUESTED_CAP_PATTERN.test(requested))
		effectiveCapMs = Math.min(effectiveCapMs, Number(requested));
	const cleanupReserveMs = Math.min(
		DEFAULT_CLEANUP_RESERVE_MS,
		Math.floor(effectiveCapMs / 5),
	);
	const cleanup = acceptedAt + BigInt(effectiveCapMs) * NS_PER_MS;
	const work = cleanup - BigInt(cleanupReserveMs) * NS_PER_MS;
	return {
		acceptedAtMonoNs: String(acceptedAt),
		preResponseDeadlineMonoNs: String(
			acceptedAt +
				BigInt(Math.min(responseStartMs, effectiveCapMs - cleanupReserveMs)) *
					NS_PER_MS,
		),
		workDeadlineMonoNs: String(work),
		cleanupDeadlineMonoNs: String(cleanup),
		effectiveCapMs,
		cleanupReserveMs,
	};
}
function canonicalTiming(timing) {
	if (!timing || typeof timing !== "object") return false;
	let keyCount = 0;
	for (const key in timing) {
		if (!Object.hasOwn(timing, key)) continue;
		keyCount += 1;
		if (keyCount > 6) return false;
	}
	if (
		keyCount !== 6 ||
		!Object.hasOwn(timing, "acceptedAtMonoNs") ||
		!Object.hasOwn(timing, "preResponseDeadlineMonoNs") ||
		!Object.hasOwn(timing, "workDeadlineMonoNs") ||
		!Object.hasOwn(timing, "cleanupDeadlineMonoNs") ||
		!Object.hasOwn(timing, "effectiveCapMs") ||
		!Object.hasOwn(timing, "cleanupReserveMs")
	) {
		return false;
	}
	if (
		typeof timing.acceptedAtMonoNs !== "string" ||
		typeof timing.preResponseDeadlineMonoNs !== "string" ||
		typeof timing.workDeadlineMonoNs !== "string" ||
		typeof timing.cleanupDeadlineMonoNs !== "string" ||
		!UINT_NS_PATTERN.test(timing.acceptedAtMonoNs) ||
		!UINT_NS_PATTERN.test(timing.preResponseDeadlineMonoNs) ||
		!UINT_NS_PATTERN.test(timing.workDeadlineMonoNs) ||
		!UINT_NS_PATTERN.test(timing.cleanupDeadlineMonoNs)
	) {
		return false;
	}
	const a = BigInt(timing.acceptedAtMonoNs),
		h = BigInt(timing.preResponseDeadlineMonoNs),
		w = BigInt(timing.workDeadlineMonoNs),
		c = BigInt(timing.cleanupDeadlineMonoNs);
	return (
		Number.isSafeInteger(timing.effectiveCapMs) &&
		timing.effectiveCapMs >= 1 &&
		timing.effectiveCapMs <= DEFAULT_ACCEPTED_CAP_MS &&
		timing.cleanupReserveMs ===
			Math.min(30_000, Math.floor(timing.effectiveCapMs / 5)) &&
		c === a + BigInt(timing.effectiveCapMs) * NS_PER_MS &&
		w === c - BigInt(timing.cleanupReserveMs) * NS_PER_MS &&
		a < h &&
		h <= w &&
		h <= a + 600_000n * NS_PER_MS
	);
}
function validBinding(b) {
	return (
		Boolean(b) &&
		typeof b.bootId === "string" &&
		BOOT_ID_PATTERN.test(b.bootId) &&
		typeof b.ingressNonce === "string" &&
		HEX32_PATTERN.test(b.ingressNonce) &&
		typeof b.candidateNonce === "string" &&
		HEX32_PATTERN.test(b.candidateNonce) &&
		typeof b.backendSourceSha === "string" &&
		HEX40_PATTERN.test(b.backendSourceSha) &&
		typeof b.requestId === "string" &&
		UUID_V4_PATTERN.test(b.requestId) &&
		Number.isSafeInteger(b.generation) &&
		b.generation > 0 &&
		Number.isSafeInteger(b.attemptOrdinal) &&
		b.attemptOrdinal > 0 &&
		b.attemptOrdinal <= 1_000_000 &&
		typeof b.method === "string" &&
		METHOD_PATTERN.test(b.method) &&
		typeof b.path === "string" &&
		b.path.startsWith("/") &&
		b.path.length <= 2048 &&
		!CRLF_PATTERN.test(b.path)
	);
}
function payload(t, b) {
	return [
		MANAGED_TIMING_VERSION,
		"linux-boottime-10ms",
		b.bootId,
		b.ingressNonce,
		b.candidateNonce,
		b.generation,
		b.backendSourceSha,
		b.requestId,
		b.attemptOrdinal,
		b.method,
		b.path,
		t.acceptedAtMonoNs,
		t.preResponseDeadlineMonoNs,
		t.workDeadlineMonoNs,
		t.cleanupDeadlineMonoNs,
		t.effectiveCapMs,
		t.cleanupReserveMs,
	];
}
export function signManagedTiming(t, b, secret) {
	if (!canonicalTiming(t) || !validBinding(b) || secret?.byteLength !== 32)
		throw new Error("invalid managed timing envelope");
	const encoded = Buffer.from(JSON.stringify(payload(t, b))).toString(
		"base64url",
	);
	const signature = createHmac("sha256", secret)
		.update(`${DOMAIN}\n${encoded}`)
		.digest("base64url");
	return `${encoded}.${signature}`;
}
export function verifyManagedTiming(envelope, b, secret, now) {
	const explicitNow = now !== undefined;
	let currentNow = explicitNow ? now : monotonicNowNs();
	if (
		typeof envelope !== "string" ||
		envelope.length > 4096 ||
		!validBinding(b) ||
		secret?.byteLength !== 32
	)
		return null;
	try {
		const dot = envelope.indexOf(".");
		if (dot <= 0 || envelope.indexOf(".", dot + 1) !== -1) return null;
		const encoded = envelope.slice(0, dot);
		const signature = envelope.slice(dot + 1);
		if (!BASE64URL_PATTERN.test(encoded) || !SIGNATURE_PATTERN.test(signature))
			return null;
		const decoded = Buffer.from(encoded, "base64url");
		if (decoded.toString("base64url") !== encoded) return null;
		const actual = Buffer.from(signature, "base64url"),
			expected = createHmac("sha256", secret)
				.update(`${DOMAIN}\n${encoded}`)
				.digest();
		if (
			actual.length !== 32 ||
			actual.toString("base64url") !== signature ||
			!timingSafeEqual(actual, expected)
		)
			return null;
		const parts = JSON.parse(decoded.toString());
		if (!Array.isArray(parts) || parts.length !== 17) return null;
		if (
			parts[0] !== MANAGED_TIMING_VERSION ||
			parts[1] !== "linux-boottime-10ms" ||
			parts[2] !== b.bootId ||
			parts[3] !== b.ingressNonce ||
			parts[4] !== b.candidateNonce ||
			parts[5] !== b.generation ||
			parts[6] !== b.backendSourceSha ||
			parts[7] !== b.requestId ||
			parts[8] !== b.attemptOrdinal ||
			parts[9] !== b.method ||
			parts[10] !== b.path
		)
			return null;
		const t = {
			acceptedAtMonoNs: parts[11],
			preResponseDeadlineMonoNs: parts[12],
			workDeadlineMonoNs: parts[13],
			cleanupDeadlineMonoNs: parts[14],
			effectiveCapMs: parts[15],
			cleanupReserveMs: parts[16],
		};
		if (!canonicalTiming(t)) return null;
		const acceptedAt = BigInt(t.acceptedAtMonoNs);
		const workDeadline = BigInt(t.workDeadlineMonoNs);
		if (!explicitNow && acceptedAt > currentNow) {
			currentNow = readProcUptimeNs(process.hrtime.bigint());
		}
		if (acceptedAt > currentNow || workDeadline <= currentNow) return null;
		return t;
	} catch {
		return null;
	}
}
function sweepExpiredClaims(claims, now) {
	let minDeadline = null;
	for (const [entryKey, deadline] of claims) {
		if (deadline <= now) {
			claims.delete(entryKey);
		} else if (minDeadline === null || deadline < minDeadline) {
			minDeadline = deadline;
		}
	}
	return minDeadline;
}
export function claimManagedTiming(
	claims,
	t,
	b,
	now = monotonicNowNs(),
	limit = 4096,
) {
	if (
		!canonicalTiming(t) ||
		!validBinding(b) ||
		now >= BigInt(t.workDeadlineMonoNs)
	)
		return false;
	let state = claimStates.get(claims);
	if (!state) {
		state = {
			minDeadline: claims.size > 0 ? sweepExpiredClaims(claims, now) : null,
			trackedSize: claims.size,
			insertsSinceSweep: 0,
		};
		claimStates.set(claims, state);
	} else if (state.trackedSize !== claims.size) {
		state.minDeadline = sweepExpiredClaims(claims, now);
		state.trackedSize = claims.size;
		state.insertsSinceSweep = 0;
	}
	const key = `${b.generation}:${b.requestId}:${b.attemptOrdinal}`;
	const existingDeadline = claims.get(key);
	if (existingDeadline !== undefined) {
		if (existingDeadline > now) return false;
		claims.delete(key);
		state.trackedSize = claims.size;
		if (state.minDeadline === existingDeadline) {
			state.minDeadline = null;
		}
	}
	if (claims.size >= limit) {
		if (state.minDeadline === null || state.minDeadline <= now) {
			state.minDeadline = sweepExpiredClaims(claims, now);
			state.trackedSize = claims.size;
			state.insertsSinceSweep = 0;
		}
		if (claims.size >= limit) return false;
	} else if (
		state.minDeadline !== null &&
		state.minDeadline <= now &&
		state.insertsSinceSweep >= CLAIM_PERIODIC_SWEEP_INTERVAL
	) {
		state.minDeadline = sweepExpiredClaims(claims, now);
		state.trackedSize = claims.size;
		state.insertsSinceSweep = 0;
	}
	const cleanupDeadline = BigInt(t.cleanupDeadlineMonoNs);
	claims.set(key, cleanupDeadline);
	state.trackedSize = claims.size;
	if (state.minDeadline === null || cleanupDeadline < state.minDeadline) {
		state.minDeadline = cleanupDeadline;
	}
	state.insertsSinceSweep += 1;
	return true;
}
export function managedTimingBinding(envelope) {
	// Untrusted lookup only. The full envelope must still authenticate against
	// configured generation/nonce/source before any work or duplicate claim.
	try {
		if (typeof envelope !== "string" || envelope.length > 4096) return {};
		const p = JSON.parse(
			Buffer.from(envelope.split(".")[0], "base64url").toString(),
		);
		return { requestId: p[7], attemptOrdinal: p[8], ingressNonce: p[3] };
	} catch {
		return {};
	}
}

const requestTimings = new WeakMap();
export function bindManagedRequest(request, timing, abort) {
	requestTimings.set(request, { timing, abort, recorders: new Set() });
}
export function inheritManagedRequest(original, derived) {
	const state = requestTimings.get(original);
	if (state) requestTimings.set(derived, state);
}
export function managedRemainingMs(request) {
	const state = requestTimings.get(request);
	return state
		? Math.max(
				0,
				Number(BigInt(state.timing.workDeadlineMonoNs) - monotonicNowNs()) /
					1_000_000 -
					10,
			)
		: null;
}
export function registerManagedTerminal(request, recorder) {
	const state = requestTimings.get(request);
	if (!state) return;
	state.recorders.add(recorder);
	if (state.published) {
		try {
			recorder("accepted_request_deadline");
		} catch {
			/* preserve selected terminal */
		}
	}
}
export function publishManagedTerminal(request) {
	const state = requestTimings.get(request);
	if (!state || state.published) return;
	state.published = true;
	for (const recorder of state.recorders) {
		try {
			recorder("accepted_request_deadline");
		} catch {
			/* observation cannot block owned abort */
		}
	}
}

export function assertManagedWorkAvailable(request, now) {
	const state = requestTimings.get(request);
	if (!state) return;
	now ??= monotonicNowNs();
	if (now < BigInt(state.timing.workDeadlineMonoNs) - 10_000_000n) return;
	publishManagedTerminal(request);
	const error = Object.assign(new Error("Accepted request deadline expired"), {
		code: "ACCEPTED_REQUEST_DEADLINE",
	});
	state.abort?.(error);
	throw error;
}
