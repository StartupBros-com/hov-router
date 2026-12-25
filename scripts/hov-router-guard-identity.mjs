import { createHash, createHmac } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
const GUARD_CORRELATION_VERSION = "v1";
const GUARD_CORRELATION_SIGNING_DOMAIN = "hov-router/guard-correlation/v1";
const MAX_GUARD_ATTEMPT_ORDINAL = 1_000_000;
const CANONICAL_UUID_V4_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_32_BYTE_BASE64URL = /^[A-Za-z0-9_-]{43}$/;
export function fileIdentity(path) {
	try {
		const actualPath = realpathSync(path);
		if (!statSync(actualPath).isFile()) return null;
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(64 * 1_024);
		const descriptor = openSync(actualPath, "r");
		try {
			while (true) {
				const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
				if (bytesRead === 0) break;
				hash.update(buffer.subarray(0, bytesRead));
			}
		} finally {
			closeSync(descriptor);
		}
		return {
			path: actualPath,
			sha256: hash.digest("hex"),
		};
	} catch {
		return null;
	}
}

export function processExecutableIdentity(pid, procRoot) {
	if (!Number.isSafeInteger(pid) || pid <= 1) return null;
	return fileIdentity(`${procRoot}/${pid}/exe`);
}

// Compiled /health uses Git's abbreviated SHA; GUARD_SOURCE_ID pins the full
// commit. This supplements the independently verified executable SHA256, PID,
// start time and listener ownership; it never replaces those identity checks.
export function matchesPinnedSourceId(reported, pinned) {
	if (typeof reported !== "string" || typeof pinned !== "string") return false;
	if (reported === pinned) return reported.length > 0;
	return (
		/^[0-9a-f]{40}$/.test(pinned) &&
		/^[0-9a-f]{7,40}$/.test(reported) &&
		pinned.startsWith(reported)
	);
}

export function decodeGuardCorrelationSecret(encoded) {
	if (
		typeof encoded !== "string" ||
		!CANONICAL_32_BYTE_BASE64URL.test(encoded)
	) {
		return null;
	}
	const decoded = Buffer.from(encoded, "base64url");
	if (decoded.byteLength !== 32 || decoded.toString("base64url") !== encoded) {
		return null;
	}
	return decoded;
}

export function createGuardCorrelationSigner(encodedSecret) {
	const secret = decodeGuardCorrelationSecret(encodedSecret);
	if (!secret) return () => null;
	return (requestId, attemptOrdinal) => {
		if (
			!CANONICAL_UUID_V4_PATTERN.test(requestId) ||
			!Number.isSafeInteger(attemptOrdinal) ||
			attemptOrdinal < 1 ||
			attemptOrdinal > MAX_GUARD_ATTEMPT_ORDINAL
		) {
			return null;
		}
		const signingInput = `${GUARD_CORRELATION_SIGNING_DOMAIN}\n${requestId}\n${attemptOrdinal}`;
		const signature = createHmac("sha256", secret)
			.update(signingInput, "utf8")
			.digest("base64url");
		return `${GUARD_CORRELATION_VERSION}.${requestId}.${attemptOrdinal}.${signature}`;
	};
}
