import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { Logger } from "@hov-router/logger";
import type { RequestMeta } from "@hov-router/types";
import { isKnownProvider } from "@hov-router/types";
import type { ForceRouteUnavailableReason } from "./handlers/account-selector";

const log = new Logger("RouterOTLP");
const MAX_PENDING = 256;
const MAX_BATCH = 32;
const EXPORT_TIMEOUT_MS = 1_000;
const pending: Array<{ port: number; span: WireSpan }> = [];
let pumping = false;
let dropped = 0;

export type TraceTerminal =
	| "completed"
	| "error"
	| "client_cancelled"
	| "unknown"
	| "headers";

// Exhaustive by type: only these values are ever exported.
const REFUSAL_REASONS: Record<ForceRouteUnavailableReason, true> = {
	account_capacity_exhausted: true,
	catalog_role_mismatch: true,
	catalog_role_unavailable: true,
	conflicting_force_route: true,
	helper_admission_unavailable: true,
	lookup_failed: true,
	model_capacity_exhausted: true,
	model_mapping_mismatch: true,
	not_found: true,
	paused: true,
	provider_excluded: true,
	provider_mismatch: true,
	rate_limited_or_unavailable: true,
};

type Attribute = {
	key: string;
	value:
		| { intValue: string }
		| { stringValue: string }
		| { boolValue: boolean };
};

interface WireSpan {
	name: "hov.router.request" | "hov.router.attempt";
	kind: 2 | 3;
	traceId: string;
	spanId: string;
	parentSpanId: string;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: Attribute[];
}

function noteDropped(count: number) {
	const previous = dropped;
	dropped += count;
	if (
		previous === 0 ||
		Math.floor(Math.log2(previous)) !== Math.floor(Math.log2(dropped))
	) {
		try {
			log.warn("Router trace spans dropped", { dropped });
		} catch {
			// Export and its diagnostics are best effort.
		}
	}
}

// Count only explicitly accepted spans. Never log receiver text or retry a partial batch.
export function rejectedSpans(body: string, count: number): number {
	try {
		const ack = JSON.parse(body);
		if (!ack || typeof ack !== "object" || Array.isArray(ack)) return count;
		if (!("partialSuccess" in ack)) return 0;
		const partial = ack.partialSuccess;
		if (!partial || typeof partial !== "object" || Array.isArray(partial))
			return count;
		if (!("rejectedSpans" in partial)) return 0;
		const n = partial.rejectedSpans;
		if (typeof n !== "number" && !(typeof n === "string" && /^[0-9]+$/.test(n)))
			return count;
		return Number.isInteger(Number(n)) && Number(n) >= 0
			? Math.min(count, Number(n))
			: count;
	} catch {
		return count;
	}
}

function send(port: number, spans: WireSpan[]): Promise<number> {
	return new Promise((resolve) => {
		const body = JSON.stringify({
			resourceSpans: [
				{ scopeSpans: [{ scope: { name: "hov.router" }, spans }] },
			],
		});
		// A literal socket destination: no DNS, environment proxies, or redirects.
		const req = request(
			{
				hostname: "127.0.0.1",
				port,
				path: "/v1/traces",
				method: "POST",
				agent: false,
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
				},
			},
			(res) => {
				if (res.statusCode !== 200) {
					resolve(spans.length);
					res.destroy();
					return;
				}
				let ack = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					if (ack.length + chunk.length > 4096) {
						resolve(spans.length);
						res.destroy();
					} else ack += chunk;
				});
				res.once("error", () => resolve(spans.length));
				res.once("end", () => resolve(rejectedSpans(ack, spans.length)));
			},
		);
		const timer = setTimeout(() => {
			resolve(spans.length);
			req.destroy();
		}, EXPORT_TIMEOUT_MS);
		req.once("error", () => resolve(spans.length));
		req.once("close", () => {
			clearTimeout(timer);
			resolve(spans.length);
		});
		req.end(body);
	});
}

async function pump() {
	try {
		while (pending.length > 0) {
			const port = pending[0].port;
			const spans: WireSpan[] = [];
			while (spans.length < MAX_BATCH && pending[0]?.port === port) {
				const entry = pending.shift();
				if (entry) spans.push(entry.span);
			}
			try {
				const lost = await send(port, spans);
				if (lost) noteDropped(lost);
			} catch {
				noteDropped(spans.length);
			}
		}
	} finally {
		pumping = false;
	}
}

function enqueue(port: number, span: WireSpan) {
	if (pending.length >= MAX_PENDING) {
		noteDropped(1);
		return;
	}
	pending.push({ port, span });
	if (!pumping) {
		pumping = true;
		setImmediate(() => void pump());
	}
}

function idIsValid(id: string | undefined, length: number): id is string {
	return id?.length === length && /^[0-9a-f]+$/.test(id) && /[^0]/.test(id);
}

