import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Config } from "@hov-router/config";
import type {
	DatabaseOperations,
	MemberNoticeAttemptResult,
	MemberNoticeKind,
	MemberNoticeRow,
} from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import type { MemberNoticeState } from "@hov-router/types";
import { latestEarlyWeeklyReset } from "./early-weekly-reset";
import { ALERT_WEBHOOK_USER_AGENT } from "./incidents/discord";

export type MemberNoticeDestination =
	| { state: "on"; url: string; secret: string }
	| { state: Exclude<MemberNoticeState, "on">; url: null; secret: null };

/**
 * Where member notices go, if anywhere: BroBot's intake, which checks each
 * request's signature before it stores the event. Notices run only with an
 * https address and a signing secret; the address is checked first, so a
 * mistyped address is reported as that even before a secret is set. `url`
 * and `secret` are set only when the state is `on`.
 */
export function getMemberNoticeDestination(
	config: Config,
): MemberNoticeDestination {
	const address = config.getMemberNoticeWebhookUrl().trim();
	if (address === "") return { state: "off", url: null, secret: null };
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return { state: "invalid_address", url: null, secret: null };
	}
	if (url.protocol !== "https:") {
		return { state: "invalid_address", url: null, secret: null };
	}
	const secret = config.getMemberNoticeSigningSecret();
	if (secret.trim() === "") {
		return { state: "missing_secret", url: null, secret: null };
	}
	return { state: "on", url: address, secret };
}

const MEMBER_NOTICE_STARTUP_WARNINGS: Partial<
	Record<MemberNoticeState, string>
> = {
	invalid_address:
		"Member notices are off: the member notice address is not an https URL. Check MEMBER_NOTICE_WEBHOOK_URL or member_notice_webhook_url.",
	missing_secret:
		"Member notices are off: no signing secret is set. Set MEMBER_NOTICE_SIGNING_SECRET or member_notice_signing_secret to the value BroBot holds.",
};

/**
 * The one startup warning member notices log, when an address is set but
 * notices cannot run. It names neither the address nor the secret.
 */
export function memberNoticeStartupWarning(config: Config): string | null {
	return (
		MEMBER_NOTICE_STARTUP_WARNINGS[getMemberNoticeDestination(config).state] ??
		null
	);
}

/**
 * Member notices: account-free reset events for HoV members, sent to BroBot,
 * which reviews them and posts the member cards. An event is claimed when a
 * Codex reset wave arrives (KTD17), before a wave expires (KTD18), and when
 * several accounts' weekly limits reset early (KTD19). Each event is a claimed
 * row (KTD16) delivered under a lease (KTD20) by one pass a minute (KTD21).
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A wave is announced once no credit has joined it for this long. */
const GRANT_QUIET_MS = 30 * MINUTE_MS;
/** Waves whose newest credit is older than this are never announced. */
const GRANT_ELIGIBLE_MS = DAY_MS;
const GRANT_NOTICE_TTL_MS = DAY_MS;

const REMINDER_LEADS = [
	{ lead: "3d", ms: 3 * DAY_MS },
	{ lead: "1d", ms: DAY_MS },
] as const;
type ReminderLead = (typeof REMINDER_LEADS)[number]["lead"];
/** A reminder is claimed only this soon after its lead point, never late. */
const REMINDER_WINDOW_MS = 6 * HOUR_MS;

/** Early resets that arrived longer ago than this are ignored. */
const EARLY_OPENED_WITHIN_MS = 60 * MINUTE_MS;
/**
 * Readings must show the new window for this long. Around a reset the provider
 * can answer with the old window again (for up to 3 minutes in the readings of
 * October to December 2026), and a redemption can take a poll to be recorded.
 */
const EARLY_SETTLE_MS = 10 * MINUTE_MS;
/** A redemption this long before the old window's last reading can explain it. */
const EARLY_REDEMPTION_LAG_MS = HOUR_MS;
const EARLY_MIN_ACCOUNTS = 2;
const EARLY_REPEAT_MS = 6 * HOUR_MS;
const EARLY_NOTICE_TTL_MS = HOUR_MS;

const LEASE_MS = 60_000;
const SEND_TIMEOUT_MS = 10_000;
const BACKOFF_BASE_MS = MINUTE_MS;
const BACKOFF_CAP_MS = 30 * MINUTE_MS;
const DELIVERY_BATCH = 20;

/** The member-facing provider an event is about. */
type NoticeProvider = "codex" | "claude";

/** Account providers whose weekly rollovers count, by member-facing provider. */
const EARLY_RESET_PROVIDERS: ReadonlyMap<string, NoticeProvider> = new Map([
	["codex", "codex"],
	["anthropic", "claude"],
	["claude-oauth", "claude"],
]);

