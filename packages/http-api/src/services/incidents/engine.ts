import { randomUUID } from "node:crypto";
import type { Config } from "@hov-router/config";
import { alertEvents } from "@hov-router/core";
import type { BunSqlAdapter } from "@hov-router/database";
import { Logger } from "@hov-router/logger";
import type {
	AlertsCounts,
	AlertsListResponse,
	Incident,
	IncidentAction,
	IncidentEvidence,
	IncidentRuleId,
	IncidentRuleSummary,
	IncidentSeverity,
	IncidentStatus,
	IncidentTier,
} from "@hov-router/types";
import { tailscaleDashboardOrigin } from "../tailscale-dashboard-auth";
import {
	classifyWebhookKind,
	deliverIncidentWebhook,
	type WebhookFetch,
} from "./discord";
import {
	getRuleDefinition,
	listRuleDefinitions,
	resolveEffectiveRuleTier,
} from "./registry";

const log = new Logger("IncidentEngine");

const RESOLVED_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const MAX_RESOLVED_HISTORY = 500;

interface IncidentRow {
	id: string;
	fingerprint: string;
	rule_id: IncidentRuleId;
	category: Incident["category"];
	tier: Exclude<IncidentTier, "off">;
	severity: IncidentSeverity;
	status: IncidentStatus;
	title: string;
	summary: string;
	blast_radius: string | null;
	action_label: string | null;
	action_href: string | null;
	account_id: string | null;
	account_name: string | null;
	provider: string | null;
	model: string | null;
	evidence_json: string;
	occurrences: number;
	flap_count: number;
	first_seen_at: number;
	opened_at: number | null;
	last_seen_at: number;
	resolved_at: number | null;
	acknowledged_at: number | null;
	snoozed_until: number | null;
	notified_at: number | null;
	resolved_notified_at: number | null;
	discord_message_id: string | null;
	delivery_error: string | null;
}

export interface IncidentSignal {
	ruleId: IncidentRuleId;
	/** Stable identity for this specific fault (e.g. `account.auth_required:<accountId>`). */
	fingerprint: string;
	severity?: IncidentSeverity;
	title?: string;
	summary: string;
	blastRadius?: string | null;
	action?: IncidentAction | null;
	accountId?: string | null;
	accountName?: string | null;
	provider?: string | null;
	model?: string | null;
	evidence?: IncidentEvidence;
}

export type ObserveOutcome =
	| { kind: "ignored" }
	| { kind: "inhibited" }
	| { kind: "pending"; incident: Incident }
	| { kind: "opened"; incident: Incident }
	| { kind: "updated"; incident: Incident; escalated: boolean };

export interface IncidentEngineOptions {
	fetchImpl?: WebhookFetch;
	sleep?: (ms: number) => Promise<void>;
	getDashboardOrigin?: () => string | null;
	/** Set true in tests to await webhook delivery synchronously before returning. */
	awaitDeliveries?: boolean;
}

function parseEvidence(raw: string | null | undefined): IncidentEvidence {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as IncidentEvidence;
		}
	} catch {
		// Corrupted JSON falls back cleanly to empty evidence.
	}
	return {};
}

function toIncident(row: IncidentRow): Incident {
	return {
		id: row.id,
		fingerprint: row.fingerprint,
		ruleId: row.rule_id,
		category: row.category,
		tier: row.tier,
		severity: row.severity,
		status: row.status,
		title: row.title,
		summary: row.summary,
		blastRadius: row.blast_radius,
		action:
			row.action_label && row.action_href
				? { label: row.action_label, href: row.action_href }
				: null,
		accountId: row.account_id,
		accountName: row.account_name,
		provider: row.provider,
		model: row.model,
		evidence: parseEvidence(row.evidence_json),
		occurrences: Number(row.occurrences) || 1,
		flapCount: Number(row.flap_count) || 0,
		firstSeenAt: Number(row.first_seen_at),
		openedAt: row.opened_at == null ? null : Number(row.opened_at),
		lastSeenAt: Number(row.last_seen_at),
		resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
		acknowledgedAt:
			row.acknowledged_at == null ? null : Number(row.acknowledged_at),
		snoozedUntil: row.snoozed_until == null ? null : Number(row.snoozed_until),
		notifiedAt: row.notified_at == null ? null : Number(row.notified_at),
		resolvedNotifiedAt:
			row.resolved_notified_at == null
				? null
				: Number(row.resolved_notified_at),
		discordMessageId: row.discord_message_id,
		deliveryError: row.delivery_error,
	};
}

