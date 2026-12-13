import type { Config } from "@hov-router/config";
import {
	type AuthFailureEvt,
	authFailureEvents,
	type CodexCatalogEvt,
	codexCatalogEvents,
	getLoadedPricingCatalog,
	type OrgPermissionDeniedEvt,
	type OrgUsageCheckEvt,
	onPricingCatalogLoaded,
	orgPermissionDeniedEvents,
	type PricingCatalog,
	type PricingCatalogLoadSource,
	type RequestEvt,
	requestEvents,
	warmPricingCatalog,
} from "@hov-router/core";
import type { BunSqlAdapter, UsageWindow } from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import type {
	AlertsConfigPayload,
	AlertsListResponse,
	AlertTestWebhookResponse,
} from "@hov-router/types";
import { getMemberNoticeDestination } from "../member-notices";
import { tailscaleDashboardOrigin } from "../tailscale-dashboard-auth";
import { sendTestIncidentWebhook } from "./discord";
import { IncidentEngine, type IncidentEngineOptions } from "./engine";
import { IncidentEventBridge } from "./events";
import {
	IncidentReconciler,
	type IncidentReconcilerOptions,
	type RuntimeHealthProbes,
} from "./reconciler";

export {
	ALERT_WEBHOOK_USER_AGENT,
	buildDiscordIncidentPayload,
	buildDiscordTestPayload,
	classifyWebhookKind,
	DISCORD_WEBHOOK_USERNAME,
	deliverIncidentWebhook,
	formatIncidentDuration,
	isDiscordWebhookUrl,
	sendTestIncidentWebhook,
} from "./discord";
export {
	IncidentEngine,
	type IncidentEngineOptions,
	type IncidentSignal,
	type ObserveOutcome,
} from "./engine";
export { IncidentEventBridge } from "./events";
export {
	collectRoutingReviewItems,
	DEFAULT_POOL_RESOLVE_GRACE_MS,
	IncidentReconciler,
	type IncidentReconcilerOptions,
	type RoutingReviewItem,
	type RuntimeHealthProbes,
} from "./reconciler";
export {
	getRuleDefinition,
	INCIDENT_RULES,
	type IncidentRuleDefinition,
	listRuleDefinitions,
	resolveEffectiveRuleTier,
} from "./registry";

const log = new Logger("IncidentService");

const DEFAULT_RECONCILE_INTERVAL_MS = 30_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60_000;

export interface IncidentServiceOptions
	extends IncidentEngineOptions,
		IncidentReconcilerOptions {
	probes?: RuntimeHealthProbes;
	reconcileIntervalMs?: number;
}

export function getAlertsConfig(config: Config): AlertsConfigPayload {
	return {
		webhookUrl: config.getAlertWebhookUrl(),
		ruleOverrides: config.getAlertRuleOverrides(),
		dailySpendUsd: config.getAlertDailySpendUsd(),
		tokensPerHour: config.getAlertTokensPerHour(),
		requestTokens: config.getAlertRequestTokens(),
		memberNotices: { state: getMemberNoticeDestination(config).state },
	};
}

export function setAlertsConfig(
	config: Config,
	payload: Partial<AlertsConfigPayload>,
): AlertsConfigPayload {
	// Validate strict fields before writing so partial config mutations cannot occur.
	const nextWebhookUrl =
		payload.webhookUrl !== undefined
			? payload.webhookUrl
			: config.getAlertWebhookUrl();
	const nextOverrides =
		payload.ruleOverrides !== undefined
			? payload.ruleOverrides
			: config.getAlertRuleOverrides();
	config.setAlertWebhookUrl(nextWebhookUrl);
	config.setAlertRuleOverrides(nextOverrides);
	if (payload.dailySpendUsd !== undefined) {
		config.setAlertDailySpendUsd(payload.dailySpendUsd);
	}
	if (payload.tokensPerHour !== undefined) {
		config.setAlertTokensPerHour(payload.tokensPerHour);
	}
	if (payload.requestTokens !== undefined) {
		config.setAlertRequestTokens(payload.requestTokens);
	}
	return getAlertsConfig(config);
}