function utcMinute(ms: number): string {
	return `${new Date(ms).toISOString().slice(0, 16)}Z`;
}

/**
 * The body of one event, built when the notice is claimed and stored as the
 * row's content, so every retry sends the same bytes. The fields are BroBot's
 * contract (version 1) in a fixed order, and the only inputs are a key, a
 * kind, a provider, dates and a lead time (KTD15): an event can never carry an
 * account name, id, email or count.
 */
function memberNoticeEvent(event: {
	noticeKey: string;
	kind: MemberNoticeKind;
	provider: NoticeProvider;
	detectedAt: number;
	waveExpiresAt: number | null;
	lead: ReminderLead | null;
}): string {
	return JSON.stringify({
		version: 1,
		noticeKey: event.noticeKey,
		kind: event.kind,
		provider: event.provider,
		detectedAt: new Date(event.detectedAt).toISOString(),
		waveExpiresAt:
			event.waveExpiresAt === null
				? null
				: new Date(event.waveExpiresAt).toISOString(),
		lead: event.lead,
	});
}

/**
 * BroBot's v1 request signature: `v1=` and the hex HMAC-SHA256, under the
 * shared secret, of the method, path, millisecond timestamp, request id and
 * the body's SHA-256 hex, one per line. It must match
 * `generateRequestSignature` in BroBot's `packages/shared`, which the golden
 * vector in the tests pins.
 */
export function signMemberNoticeRequest(
	secret: string,
	request: {
		method: string;
		pathname: string;
		timestamp: number;
		requestId: string;
		body: string;
	},
): string {
	const bodyHash = createHash("sha256").update(request.body).digest("hex");
	const message = [
		request.method,
		request.pathname,
		String(request.timestamp),
		request.requestId,
		bodyHash,
	].join("\n");
	return `v1=${createHmac("sha256", secret).update(message).digest("hex")}`;
}

type NoticeStore = Pick<
	DatabaseOperations,
	| "getMemberNoticesRepository"
	| "getCodexResetCreditsRepository"
	| "getCodexResetRedemptionsRepository"
	| "getUsageHistoryRepository"
>;

/**
 * Claim every notice that is due at `now`. Returns the keys this call
 * claimed; a key another pass or process already claimed is not returned.
 */
export async function detectMemberNotices(
	dbOps: NoticeStore,
	now: number,
): Promise<string[]> {
	const notices = dbOps.getMemberNoticesRepository();
	const claimed: string[] = [];
	const claim = async (input: Parameters<typeof notices.claim>[0]) => {
		if (await notices.claim(input)) claimed.push(input.noticeKey);
	};

	const waves = await dbOps
		.getCodexResetCreditsRepository()
		.listWaveSummaries(now - GRANT_ELIGIBLE_MS, now);
	for (const wave of waves) {
		const sinceNewest = now - wave.newestFirstSeenAt;
		if (
			wave.hasNonBaseline &&
			sinceNewest >= GRANT_QUIET_MS &&
			sinceNewest < GRANT_ELIGIBLE_MS
		) {
			const noticeKey = `grant:${wave.waveId}`;
			await claim({
				noticeKey,
				kind: "grant",
				provider: "codex",
				content: memberNoticeEvent({
					noticeKey,
					kind: "grant",
					provider: "codex",
					detectedAt: now,
					waveExpiresAt: wave.expiresAt,
					lead: null,
				}),
				claimedAt: now,
				expiresAt: now + GRANT_NOTICE_TTL_MS,
			});
		}
		if (wave.expiresAt === null) continue;
		for (const { lead, ms } of REMINDER_LEADS) {
			const from = wave.expiresAt - ms;
			if (now < from || now >= from + REMINDER_WINDOW_MS) continue;
			const noticeKey = `remind:${wave.waveId}:${lead}`;
			await claim({
				noticeKey,
				kind: "reminder",
				provider: "codex",
				content: memberNoticeEvent({
					noticeKey,
					kind: "reminder",
					provider: "codex",
					detectedAt: now,
					waveExpiresAt: wave.expiresAt,
					lead,
				}),
				claimedAt: now,
				expiresAt: from + REMINDER_WINDOW_MS,
			});
		}
	}

	for (const provider of await findEarlyResets(dbOps, now)) {
		const previous = await notices.latestClaim("early_reset", provider);
		if (previous !== null && previous.claimedAt > now - EARLY_REPEAT_MS) {
			continue;
		}
		// The key names the provider's previous early-reset notice, not the
		// resets, which change as the hour slides. Passes in two processes
		// that see the same previous notice try the same key, and the unique
		// key lets only one of them claim it.
		const after = previous === null ? "none" : utcMinute(previous.claimedAt);
		const noticeKey = `early:${provider}:after:${after}`;
		await claim({
			noticeKey,
			kind: "early_reset",
			provider,
			content: memberNoticeEvent({
				noticeKey,
				kind: "early_reset",
				provider,
				detectedAt: now,
				waveExpiresAt: null,
				lead: null,
			}),
			claimedAt: now,
			expiresAt: now + EARLY_NOTICE_TTL_MS,
		});
	}
	return claimed;
}

