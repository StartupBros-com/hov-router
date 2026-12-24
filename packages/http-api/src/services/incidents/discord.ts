import { Logger } from "@hov-router/logger";
import type { AlertTestWebhookResponse, Incident } from "@hov-router/types";

const log = new Logger("IncidentWebhook");

export const ALERT_WEBHOOK_USER_AGENT = "hov-router-alerts/1.0";
export const DISCORD_WEBHOOK_USERNAME = "HoV Router";

const DISCORD_WEBHOOK_HOSTS: ReadonlySet<string> = new Set([
	"discord.com",
	"discordapp.com",
	"ptb.discord.com",
	"canary.discord.com",
]);
const DISCORD_WEBHOOK_PATH_PREFIX = "/api/webhooks/";

const COLOR_CRITICAL = 0xdc2626;
const COLOR_WARNING = 0xf59e0b;
const COLOR_RESOLVED = 0x16a34a;
const COLOR_TEST = 0x2563eb;

const MAX_RETRIES = 3;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_AFTER_MS = 10_000;

export function isDiscordWebhookUrl(url: URL): boolean {
	return (
		DISCORD_WEBHOOK_HOSTS.has(url.hostname) &&
		url.pathname.startsWith(DISCORD_WEBHOOK_PATH_PREFIX)
	);
}

export function classifyWebhookKind(
	webhookUrl: string,
): "discord" | "generic" | "none" {
	const trimmed = webhookUrl.trim();
	if (!trimmed) return "none";
	try {
		return isDiscordWebhookUrl(new URL(trimmed)) ? "discord" : "generic";
	} catch {
		return "generic";
	}
}

function sanitizeDisplay(value: string, maxLen = 200): string {
	return Array.from(
		value
			.replace(
				/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
				"account",
			)
			.replace(/@(everyone|here)/gi, "[mention removed]")
			.replace(/\s+/g, " ")
			.trim(),
	)
		.slice(0, maxLen)
		.join("");
}

export function formatIncidentDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1_000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const totalMinutes = Math.round(totalSeconds / 60);
	const days = Math.floor(totalMinutes / 1_440);
	const hours = Math.floor((totalMinutes % 1_440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

export interface DiscordEmbedField {
	name: string;
	value: string;
	inline?: boolean;
}

export interface DiscordEmbed {
	title: string;
	description: string;
	color: number;
	fields: DiscordEmbedField[];
	footer: { text: string };
	timestamp: string;
}

export interface DiscordWebhookPayload {
	username: string;
	allowed_mentions: { parse: never[] };
	embeds: DiscordEmbed[];
}

function buildActionLink(
	incident: Incident,
	dashboardOrigin: string | null,
): string | null {
	if (!incident.action) return null;
	const label = sanitizeDisplay(incident.action.label, 120);
	const href = incident.action.href.startsWith("/")
		? incident.action.href
		: `/${incident.action.href}`;
	if (dashboardOrigin) {
		const base = dashboardOrigin.replace(/\/+$/, "");
		return `[${label} →](${base}${href})`;
	}
	return `${label} (\`${href}\`)`;
}

/**
 * Rich, live-updatable Discord embed for an incident. Used on initial POST
 * (`?wait=true`) and in-place PATCH on severity escalation or resolution.
 */
export function buildDiscordIncidentPayload(
	incident: Incident,
	options: { dashboardOrigin: string | null },
): DiscordWebhookPayload {
	const resolved = incident.status === "resolved";
	const badge = resolved
		? "🟢 RESOLVED"
		: incident.severity === "critical"
			? "🔴 CRITICAL"
			: "🟡 WARNING";
	const color = resolved
		? COLOR_RESOLVED
		: incident.severity === "critical"
			? COLOR_CRITICAL
			: COLOR_WARNING;

	const targetParts = [
		incident.accountName && `\`${sanitizeDisplay(incident.accountName, 80)}\``,
		incident.provider && `(${sanitizeDisplay(incident.provider, 40)})`,
		incident.model && `model \`${sanitizeDisplay(incident.model, 80)}\``,
	].filter(Boolean);

	const fields: DiscordEmbedField[] = [];
	if (targetParts.length > 0) {
		fields.push({
			name: "Target",
			value: targetParts.join(" "),
			inline: true,
		});
	}
	if (incident.blastRadius) {
		fields.push({
			name: "Pool Impact",
			value: sanitizeDisplay(incident.blastRadius, 240),
			inline: true,
		});
	}
	if (resolved) {
		const start = incident.openedAt ?? incident.firstSeenAt;
		const end = incident.resolvedAt ?? incident.lastSeenAt;
		const duration = formatIncidentDuration(Math.max(0, end - start));
		fields.push({
			name: "Duration",
			value: `Resolved after ${duration} · ${incident.occurrences} ${incident.occurrences === 1 ? "observation" : "observations"}`,
			inline: false,
		});
	} else {
		const actionLink = buildActionLink(incident, options.dashboardOrigin);
		if (actionLink) {
			fields.push({
				name: "Action",
				value: actionLink,
				inline: false,
			});
		}
	}

	const footerParts: string[] = [incident.ruleId];
	if (incident.flapCount > 0) footerParts.push(`flaps: ${incident.flapCount}`);
	if (incident.occurrences > 1 && !resolved) {
		footerParts.push(`seen ${incident.occurrences}×`);
	}

	return {
		username: DISCORD_WEBHOOK_USERNAME,
		allowed_mentions: { parse: [] },
		embeds: [
			{
				title: `${badge} · ${sanitizeDisplay(incident.title, 180)}`,
				description: sanitizeDisplay(incident.summary, 1_500),
				color,
				fields,
				footer: { text: footerParts.join(" · ") },
				timestamp: new Date(
					resolved
						? (incident.resolvedAt ?? incident.lastSeenAt)
						: (incident.openedAt ?? incident.lastSeenAt),
				).toISOString(),
			},
		],
	};
}

export function buildDiscordTestPayload(
	dashboardOrigin: string | null,
): DiscordWebhookPayload {
	const fields: DiscordEmbedField[] = [
		{
			name: "Status",
			value: "Webhook routing and Discord embed delivery are working.",
			inline: false,
		},
	];
	if (dashboardOrigin) {
		const base = dashboardOrigin.replace(/\/+$/, "");
		fields.push({
			name: "Dashboard",
			value: `[Open Alerts →](${base}/alerts)`,
			inline: false,
		});
	}
	return {
		username: DISCORD_WEBHOOK_USERNAME,
		allowed_mentions: { parse: [] },
		embeds: [
			{
				title: "🧪 Test Alert · HoV Router",
				description:
					"Manual test notification triggered from the HoV Router Alerts page. No action is needed.",
				color: COLOR_TEST,
				fields,
				footer: { text: "hov-router.test" },
				timestamp: new Date().toISOString(),
			},
		],
	};
}

export type WebhookFetch = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

export interface WebhookDeliveryOptions {
	dashboardOrigin: string | null;
	fetchImpl?: WebhookFetch;
	sleep?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
}

export interface WebhookDeliveryResult {
	ok: boolean;
	status?: number;
	discordMessageId?: string | null;
	error?: string;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(header: string | null): number | null {
	if (!header) return null;
	const trimmed = header.trim();
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1_000));
	}
	const dateMs = Date.parse(trimmed);
	if (Number.isFinite(dateMs)) {
		return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - Date.now()));
	}
	return null;
}