function makeSpan(
	port: number,
	traceId: string,
	parentSpanId: string,
	name: WireSpan["name"],
	now: () => bigint,
	privateAttemptId?: string,
	advisorRetryOf?: string,
) {
	let spanId = privateAttemptId;
	while (!idIsValid(spanId, 16)) spanId = randomBytes(8).toString("hex");
	const start = now();
	let ended = false;
	let stream = false;
	let refusalReason: ForceRouteUnavailableReason | undefined;
	return {
		spanId,
		markStream() {
			stream = true;
		},
		markRefusal(reason: ForceRouteUnavailableReason) {
			if (Object.hasOwn(REFUSAL_REASONS, reason)) refusalReason = reason;
		},
		end(
			terminal: TraceTerminal,
			status?: number,
			provider?: string,
			ordinal?: number,
		) {
			if (ended) return;
			ended = true;
			try {
				const attributes: Attribute[] = [
					{ key: "hov.schema", value: { intValue: "1" } },
					{ key: "hov.terminal", value: { stringValue: terminal } },
				];
				if (
					status !== undefined &&
					Number.isInteger(status) &&
					status >= 100 &&
					status <= 599
				)
					attributes.push({
						key: "http.response.status_code",
						value: { intValue: String(status) },
					});
				if (provider && isKnownProvider(provider))
					attributes.push({
						key: "hov.provider",
						value: { stringValue: provider },
					});
				if (ordinal !== undefined)
					attributes.push({
						key: "hov.attempt",
						value: { intValue: String(ordinal) },
					});
				if (stream)
					attributes.push({ key: "hov.stream", value: { boolValue: true } });
				if (refusalReason)
					attributes.push({
						key: "hov.refusal_reason",
						value: { stringValue: refusalReason },
					});
				if (advisorRetryOf)
					attributes.push({
						key: "hov.advisor_retry_of",
						value: { stringValue: advisorRetryOf },
					});
				enqueue(port, {
					name,
					kind: name === "hov.router.request" ? 2 : 3,
					traceId,
					spanId,
					parentSpanId,
					startTimeUnixNano: String(start),
					endTimeUnixNano: String(now()),
					attributes,
				});
			} catch {
				noteDropped(1);
			}
		},
	};
}

export function startRouterTrace(headers: Headers, clientSignal: AbortSignal) {
	const endpoint = process.env.HOV_ROUTER_OTLP_TRACES_ENDPOINT;
	if (!endpoint) return;
	try {
		const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1\/traces$/.exec(
			endpoint,
		);
		if (!match || match[0] !== endpoint) return;
		const port = Number(match[1]);
		if (port > 65535) return;
		const parent = headers.get("traceparent");
		// Limit parsing work and reject multiple headers joined by Headers.get().
		if (
			!parent ||
			parent.length < 55 ||
			parent.length > 512 ||
			/[,\s]/.test(parent)
		)
			return;
		const [version, traceId, parentSpanId, flags] = parent
			.slice(0, 55)
			.split("-");
		if (
			!/^[0-9a-f]{2}$/.test(version) ||
			version === "ff" ||
			(parent.length > 55 &&
				(version === "00" || parent[55] !== "-" || parent.length === 56)) ||
			!idIsValid(traceId, 32) ||
			!idIsValid(parentSpanId, 16) ||
			!flags ||
			!/^[0-9a-f]{2}$/.test(flags) ||
			!(Number.parseInt(flags, 16) & 1)
		)
			return;
		const wallStart = BigInt(Date.now()) * 1_000_000n;
		const monotonicStart = performance.now();
		const now = () =>
			wallStart +
			BigInt(Math.floor((performance.now() - monotonicStart) * 1_000_000));
		const ingress = makeSpan(
			port,
			traceId,
			parentSpanId,
			"hov.router.request",
			now,
		);
		// Join only the actual rejected response, never the last attempt on a session.
		const rejections = new WeakMap<Response, string>();
		let ordinal = 0;
		return {
			lifecycleStarted: false,
			identity: { traceId, spanId: ingress.spanId, parentSpanId },
			end: ingress.end,
			markStream: ingress.markStream,
			markRefusal: ingress.markRefusal,
			startAttempt(
				provider?: string,
				privateAttemptId?: string,
				advisorRejection?: Response,
			) {
				try {
					const attemptOrdinal = ++ordinal;
					const attempt = makeSpan(
						port,
						traceId,
						ingress.spanId,
						"hov.router.attempt",
						now,
						privateAttemptId,
						advisorRejection && rejections.get(advisorRejection),
					);
					return (response?: Response, aborted = false) => {
						if (response?.status === 400)
							rejections.set(response, attempt.spanId);
						attempt.end(
							response
								? "headers"
								: clientSignal.aborted
									? "client_cancelled"
									: aborted
										? "unknown"
										: "error",
							response?.status,
							provider,
							attemptOrdinal,
						);
					};
				} catch {
					noteDropped(1);
				}
			},
		};
	} catch {
		noteDropped(1);
	}
}

export type RouterTrace = NonNullable<ReturnType<typeof startRouterTrace>>;
export const routerTraces = new WeakMap<RequestMeta, RouterTrace>();