/**
 * Member-facing providers where at least two accounts' weekly windows ended
 * early with nothing on the account to explain it. An early reset counts once
 * readings have shown it for 10 minutes and until it is 60 minutes old, so two
 * accounts pair only when it reached them within about 50 minutes.
 */
async function findEarlyResets(
	dbOps: NoticeStore,
	now: number,
): Promise<NoticeProvider[]> {
	// Reading back only as far as the repeat guard means a reset counted here
	// reached the account inside that guard, so one already announced cannot be
	// announced again when an account's polls resume after a gap.
	const accounts = await dbOps
		.getUsageHistoryRepository()
		.listWeeklyReadings(
			[...EARLY_RESET_PROVIDERS.keys()],
			now - EARLY_REPEAT_MS,
			now,
		);
	const credits = dbOps.getCodexResetCreditsRepository();
	const redemptions = dbOps.getCodexResetRedemptionsRepository();
	const resetAccounts = new Map<NoticeProvider, number>();
	for (const { accountId, provider: accountProvider, readings } of accounts) {
		const provider = EARLY_RESET_PROVIDERS.get(accountProvider);
		const reset = latestEarlyWeeklyReset(readings);
		if (
			!provider ||
			!reset ||
			reset.openedAt <= now - EARLY_OPENED_WITHIN_MS ||
			reset.confirmedAt - reset.openedAt < EARLY_SETTLE_MS
		) {
			continue;
		}
		const since = reset.previousSeenAt - EARLY_REDEMPTION_LAG_MS;
		if (
			(await redemptions.hasAttemptSince(accountId, since)) ||
			(await credits.hasRedeemedVanishSince(accountId, since))
		) {
			continue;
		}
		resetAccounts.set(provider, (resetAccounts.get(provider) ?? 0) + 1);
	}
	return [...resetAccounts]
		.filter(([, count]) => count >= EARLY_MIN_ACCOUNTS)
		.map(([provider]) => provider);
}

export type MemberNoticeFetch = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

type SendOutcome =
	| { outcome: "delivered"; status: string }
	| { outcome: "retry"; status: string; retryAfterMs: number | null }
	| { outcome: "gave_up"; status: string };

function parseRetryAfter(value: string | null, now: number): number | null {
	if (value === null) return null;
	const trimmed = value.trim();
	if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
	const date = Date.parse(trimmed);
	return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function backoffMs(attempt: number): number {
	return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
}

/**
 * Post one stored event to BroBot's intake, signed now, so each attempt has
 * its own timestamp and request id while the body stays the bytes claimed.
 * The secret goes into the signature only, never a header. The address, any
 * error message (which can embed it) and the response body stay out of every
 * log and stored status.
 */
async function sendMemberNotice(
	destination: { url: string; secret: string },
	notice: MemberNoticeRow,
	fetchImpl: MemberNoticeFetch,
	now: () => number,
): Promise<SendOutcome> {
	const body = notice.content;
	const timestamp = now();
	const requestId = randomUUID();
	const signature = signMemberNoticeRequest(destination.secret, {
		method: "POST",
		pathname: new URL(destination.url).pathname,
		timestamp,
		requestId,
		body,
	});
	let response: Response;
	try {
		response = await fetchImpl(destination.url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"User-Agent": ALERT_WEBHOOK_USER_AGENT,
				"X-Request-Signature": signature,
				"X-Request-Timestamp": String(timestamp),
				"X-Request-Id": requestId,
				"X-Key-Version": "1",
			},
			body,
			// A followed redirect turns the POST into a GET of some other page,
			// whose 200 would count an unsent notice as delivered.
			redirect: "manual",
			signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
		});
	} catch {
		return { outcome: "retry", status: "network_error", retryAfterMs: null };
	}
	await response.body?.cancel().catch(() => {});
	const status = String(response.status);
	if (response.status >= 200 && response.status < 300) {
		return { outcome: "delivered", status };
	}
	if (response.status === 429) {
		return {
			outcome: "retry",
			status,
			retryAfterMs: parseRetryAfter(response.headers.get("retry-after"), now()),
		};
	}
	if (response.status >= 500) {
		return { outcome: "retry", status, retryAfterMs: null };
	}
	return { outcome: "gave_up", status };
}