/**
 * Single deep facade owning HoV Router's stateful incident engine,
 * level-triggered reconciler, event bridges, and webhook delivery.
 */
export class IncidentService {
	private readonly config: Config;
	private readonly engine: IncidentEngine;
	private reconciler: IncidentReconciler;
	private readonly events: IncidentEventBridge;
	private readonly options: IncidentServiceOptions;
	private readonly db: BunSqlAdapter;

	private readonly requestListener: (event: RequestEvt) => void;
	private readonly authFailureListener: (event: AuthFailureEvt) => void;
	private readonly codexCatalogListener: (event: CodexCatalogEvt) => void;
	private readonly orgRefusalListener: (event: OrgPermissionDeniedEvt) => void;
	private readonly orgUsageCheckListener: (event: OrgUsageCheckEvt) => void;

	private reconcileTimer: ReturnType<typeof setInterval> | null = null;
	private reconcileFlight: Promise<void> | null = null;
	private accountReconcileFlight: Promise<void> | null = null;
	private accountReconcileQueued = false;
	private pricingCatalogFlight: Promise<void> = Promise.resolve();
	private pricingCatalogWarm: Promise<void> = Promise.resolve();
	private pricingCatalogUnsubscribe: (() => void) | null = null;
	private lastPruneAt = 0;
	private startedAtMs: number;
	private started = false;

	constructor(
		db: BunSqlAdapter,
		config: Config,
		options: IncidentServiceOptions = {},
	) {
		this.db = db;
		this.config = config;
		this.options = options;
		this.startedAtMs = options.startedAtMs ?? Date.now();
		this.engine = new IncidentEngine(db, config, options);
		this.reconciler = new IncidentReconciler(db, this.engine, options.probes, {
			startedAtMs: this.startedAtMs,
			poolResolveGraceMs: options.poolResolveGraceMs,
		});
		this.events = new IncidentEventBridge(db, config, this.engine);

		this.requestListener = (event) => {
			if (event.type !== "summary") return;
			this.events.evaluateRequest(event.payload).catch((error) => {
				log.error(
					`Incident request evaluation failed for ${event.payload.id}: ${(error as Error).message}`,
				);
			});
			// A successful request on a previously faulted account (or an account in
			// an exhausted provider pool) can recover it; poke account reconciliation
			// only when this account can actually resolve an active incident so
			// healthy traffic does not hammer SQLite on every 2xx response.
			if (
				event.payload.accountUsed &&
				event.payload.success &&
				event.payload.statusCode !== null &&
				event.payload.statusCode >= 200 &&
				event.payload.statusCode < 300 &&
				this.reconciler.mayRecoverOnAccountSuccess(event.payload.accountUsed)
			) {
				void this.reconcileAccountsSoon();
			}
		};

		this.authFailureListener = (event) => {
			if (event.accountId) {
				this.reconciler.markAccountPotentiallyFaulted(event.accountId);
			}
			void this.reconcileAccountsSoon();
		};

		this.codexCatalogListener = (event) => {
			this.events.evaluateCodexCatalogEvent(event).catch((error) => {
				log.error(
					`Incident Codex catalog handling failed (${event.type}): ${(error as Error).message}`,
				);
			});
		};

		this.orgRefusalListener = (event) => {
			void this.handleOrgPermissionDenied(event);
		};

		this.orgUsageCheckListener = (event) => {
			void this.handleOrgUsageCheck(event);
		};
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		if (this.options.startedAtMs === undefined) {
			this.startedAtMs = Date.now();
			this.reconciler.setStartedAt(this.startedAtMs);
		}
		requestEvents.on("event", this.requestListener);
		authFailureEvents.on("event", this.authFailureListener);
		codexCatalogEvents.on("event", this.codexCatalogListener);
		orgPermissionDeniedEvents.on("event", this.orgRefusalListener);
		orgPermissionDeniedEvents.on("usage", this.orgUsageCheckListener);

		// Startup sweep: auto-resolve any catalog advisories shipped in this build,
		// then run an initial reconciliation pass.
		void this.reconciler
			.reconcileShippedCatalogFixes()
			.then(() => this.reconcileNow())
			.catch((error) => {
				log.warn(
					`Initial incident reconciliation failed: ${(error as Error).message}`,
				);
			});

		const intervalMs =
			this.options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
		this.reconcileTimer = setInterval(() => {
			void this.reconcileNow();
		}, intervalMs);
		this.reconcileTimer.unref?.();
	}

