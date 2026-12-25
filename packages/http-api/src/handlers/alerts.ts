import { type AlertEvt, alertEvents, ValidationError } from "@hov-router/core";
import {
	BadRequest,
	errorResponse,
	InternalServerError,
	jsonResponse,
	NotFound,
} from "@hov-router/http-common";
import { Logger } from "@hov-router/logger";
import type { AlertsConfigPayload } from "@hov-router/types";
import type { APIContext } from "../types";
import { createEventStreamHandler } from "./event-stream";

const log = new Logger("AlertsHandler");

const MAX_SNOOZE_MS = 30 * 24 * 60 * 60 * 1_000;

export function createAlertsHistoryHandler(context: APIContext) {
	return async (searchParams: URLSearchParams): Promise<Response> => {
		try {
			const limit = Math.max(
				1,
				Math.min(
					500,
					Number.parseInt(searchParams.get("limit") ?? "100", 10) || 100,
				),
			);
			const payload = await context.alertService.list(limit);
			return jsonResponse(payload);
		} catch (error) {
			log.error("Alert list error:", error);
			return errorResponse(InternalServerError("Failed to fetch alerts"));
		}
	};
}

export function createAlertsConfigGetHandler(context: APIContext) {
	return (): Response => jsonResponse(context.alertService.getConfig());
}

export function createAlertsConfigSetHandler(context: APIContext) {
	return async (req: Request): Promise<Response> => {
		try {
			const body = (await req.json()) as Partial<AlertsConfigPayload>;
			if (!body || typeof body !== "object" || Array.isArray(body)) {
				return errorResponse(BadRequest("Expected a JSON object"));
			}
			const patch: Partial<AlertsConfigPayload> = {};
			if (body.webhookUrl !== undefined) {
				patch.webhookUrl = String(body.webhookUrl);
			}
			if (body.ruleOverrides !== undefined) {
				patch.ruleOverrides = body.ruleOverrides;
			}
			if (body.dailySpendUsd !== undefined) {
				const value = Number(body.dailySpendUsd);
				if (!Number.isFinite(value) || value < 0) {
					return errorResponse(
						BadRequest("dailySpendUsd must be a non-negative number"),
					);
				}
				patch.dailySpendUsd = value;
			}
			if (body.tokensPerHour !== undefined) {
				const value = Number(body.tokensPerHour);
				if (!Number.isFinite(value) || value < 0) {
					return errorResponse(
						BadRequest("tokensPerHour must be a non-negative number"),
					);
				}
				patch.tokensPerHour = value;
			}
			if (body.requestTokens !== undefined) {
				const value = Number(body.requestTokens);
				if (!Number.isFinite(value) || value < 0) {
					return errorResponse(
						BadRequest("requestTokens must be a non-negative number"),
					);
				}
				patch.requestTokens = value;
			}
			const updated = await context.alertService.updateConfig(patch);
			return jsonResponse(updated);
		} catch (error) {
			if (error instanceof ValidationError) {
				return errorResponse(BadRequest(error.message));
			}
			log.error("Alert config update error:", error);
			return errorResponse(
				InternalServerError("Failed to update alert config"),
			);
		}
	};
}

export function createAlertsTestWebhookHandler(context: APIContext) {
	return async (): Promise<Response> => {
		try {
			const result = await context.alertService.testWebhook();
			return jsonResponse(result);
		} catch (error) {
			log.error("Alert test webhook error:", error);
			return errorResponse(InternalServerError("Failed to test alert webhook"));
		}
	};
}

export function createAlertAcknowledgeHandler(context: APIContext) {
	return async (id: string): Promise<Response> => {
		try {
			const ok = await context.alertService.acknowledge(id);
			if (!ok) return errorResponse(NotFound("Incident not found or not open"));
			return jsonResponse({ ok: true });
		} catch (error) {
			log.error("Alert acknowledge error:", error);
			return errorResponse(InternalServerError("Failed to acknowledge alert"));
		}
	};
}

export function createAlertsAcknowledgeAllHandler(context: APIContext) {
	return async (): Promise<Response> => {
		try {
			const acknowledged = await context.alertService.acknowledgeAll();
			return jsonResponse({ ok: true, acknowledged });
		} catch (error) {
			log.error("Alert acknowledge-all error:", error);
			return errorResponse(InternalServerError("Failed to acknowledge alerts"));
		}
	};
}

export function createAlertSnoozeHandler(context: APIContext) {
	return async (req: Request, id: string): Promise<Response> => {
		try {
			const body = (await req.json().catch(() => ({}))) as {
				durationMinutes?: unknown;
				until?: unknown;
			};
			let until: number | null;
			if (body.until === null || body.durationMinutes === 0) {
				until = null;
			} else if (
				typeof body.until === "number" &&
				Number.isFinite(body.until)
			) {
				until = Math.min(Date.now() + MAX_SNOOZE_MS, Math.round(body.until));
			} else if (
				typeof body.durationMinutes === "number" &&
				Number.isFinite(body.durationMinutes) &&
				body.durationMinutes > 0
			) {
				until =
					Date.now() +
					Math.min(MAX_SNOOZE_MS, Math.round(body.durationMinutes * 60_000));
			} else {
				return errorResponse(
					BadRequest("Provide durationMinutes (> 0 or 0 to clear) or until"),
				);
			}
			const ok = await context.alertService.snooze(id, until);
			if (!ok) return errorResponse(NotFound("Incident not found or not open"));
			return jsonResponse({ ok: true, snoozedUntil: until });
		} catch (error) {
			log.error("Alert snooze error:", error);
			return errorResponse(InternalServerError("Failed to snooze alert"));
		}
	};
}

export function createAlertResolveHandler(context: APIContext) {
	return async (id: string): Promise<Response> => {
		try {
			const ok = await context.alertService.resolve(id);
			if (!ok) return errorResponse(NotFound("Incident not found or not open"));
			return jsonResponse({ ok: true });
		} catch (error) {
			log.error("Alert resolve error:", error);
			return errorResponse(InternalServerError("Failed to resolve alert"));
		}
	};
}

export function createAlertsStreamHandler() {
	return createEventStreamHandler<AlertEvt>(alertEvents, "event");
}