async function fetchWithRetry(
	url: string,
	method: "POST" | "PATCH",
	body: unknown,
	options: Pick<WebhookDeliveryOptions, "fetchImpl" | "sleep" | "signal">,
): Promise<{ response?: Response; error?: string }> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const sleep = options.sleep ?? defaultSleep;
	const serialized = JSON.stringify(body);
	let lastError = "Webhook delivery failed";

	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		if (options.signal?.aborted) {
			return { error: "Delivery aborted" };
		}
		try {
			const response = await fetchImpl(url, {
				method,
				headers: {
					"Content-Type": "application/json",
					"User-Agent": ALERT_WEBHOOK_USER_AGENT,
				},
				body: serialized,
				signal: options.signal
					? AbortSignal.any([
							options.signal,
							AbortSignal.timeout(REQUEST_TIMEOUT_MS),
						])
					: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (response.ok) return { response };
			lastError = `HTTP ${response.status}`;
			const retryable = response.status === 429 || response.status >= 500;
			if (!retryable || attempt === MAX_RETRIES) {
				await response.body?.cancel().catch(() => {});
				return { response, error: lastError };
			}
			const delayMs =
				parseRetryAfterMs(response.headers.get("retry-after")) ??
				Math.min(MAX_RETRY_AFTER_MS, 500 * 2 ** (attempt - 1));
			await response.body?.cancel().catch(() => {});
			await sleep(delayMs);
		} catch {
			// Never include fetch exception text: it may embed the secret webhook URL.
			lastError = "Network error or timeout";
			if (attempt === MAX_RETRIES) {
				return { error: lastError };
			}
			await sleep(Math.min(MAX_RETRY_AFTER_MS, 500 * 2 ** (attempt - 1)));
		}
	}
	return { error: lastError };
}

function withDiscordWaitParam(parsed: URL): string {
	const copy = new URL(parsed.toString());
	copy.searchParams.set("wait", "true");
	return copy.toString();
}

function buildDiscordPatchUrl(parsed: URL, messageId: string): string {
	const copy = new URL(parsed.toString());
	copy.pathname = `${copy.pathname.replace(/\/+$/, "")}/messages/${encodeURIComponent(messageId)}`;
	copy.search = "";
	return copy.toString();
}