	async stop(): Promise<void> {
		this.started = false;
		requestEvents.off("event", this.requestListener);
		authFailureEvents.off("event", this.authFailureListener);
		codexCatalogEvents.off("event", this.codexCatalogListener);
		orgPermissionDeniedEvents.off("event", this.orgRefusalListener);
		orgPermissionDeniedEvents.off("usage", this.orgUsageCheckListener);
		if (this.reconcileTimer) {
			clearInterval(this.reconcileTimer);
			this.reconcileTimer = null;
		}
		this.pricingCatalogUnsubscribe?.();
		this.pricingCatalogUnsubscribe = null;
		this.engine.abortDeliveries();
		await Promise.allSettled([
			this.reconcileFlight ?? Promise.resolve(),
			this.accountReconcileFlight ?? Promise.resolve(),
			this.pricingCatalogFlight,
			this.engine.drainDeliveries(),
		]);
	}

	/** Attach runtime health probes after server components are initialized. */
	setProbes(probes: RuntimeHealthProbes): void {
		this.reconciler = new IncidentReconciler(this.db, this.engine, probes, {
			startedAtMs: this.startedAtMs,
			poolResolveGraceMs: this.options.poolResolveGraceMs,
		});
	}

	/** Poke account/pool reconciliation after a fresh usage snapshot lands. */
	notifyUsageSnapshot(): Promise<void> {
		return this.reconcileAccountsSoon();
	}

	/** Run one full level-triggered reconciliation pass immediately. */
	reconcileNow(nowMs: number = Date.now()): Promise<void> {
		if (this.reconcileFlight) return this.reconcileFlight;
		const flight = this.reconciler
			.reconcileAll(nowMs)
			.then(async () => {
				if (nowMs - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
					this.lastPruneAt = nowMs;
					await this.engine.pruneOldResolved(nowMs);
				}
			})
			.catch((error) => {
				log.warn(
					`Incident reconciliation pass failed: ${(error as Error).message}`,
				);
			})
			.finally(() => {
				if (this.reconcileFlight === flight) this.reconcileFlight = null;
			});
		this.reconcileFlight = flight;
		return flight;
	}

	private reconcileAccountsSoon(): Promise<void> {
		if (this.accountReconcileFlight) {
			this.accountReconcileQueued = true;
			return this.accountReconcileFlight;
		}
		const run = async (): Promise<void> => {
			do {
				this.accountReconcileQueued = false;
				try {
					await this.reconciler.reconcileAccountsAndPools();
				} catch (error) {
					log.warn(
						`Account incident reconciliation failed: ${(error as Error).message}`,
					);
				}
			} while (this.accountReconcileQueued && this.started);
		};
		const flight = run().finally(() => {
			if (this.accountReconcileFlight === flight) {
				this.accountReconcileFlight = null;
			}
		});
		this.accountReconcileFlight = flight;
		return flight;
	}

	private async handleOrgPermissionDenied(
		event: OrgPermissionDeniedEvt,
	): Promise<void> {
		this.reconciler.markAccountPotentiallyFaulted(event.accountId);
		try {
			await this.engine.observe(
				{
					ruleId: "account.org_refused",
					fingerprint: `account.org_refused:${event.accountId}`,
					severity: "warning",
					summary: `Anthropic is refusing account ${event.accountName}'s organization (403 permission_error). Check subscription billing and Claude Code OAuth access on claude.ai; the router fails over and auto-recovers once accepted.`,
					accountId: event.accountId,
					accountName: event.accountName,
					provider: "anthropic",
					evidence: { source: "request" },
				},
				event.timestamp,
			);
			await this.reconcileAccountsSoon();
		} catch (error) {
			log.error(
				`Org refusal incident update failed for ${event.accountId}: ${(error as Error).message}`,
			);
		}
	}