function isSnoozed(incident: Incident, nowMs: number): boolean {
	return incident.snoozedUntil !== null && incident.snoozedUntil > nowMs;
}

function isSeverityEscalation(
	prev: IncidentSeverity,
	next: IncidentSeverity,
): boolean {
	return prev === "warning" && next === "critical";
}

/**
 * Durable stateful Incident Engine backed by SQLite's `incidents` table.
 *
 * Guarantees at most one active (`pending` or `open`) incident per fingerprint
 * via the partial unique index `idx_incidents_active_fingerprint`, supports
 * hold-down (`for:`), blast-radius escalation, upstream inhibition, flap
 * hysteresis, snoozing, and live-updating Discord embeds.
 */
export class IncidentEngine {
	private readonly db: BunSqlAdapter;
	private readonly config: Config;
	private readonly options: IncidentEngineOptions;
	private readonly pendingDeliveries = new Set<Promise<void>>();
	private deliveryAbort = new AbortController();

	constructor(
		db: BunSqlAdapter,
		config: Config,
		options: IncidentEngineOptions = {},
	) {
		this.db = db;
		this.config = config;
		this.options = options;
	}

	async drainDeliveries(): Promise<void> {
		await Promise.allSettled([...this.pendingDeliveries]);
	}

	abortDeliveries(): void {
		this.deliveryAbort.abort();
		this.deliveryAbort = new AbortController();
	}

	private async isInhibited(
		ruleId: IncidentRuleId,
		provider: string | null | undefined,
	): Promise<boolean> {
		if (!provider) return false;
		const rule = getRuleDefinition(ruleId);
		if (!rule.inhibitedByUpstreamUnreachable) return false;
		const row = await this.db.getMain<{ id: string }>(
			`SELECT id FROM incidents
			 WHERE rule_id = 'upstream.unreachable' AND provider = ? AND status = 'open'
			 LIMIT 1`,
			[provider],
		);
		return row != null;
	}

	private async recentResolvedEpisode(
		fingerprint: string,
		sinceMs: number,
	): Promise<{ flapCount: number } | null> {
		const row = await this.db.getMain<{ flap_count: number }>(
			`SELECT flap_count FROM incidents
			 WHERE fingerprint = ? AND status = 'resolved' AND resolved_at >= ?
			 ORDER BY resolved_at DESC LIMIT 1`,
			[fingerprint, sinceMs],
		);
		if (!row) return null;
		return { flapCount: Number(row.flap_count) || 0 };
	}