/**
 * Deliver an incident notification to Discord (POST ?wait=true or PATCH in-place)
 * or to a generic non-Discord JSON webhook. Never throws or logs secret URLs.
 */
export async function deliverIncidentWebhook(
	webhookUrl: string,
	event: "opened" | "updated" | "resolved",
	incident: Incident,
	options: WebhookDeliveryOptions,
): Promise<WebhookDeliveryResult> {
	let parsed: URL;
	try {
		parsed = new URL(webhookUrl);
	} catch {
		log.warn("Incident webhook skipped: configured URL failed to parse");
		return { ok: false, error: "Configured webhook URL is invalid" };
	}

	if (!isDiscordWebhookUrl(parsed)) {
		const { response, error } = await fetchWithRetry(
			webhookUrl,
			"POST",
			{ type: "incident", event, incident },
			options,
		);
		if (!response?.ok) {
			log.warn(`Incident webhook delivery failed (${error ?? "unknown"})`);
			return {
				ok: false,
				status: response?.status,
				error: error ?? "Delivery failed",
			};
		}
		await response.body?.cancel().catch(() => {});
		return { ok: true, status: response.status };
	}

	const payload = buildDiscordIncidentPayload(incident, {
		dashboardOrigin: options.dashboardOrigin,
	});

	// In-place PATCH when updating or resolving a previously posted Discord message.
	if (event !== "opened" && incident.discordMessageId) {
		const { username: _omitUsernameOnPatch, ...patchBody } = payload;
		const { response, error } = await fetchWithRetry(
			buildDiscordPatchUrl(parsed, incident.discordMessageId),
			"PATCH",
			patchBody,
			options,
		);
		if (response?.ok) {
			await response.body?.cancel().catch(() => {});
			return {
				ok: true,
				status: response.status,
				discordMessageId: incident.discordMessageId,
			};
		}
		// If message was manually deleted (404), don't spam a duplicate resolve post
		// unless this was a critical outage resolving without a message left.
		if (response?.status === 404 && event === "resolved") {
			if (incident.severity !== "critical") {
				return { ok: true, status: 404, discordMessageId: null };
			}
		} else {
			log.warn(
				`Discord incident PATCH failed (${error ?? "unknown"}) for ${incident.ruleId}`,
			);
			return {
				ok: false,
				status: response?.status,
				discordMessageId: incident.discordMessageId,
				error: error ?? "Discord edit failed",
			};
		}
	}

	// Don't post a brand-new Discord message for a non-critical resolution that never had one.
	if (
		event === "resolved" &&
		!incident.discordMessageId &&
		incident.severity !== "critical"
	) {
		return { ok: true, discordMessageId: null };
	}

	const { response, error } = await fetchWithRetry(
		withDiscordWaitParam(parsed),
		"POST",
		payload,
		options,
	);
	if (!response?.ok) {
		log.warn(
			`Discord incident POST failed (${error ?? "unknown"}) for ${incident.ruleId}`,
		);
		return {
			ok: false,
			status: response?.status,
			error: error ?? "Discord delivery failed",
		};
	}
	let discordMessageId: string | null = incident.discordMessageId;
	try {
		const json = (await response.json()) as { id?: unknown };
		if (typeof json?.id === "string" && json.id.length > 0) {
			discordMessageId = json.id;
		}
	} catch {
		// Response body missing or non-JSON (e.g., 204); treat delivery as succeeded.
	}
	return { ok: true, status: response.status, discordMessageId };
}

export async function sendTestIncidentWebhook(
	webhookUrl: string,
	options: WebhookDeliveryOptions,
): Promise<AlertTestWebhookResponse> {
	const trimmed = webhookUrl.trim();
	if (!trimmed) {
		return {
			ok: false,
			kind: "none",
			error: "No alert webhook URL is configured.",
		};
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return {
			ok: false,
			kind: "generic",
			error: "Configured webhook URL is invalid.",
		};
	}
	const isDiscord = isDiscordWebhookUrl(parsed);
	const body = isDiscord
		? buildDiscordTestPayload(options.dashboardOrigin)
		: {
				type: "incident_test",
				timestamp: new Date().toISOString(),
				message: "Test notification from HoV Router",
			};
	const { response, error } = await fetchWithRetry(
		isDiscord ? withDiscordWaitParam(parsed) : trimmed,
		"POST",
		body,
		options,
	);
	await response?.body?.cancel().catch(() => {});
	if (!response?.ok) {
		return {
			ok: false,
			kind: isDiscord ? "discord" : "generic",
			status: response?.status,
			error: error ?? "Delivery failed",
		};
	}
	return {
		ok: true,
		kind: isDiscord ? "discord" : "generic",
		status: response.status,
	};
}
