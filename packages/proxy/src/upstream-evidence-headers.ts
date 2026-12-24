const UPSTREAM_EVIDENCE_HEADER_NAMES = new Set([
	"retry-after",
	"x-should-retry",
	"request-id",
	"cf-ray",
	"content-type",
]);
const UPSTREAM_EVIDENCE_HEADER_PREFIXES = [
	"anthropic-ratelimit-",
	"x-ratelimit-",
] as const;
const UPSTREAM_EVIDENCE_SENSITIVE_HEADER_PARTS = [
	"authorization",
	"cookie",
	"token",
	"secret",
	"key",
	"credential",
	"session",
	"password",
] as const;

/** True for an upstream response header safe to keep as failure evidence. */
export function isUpstreamEvidenceHeader(name: string): boolean {
	if (
		UPSTREAM_EVIDENCE_SENSITIVE_HEADER_PARTS.some((part) => name.includes(part))
	) {
		return false;
	}
	return (
		UPSTREAM_EVIDENCE_HEADER_NAMES.has(name) ||
		UPSTREAM_EVIDENCE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
	);
}