	async observe(
		signal: IncidentSignal,
		nowMs: number = Date.now(),
	): Promise<ObserveOutcome> {
		const rule = getRuleDefinition(signal.ruleId);
		const overrides = this.config.getAlertRuleOverrides();
		const { tier } = resolveEffectiveRuleTier(
			signal.ruleId,
			overrides,
			this.config,
		);
		if (tier === "off") return { kind: "ignored" };

		const provider = signal.provider ?? null;
		if (await this.isInhibited(signal.ruleId, provider)) {
			return { kind: "inhibited" };
		}

		const severity = signal.severity ?? rule.defaultSeverity;
		const title = signal.title ?? rule.title;
		const action =
			signal.action === undefined ? rule.defaultAction : signal.action;
		const blastRadius = signal.blastRadius ?? null;
		const accountId = signal.accountId ?? null;
		const accountName = signal.accountName ?? null;
		const model = signal.model ?? null;
		const evidenceJson = JSON.stringify(signal.evidence ?? {});

		const existingRow = await this.db.getMain<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE fingerprint = ? AND status IN ('pending', 'open')
			 LIMIT 1`,
			[signal.fingerprint],
		);

		if (!existingRow) {
			const recent =
				rule.reopenGraceMs > 0
					? await this.recentResolvedEpisode(
							signal.fingerprint,
							nowMs - rule.reopenGraceMs,
						)
					: null;
			const flapCount = recent ? recent.flapCount + 1 : 0;
			const suppressInitialPageForFlap =
				recent !== null && severity !== "critical";
			const initialStatus: IncidentStatus =
				tier === "page" && rule.holdDownMs > 0 ? "pending" : "open";
			const openedAt = initialStatus === "open" ? nowMs : null;
			const id = randomUUID();

			const inserted = await this.db.runWithChanges(
				`INSERT OR IGNORE INTO incidents (
					id, fingerprint, rule_id, category, tier, severity, status,
					title, summary, blast_radius, action_label, action_href,
					account_id, account_name, provider, model, evidence_json,
					occurrences, flap_count, first_seen_at, opened_at, last_seen_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
				[
					id,
					signal.fingerprint,
					signal.ruleId,
					rule.category,
					tier,
					severity,
					initialStatus,
					title,
					signal.summary,
					blastRadius,
					action?.label ?? null,
					action?.href ?? null,
					accountId,
					accountName,
					provider,
					model,
					evidenceJson,
					flapCount,
					nowMs,
					openedAt,
					nowMs,
				],
			);

			if (inserted === 0) {
				// Lost concurrent insert race against the partial unique index;
				// re-run observe so the winning row receives this observation.
				return this.observe(signal, nowMs);
			}

			const created = await this.getById(id);
			if (!created) return { kind: "ignored" };
			if (initialStatus === "pending") {
				return { kind: "pending", incident: created };
			}
			alertEvents.emit("event", {
				type: "incident",
				action: "opened",
				payload: created,
			});
			if (tier === "page" && !suppressInitialPageForFlap) {
				await this.dispatchWebhook("opened", created, nowMs);
				return {
					kind: "opened",
					incident: (await this.getById(id)) ?? created,
				};
			}
			return { kind: "opened", incident: created };
		}

		const prev = toIncident(existingRow);
		const maturedFromPending =
			prev.status === "pending" &&
			(tier !== "page" ||
				rule.holdDownMs <= 0 ||
				nowMs - prev.firstSeenAt >= rule.holdDownMs);
		const nextStatus: IncidentStatus = maturedFromPending
			? "open"
			: prev.status;
		const nextOpenedAt = maturedFromPending ? nowMs : prev.openedAt;
		const escalated =
			prev.status === "open" &&
			(isSeverityEscalation(prev.severity, severity) ||
				(prev.tier === "advisory" && tier === "page"));

		await this.db.run(
			`UPDATE incidents
			 SET tier = ?, severity = ?, status = ?, title = ?, summary = ?,
			     blast_radius = ?, action_label = ?, action_href = ?,
			     account_id = ?, account_name = ?, provider = ?, model = ?,
			     evidence_json = ?, occurrences = occurrences + 1,
			     opened_at = ?, last_seen_at = ?
			 WHERE id = ?`,
			[
				tier,
				severity,
				nextStatus,
				title,
				signal.summary,
				blastRadius,
				action?.label ?? null,
				action?.href ?? null,
				accountId,
				accountName,
				provider,
				model,
				evidenceJson,
				nextOpenedAt,
				nowMs,
				prev.id,
			],
		);

