/**
 * A Responses client that names no output limit (Codex CLI never does) still
 * gets `max_tokens` from the adapter, so that admission has a number to
 * reserve. What the upstream is sent is decided here, per provider.
 */
import {
	attachRequestBodyMetadata,
	getRequestBodyMetadata,
} from "@hov-router/core";
import { PROVIDER_NAMES } from "@hov-router/types";

/** `max_tokens` is optional to these, so no limit is sent at all. */
const OPENAI_SHAPED_PROVIDERS = new Set<string>([
	PROVIDER_NAMES.OPENAI_COMPATIBLE,
	PROVIDER_NAMES.XAI,
	PROVIDER_NAMES.KILO,
	PROVIDER_NAMES.QWEN,
	PROVIDER_NAMES.CODEX,
]);
/** Anthropic-shaped upstreams require a limit. */
const ANTHROPIC_SHAPED_LIMIT = 32_000;

type Body = Record<string, unknown> & {
	__hov_router_codex_passthrough?: { output_limit_unset?: unknown };
};

function namesNoLimit(body: Body | null | undefined): boolean {
	return body?.__hov_router_codex_passthrough?.output_limit_unset === true;
}

/** A bounded route profile's cap is a limit the operator set, so it applies. */
export function setProfileOutputLimit(body: Body, profileLimit: number): void {
	if (!namesNoLimit(body)) return;
	body.max_tokens = profileLimit;
	delete body.__hov_router_codex_passthrough?.output_limit_unset;
}

/** Call only for a request the Responses adapter itself built. */
export async function withResponsesOutputLimit(
	request: Request,
	providerName: string,
): Promise<Request> {
	const meta = getRequestBodyMetadata(request);
	const parsed = (meta?.parsed ??
		JSON.parse(meta?.text ?? (await request.clone().text()))) as Body;
	if (!namesNoLimit(parsed)) return request;

	const { max_tokens: _reserved, ...body } = parsed;
	if (!OPENAI_SHAPED_PROVIDERS.has(providerName)) {
		body.max_tokens = ANTHROPIC_SHAPED_LIMIT;
	}
	const text = JSON.stringify(body);
	const headers = new Headers(request.headers);
	headers.delete("content-length");
	return attachRequestBodyMetadata(
		new Request(request.url, {
			method: request.method,
			headers,
			body: text,
			signal: request.signal,
		}),
		{ text, parsed: body, parsedMutable: false },
	);
}