export interface MemberNoticePassDeps {
	dbOps: NoticeStore;
	config: Config;
	now: () => number;
	fetch: MemberNoticeFetch;
	/** The lease owner for this pass; a fresh id when omitted. */
	owner?: string;
	/**
	 * Once aborted, the pass leases no further notice. A send already in
	 * flight still finishes and records its result.
	 */
	signal?: AbortSignal;
	/** Called once per notice given up for a reason other than expiry. */
	onDeliveryFailed: (status: string) => Promise<void> | void;
	/** Called when a notice delivers cleanly so any open failure incident auto-resolves. */
	onDelivered?: () => Promise<void> | void;
}

export interface MemberNoticePassResult {
	state: MemberNoticeState;
	claimed: string[];
	delivered: number;
	retried: number;
	gaveUp: number;
	expired: number;
}

/**
 * One scheduler pass: claim due notices, expire stale ones, then send each
 * due notice under its own lease. Does nothing unless the destination is
 * `on`, so no notice is claimed while members could not receive it.
 */
export async function runMemberNoticePass(
	deps: MemberNoticePassDeps,
): Promise<MemberNoticePassResult> {
	const destination = getMemberNoticeDestination(deps.config);
	const result: MemberNoticePassResult = {
		state: destination.state,
		claimed: [],
		delivered: 0,
		retried: 0,
		gaveUp: 0,
		expired: 0,
	};
	if (destination.state !== "on") return result;
	const owner = deps.owner ?? randomUUID();
	const notices = deps.dbOps.getMemberNoticesRepository();

	result.claimed = await detectMemberNotices(deps.dbOps, deps.now());
	result.expired = await notices.expireDue(deps.now());
	for (const notice of await notices.listDue(deps.now(), DELIVERY_BATCH)) {
		if (deps.signal?.aborted) break;
		if (!(await notices.lease(notice.noticeKey, owner, deps.now(), LEASE_MS))) {
			continue;
		}
		const sent = await sendMemberNotice(
			destination,
			notice,
			deps.fetch,
			deps.now,
		);
		const at = deps.now();
		const attempt = notice.attempts + 1;
		const attemptResult: MemberNoticeAttemptResult =
			sent.outcome === "retry"
				? {
						outcome: "retry",
						status: sent.status,
						nextAttemptAt: at + (sent.retryAfterMs ?? backoffMs(attempt)),
					}
				: { outcome: sent.outcome, status: sent.status, at };
		// A late result from a lease another pass has since taken writes nothing.
		if (
			!(await notices.finishAttempt(notice.noticeKey, owner, attemptResult))
		) {
			continue;
		}
		if (sent.outcome === "delivered") {
			result.delivered++;
			await deps.onDelivered?.();
		} else if (sent.outcome === "retry") result.retried++;
		else {
			result.gaveUp++;
			await deps.onDeliveryFailed(sent.status);
		}
	}
	return result;
}

/**
 * Run `pass` once a minute, one at a time, until the returned stop function
 * is called. Stop aborts the signal handed to `pass`, so it starts no further
 * send, and resolves once the running pass has finished. Shutdown awaits it,
 * so a notice BroBot accepted is recorded as delivered before the
 * database closes, rather than posted again after restart. It lives here
 * rather than in server.ts so it can be tested.
 */
export function startMemberNoticeScheduler(
	pass: (signal: AbortSignal) => Promise<unknown>,
	options: {
		initialDelayMs?: number;
		intervalMs?: number;
		log?: { error(message: string): void };
	} = {},
): () => Promise<void> {
	const log = options.log ?? new Logger("MemberNotices");
	const stopping = new AbortController();
	let running: Promise<void> | null = null;
	const runOnce = async () => {
		try {
			await pass(stopping.signal);
		} catch (error) {
			// The error message can embed the member address; log its name only.
			log.error(
				`Member notice pass failed (${error instanceof Error ? error.name : "non-error value"})`,
			);
		}
	};
	const tick = () => {
		if (running || stopping.signal.aborted) return;
		const current = runOnce();
		running = current;
		void current.then(() => {
			if (running === current) running = null;
		});
	};
	const initial = setTimeout(tick, options.initialDelayMs ?? 30_000);
	const interval = setInterval(tick, options.intervalMs ?? MINUTE_MS);
	return async () => {
		stopping.abort();
		clearTimeout(initial);
		clearInterval(interval);
		await running;
	};
}