		const updated = (await this.getById(prev.id)) ?? prev;
		if (maturedFromPending) {
			alertEvents.emit("event", {
				type: "incident",
				action: "opened",
				payload: updated,
			});
			if (tier === "page" && !isSnoozed(updated, nowMs)) {
				await this.dispatchWebhook("opened", updated, nowMs);
				return {
					kind: "opened",
					incident: (await this.getById(prev.id)) ?? updated,
				};
			}
			return { kind: "opened", incident: updated };
		}
		if (nextStatus === "pending") {
			return { kind: "pending", incident: updated };
		}
		if (escalated) {
			alertEvents.emit("event", {
				type: "incident",
				action: "updated",
				payload: updated,
			});
			if (tier === "page" && !isSnoozed(updated, nowMs)) {
				const event = updated.notifiedAt === null ? "opened" : "updated";
				await this.dispatchWebhook(event, updated, nowMs);
				return {
					kind: "updated",
					incident: (await this.getById(prev.id)) ?? updated,
					escalated,
				};
			}
		}
		return {
			kind: "updated",
			incident: updated,
			escalated,
		};
	}

	async resolveByFingerprint(
		fingerprint: string,
		nowMs: number = Date.now(),
	): Promise<Incident | null> {
		const row = await this.db.getMain<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE fingerprint = ? AND status IN ('pending', 'open')
			 LIMIT 1`,
			[fingerprint],
		);
		if (!row) return null;
		return this.closeRow(row, nowMs);
	}

	async resolveById(id: string, nowMs: number = Date.now()): Promise<boolean> {
		const row = await this.db.getMain<IncidentRow>(
			`SELECT * FROM incidents WHERE id = ? AND status IN ('pending', 'open')`,
			[id],
		);
		if (!row) return false;
		await this.closeRow(row, nowMs);
		return true;
	}

	private async closeRow(
		row: IncidentRow,
		nowMs: number,
	): Promise<Incident | null> {
		if (row.status === "pending") {
			// A transient condition that cleared during hold-down leaves zero trace.
			await this.db.run("DELETE FROM incidents WHERE id = ?", [row.id]);
			return null;
		}
		const changes = await this.db.runWithChanges(
			`UPDATE incidents
			 SET status = 'resolved', resolved_at = ?, last_seen_at = ?
			 WHERE id = ? AND status = 'open'`,
			[nowMs, Math.max(nowMs, Number(row.last_seen_at)), row.id],
		);
		if (changes === 0) return null;
		const resolved = await this.getById(row.id);
		if (!resolved) return null;
		alertEvents.emit("event", {
			type: "incident",
			action: "resolved",
			payload: resolved,
		});
		if (resolved.notifiedAt !== null && resolved.resolvedNotifiedAt === null) {
			await this.dispatchWebhook("resolved", resolved, nowMs);
			return (await this.getById(row.id)) ?? resolved;
		}
		return resolved;
	}

	/**
	 * Level-triggered reconciliation for one rule: every currently active signal
	 * is observed, and every previously active row for that rule absent from
	 * `activeSignals` (and not listed in `deferredResolveFingerprints`) is
	 * auto-resolved.
	 */
	async reconcileRule(
		ruleId: IncidentRuleId,
		activeSignals: readonly IncidentSignal[],
		nowMs: number = Date.now(),
		deferredResolveFingerprints?: ReadonlySet<string>,
	): Promise<void> {
		const activeFingerprints = new Set<string>();
		for (const signal of activeSignals) {
			activeFingerprints.add(signal.fingerprint);
			await this.observe(signal, nowMs);
		}
		const existing = await this.db.queryMain<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE rule_id = ? AND status IN ('pending', 'open')`,
			[ruleId],
		);
		for (const row of existing) {
			if (
				!activeFingerprints.has(row.fingerprint) &&
				!deferredResolveFingerprints?.has(row.fingerprint)
			) {
				await this.closeRow(row, nowMs);
			}
		}
	}

	/**
	 * Resolve active rows matching a rule whose fingerprint starts with a prefix
	 * (e.g. reconciling a single account's Codex pins on own_catalog_published).
	 */
	async reconcileRulePrefix(
		ruleId: IncidentRuleId,
		fingerprintPrefix: string,
		activeSignals: readonly IncidentSignal[],
		nowMs: number = Date.now(),
	): Promise<void> {
		const activeFingerprints = new Set<string>();
		for (const signal of activeSignals) {
			activeFingerprints.add(signal.fingerprint);
			await this.observe(signal, nowMs);
		}
		const existing = await this.db.queryMain<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE rule_id = ? AND status IN ('pending', 'open')`,
			[ruleId],
		);
		for (const row of existing) {
			if (
				row.fingerprint.startsWith(fingerprintPrefix) &&
				!activeFingerprints.has(row.fingerprint)
			) {
				await this.closeRow(row, nowMs);
			}
		}
	}

	/**
	 * Auto-resolve quiet event-triggered incidents (such as `route.failed_closed`)
	 * that have not re-occurred within `quietWindowMs`.
	 */
	async resolveStaleForRule(
		ruleId: IncidentRuleId,
		quietWindowMs: number,
		nowMs: number = Date.now(),
	): Promise<void> {
		const cutoff = nowMs - quietWindowMs;
		const stale = await this.db.queryMain<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE rule_id = ? AND status IN ('pending', 'open') AND last_seen_at <= ?`,
			[ruleId, cutoff],
		);
		for (const row of stale) {
			await this.closeRow(row, nowMs);
		}
	}

	/**
	 * Apply config tier changes to open/pending rows immediately:
	 * - A rule turned `off` clears pending rows and resolves open rows silently.
	 * - A rule switched between `page` and `advisory` updates open row tiers.
	 */
	async syncRuleTiers(nowMs: number = Date.now()): Promise<void> {
		const overrides = this.config.getAlertRuleOverrides();
		const activeRows = await this.db.queryMain<IncidentRow>(
			`SELECT * FROM incidents WHERE status IN ('pending', 'open')`,
		);
		for (const row of activeRows) {
			const { tier } = resolveEffectiveRuleTier(
				row.rule_id,
				overrides,
				this.config,
			);
			if (tier === "off") {
				if (row.status === "pending") {
					await this.db.run("DELETE FROM incidents WHERE id = ?", [row.id]);
				} else {
					await this.db.run(
						`UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ?`,
						[nowMs, row.id],
					);
				}
			} else if (row.tier !== tier) {
				await this.db.run(`UPDATE incidents SET tier = ? WHERE id = ?`, [
					tier,
					row.id,
				]);
			}
		}
		alertEvents.emit("event", { type: "incident", action: "config" });
	}

	async acknowledge(id: string, nowMs: number = Date.now()): Promise<boolean> {
		const changes = await this.db.runWithChanges(
			`UPDATE incidents SET acknowledged_at = COALESCE(acknowledged_at, ?)
			 WHERE id = ? AND status = 'open'`,
			[nowMs, id],
		);
		if (changes === 0) return false;
		const updated = await this.getById(id);
		alertEvents.emit("event", {
			type: "incident",
			action: "acknowledged",
			payload: updated ?? undefined,
		});
		return true;
	}

	async acknowledgeAll(nowMs: number = Date.now()): Promise<number> {
		const changes = await this.db.runWithChanges(
			`UPDATE incidents SET acknowledged_at = ?
			 WHERE status = 'open' AND acknowledged_at IS NULL`,
			[nowMs],
		);
		if (changes > 0) {
			alertEvents.emit("event", { type: "incident", action: "acknowledged" });
		}
		return changes;
	}

	async snooze(
		id: string,
		until: number | null,
		_nowMs: number = Date.now(),
	): Promise<boolean> {
		const changes = await this.db.runWithChanges(
			`UPDATE incidents SET snoozed_until = ?
			 WHERE id = ? AND status = 'open'`,
			[until, id],
		);
		if (changes === 0) return false;
		const updated = await this.getById(id);
		alertEvents.emit("event", {
			type: "incident",
			action: "snoozed",
			payload: updated ?? undefined,
		});
		return true;
	}

	async list(
		limit = 100,
		nowMs: number = Date.now(),
	): Promise<AlertsListResponse> {
		const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
		const openRows = await this.db.queryOffThread<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE status = 'open'
			 ORDER BY
			   CASE tier WHEN 'page' THEN 0 ELSE 1 END ASC,
			   CASE severity WHEN 'critical' THEN 0 ELSE 1 END ASC,
			   last_seen_at DESC`,
			[],
			"bulk",
		);
		const resolvedRows = await this.db.queryOffThread<IncidentRow>(
			`SELECT * FROM incidents
			 WHERE status = 'resolved'
			 ORDER BY resolved_at DESC
			 LIMIT ?`,
			[safeLimit],
			"bulk",
		);

		const openIncidents = openRows.map(toIncident);
		const resolvedIncidents = resolvedRows.map(toIncident);
		const incidents = [...openIncidents, ...resolvedIncidents];

		const openByRule = new Map<IncidentRuleId, number>();
		const counts: AlertsCounts = {
			attention: 0,
			active: 0,
			advisories: 0,
			resolved: resolvedIncidents.length,
		};

		for (const incident of openIncidents) {
			openByRule.set(
				incident.ruleId,
				(openByRule.get(incident.ruleId) ?? 0) + 1,
			);
			if (incident.tier === "page") {
				counts.active++;
				if (incident.acknowledgedAt === null && !isSnoozed(incident, nowMs)) {
					counts.attention++;
				}
			} else {
				counts.advisories++;
			}
		}

		const overrides = this.config.getAlertRuleOverrides();
		const rules: IncidentRuleSummary[] = listRuleDefinitions().map((def) => {
			const { tier, overridden } = resolveEffectiveRuleTier(
				def.id,
				overrides,
				this.config,
			);
			return {
				id: def.id,
				category: def.category,
				title: def.title,
				description: def.description,
				defaultTier: def.defaultTier,
				effectiveTier: tier,
				overridden,
				defaultSeverity: def.defaultSeverity,
				holdDownMs: def.holdDownMs,
				autoResolves: def.autoResolves,
				openCount: openByRule.get(def.id) ?? 0,
			};
		});

		const webhookUrl = this.config.getAlertWebhookUrl();
		const lastErrorRow = await this.db.getMain<{ delivery_error: string }>(
			`SELECT delivery_error FROM incidents
			 WHERE delivery_error IS NOT NULL
			 ORDER BY last_seen_at DESC LIMIT 1`,
		);

		return {
			incidents,
			counts,
			rules,
			webhook: {
				configured: webhookUrl.trim().length > 0,
				kind: classifyWebhookKind(webhookUrl),
				lastError: lastErrorRow?.delivery_error ?? null,
			},
		};
	}

	async pruneOldResolved(nowMs: number = Date.now()): Promise<number> {
		const cutoff = nowMs - RESOLVED_HISTORY_RETENTION_MS;
		const byAge = await this.db.runWithChanges(
			`DELETE FROM incidents WHERE status = 'resolved' AND resolved_at < ?`,
			[cutoff],
		);
		const byCap = await this.db.runWithChanges(
			`DELETE FROM incidents
			 WHERE id IN (
			   SELECT id FROM incidents
			   WHERE status = 'resolved'
			   ORDER BY resolved_at DESC
			   LIMIT -1 OFFSET ?
			 )`,
			[MAX_RESOLVED_HISTORY],
		);
		return byAge + byCap;
	}

	async getById(id: string): Promise<Incident | null> {
		const row = await this.db.getMain<IncidentRow>(
			`SELECT * FROM incidents WHERE id = ?`,
			[id],
		);
		return row ? toIncident(row) : null;
	}

	private async dispatchWebhook(
		event: "opened" | "updated" | "resolved",
		incident: Incident,
		nowMs: number,
	): Promise<void> {
		const webhookUrl = this.config.getAlertWebhookUrl().trim();
		if (!webhookUrl) return;

		const run = async () => {
			try {
				const dashboardOrigin =
					this.options.getDashboardOrigin?.() ??
					tailscaleDashboardOrigin() ??
					null;
				const result = await deliverIncidentWebhook(
					webhookUrl,
					event,
					incident,
					{
						dashboardOrigin,
						fetchImpl: this.options.fetchImpl,
						sleep: this.options.sleep,
						signal: this.deliveryAbort.signal,
					},
				);
				if (result.ok) {
					if (event === "resolved") {
						await this.db.run(
							`UPDATE incidents
							 SET resolved_notified_at = ?, discord_message_id = COALESCE(?, discord_message_id), delivery_error = NULL
							 WHERE id = ?`,
							[nowMs, result.discordMessageId ?? null, incident.id],
						);
					} else {
						await this.db.run(
							`UPDATE incidents
							 SET notified_at = COALESCE(notified_at, ?), discord_message_id = COALESCE(?, discord_message_id), delivery_error = NULL
							 WHERE id = ?`,
							[nowMs, result.discordMessageId ?? null, incident.id],
						);
					}
				} else {
					await this.db.run(
						`UPDATE incidents SET delivery_error = ? WHERE id = ?`,
						[result.error ?? "Delivery failed", incident.id],
					);
				}
			} catch {
				log.warn(`Incident webhook dispatch failed for ${incident.ruleId}`);
			}
		};

		const promise = run();
		this.pendingDeliveries.add(promise);
		void promise.finally(() => {
			this.pendingDeliveries.delete(promise);
		});
		if (this.options.awaitDeliveries) {
			await promise;
		}
	}
}