	private async handleOrgUsageCheck(_event: OrgUsageCheckEvt): Promise<void> {
		await this.reconcileAccountsSoon();
	}

	watchPricingCatalog(): () => void {
		if (this.pricingCatalogUnsubscribe) return this.pricingCatalogUnsubscribe;
		const enqueue = (catalog: PricingCatalog) => {
			this.pricingCatalogFlight = this.pricingCatalogFlight
				.then(() => this.reconciler.reconcilePricingCatalog(catalog))
				.catch((error) => {
					log.error(
						`Pricing catalog incident reconciliation failed: ${(error as Error).message}`,
					);
				});
		};
		const unsubscribe = onPricingCatalogLoaded(
			(catalog, source: PricingCatalogLoadSource) => {
				if (source === "bundled") return;
				enqueue(catalog);
			},
		);
		this.pricingCatalogUnsubscribe = () => {
			unsubscribe();
		};
		const loaded = getLoadedPricingCatalog();
		if (loaded) {
			if (loaded.source !== "bundled") enqueue(loaded.data);
		} else {
			this.pricingCatalogWarm = warmPricingCatalog();
		}
		return this.pricingCatalogUnsubscribe;
	}

	async pricingCatalogSettled(): Promise<void> {
		await this.pricingCatalogWarm;
		let flight: Promise<void>;
		do {
			flight = this.pricingCatalogFlight;
			await flight;
		} while (flight !== this.pricingCatalogFlight);
	}

	async evaluatePricingCatalog(
		catalog: PricingCatalog,
		nowMs: number = Date.now(),
	): Promise<void> {
		await this.reconciler.reconcilePricingCatalog(catalog, nowMs);
	}

	async evaluateCodexCatalogEvent(
		event: CodexCatalogEvt,
		nowMs: number = Date.now(),
	): Promise<void> {
		await this.events.evaluateCodexCatalogEvent(event, nowMs);
	}

	async evaluateClosedWindowPricing(
		window: UsageWindow,
		accountName: string,
		nowMs: number = Date.now(),
	): Promise<void> {
		await this.events.evaluateClosedWindowPricing(window, accountName, nowMs);
	}

	async handleMemberNoticeDeliveryFailed(
		status: string,
		nowMs: number = Date.now(),
	): Promise<void> {
		await this.events.handleMemberNoticeDeliveryFailed(status, nowMs);
	}

	async handleMemberNoticeDelivered(nowMs: number = Date.now()): Promise<void> {
		await this.events.handleMemberNoticeDelivered(nowMs);
	}

	// ── HTTP API surface ────────────────────────────────────────────────────────

	list(limit = 100, nowMs?: number): Promise<AlertsListResponse> {
		return this.engine.list(limit, nowMs);
	}

	acknowledge(id: string, nowMs?: number): Promise<boolean> {
		return this.engine.acknowledge(id, nowMs);
	}

	acknowledgeAll(nowMs?: number): Promise<number> {
		return this.engine.acknowledgeAll(nowMs);
	}

	snooze(id: string, until: number | null, nowMs?: number): Promise<boolean> {
		return this.engine.snooze(id, until, nowMs);
	}

	resolve(id: string, nowMs?: number): Promise<boolean> {
		return this.engine.resolveById(id, nowMs);
	}

	getConfig(): AlertsConfigPayload {
		return getAlertsConfig(this.config);
	}

	async updateConfig(
		patch: Partial<AlertsConfigPayload>,
	): Promise<AlertsConfigPayload> {
		const updated = setAlertsConfig(this.config, patch);
		await this.engine.syncRuleTiers();
		return updated;
	}

	testWebhook(): Promise<AlertTestWebhookResponse> {
		return sendTestIncidentWebhook(this.config.getAlertWebhookUrl(), {
			dashboardOrigin:
				this.options.getDashboardOrigin?.() ??
				tailscaleDashboardOrigin() ??
				null,
			fetchImpl: this.options.fetchImpl,
			sleep: this.options.sleep,
		});
	}
}
