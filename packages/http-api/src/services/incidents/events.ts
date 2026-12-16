import type { Config } from "@hov-router/config";
import {
	CODEX_CATALOG_FAMILIES,
	type CodexCatalogEvt,
	type CodexOwnCatalogPublishedEvt,
	catalogSectionForModel,
	getModelFamily,
	isModelPriced,
	isValidModelId,
	isWellFormedConcreteClaudeModelId,
	LATEST_MODEL_BY_FAMILY,
	LIST_PRICE_ERAS,
	selectListPriceEra,
	VALUE_PRICING_VERSION,
} from "@hov-router/core";
import { PRODUCT_NAME } from "@hov-router/core/product-identity";
import type { BunSqlAdapter, UsageWindow } from "@hov-router/database";
import { getProviderModelDefaultOverrides } from "@hov-router/providers";
import type { Account, RequestResponse } from "@hov-router/types";
import {
	type CodexAccountFamilySource,
	resolveCodexAccountFamilyDefault,
} from "../codex-effective-defaults";
import type { IncidentEngine, IncidentSignal } from "./engine";

const HOUR_MS = 60 * 60 * 1_000;
const CLAUDE_MODEL_SHAPE_RE =
	/^claude-(?:(?:opus|sonnet|haiku|fable)(?:-|$)|[a-z]+-\d)/i;

const CODEX_PIN_SOURCE_LABEL: Record<CodexAccountFamilySource, string> = {
	account_mapping_pin: "account model mapping",
	environment_mapping: "environment model mapping",
	global_provider_override: "provider-wide default override",
	account_catalog: "account catalog",
	provider_catalog_borrowed: "borrowed provider catalog",
	compiled_default: "compiled default",
};

interface CodexPinAccountRow {
	id: string;
	name: string;
	provider: string;
	model_mappings: string | null;
	custom_endpoint: string | null;
	created_at: number;
}

function parseTimestamp(timestamp: string | number): number {
	if (typeof timestamp === "number") return timestamp;
	const parsed = Date.parse(timestamp);
	return Number.isFinite(parsed) ? parsed : Date.now();
}

function requestTokenTotal(request: RequestResponse): number {
	return (
		request.totalTokens ??
		(request.inputTokens ?? 0) +
			(request.cacheReadInputTokens ?? 0) +
			(request.cacheCreationInputTokens ?? 0) +
			(request.outputTokens ?? 0)
	);
}

/**
 * Evaluates edge-triggered signals from proxy requests, Codex catalog events,
 * member-notice delivery, and closed-window pricing, feeding them into the
 * single IncidentEngine state machine.
 */
export class IncidentEventBridge {
	private readonly db: BunSqlAdapter;
	private readonly config: Config;
	private readonly engine: IncidentEngine;

	constructor(db: BunSqlAdapter, config: Config, engine: IncidentEngine) {
		this.db = db;
		this.config = config;
		this.engine = engine;
	}

	private async lookupAccountName(accountId: string): Promise<string | null> {
		const row = await this.db.getMain<{ name: string }>(
			"SELECT name FROM accounts WHERE id = ?",
			[accountId],
		);
		return row?.name ?? null;
	}

	async evaluateRequest(request: RequestResponse): Promise<void> {
		const nowMs = parseTimestamp(request.timestamp);
		let accountNameLoaded = false;
		let cachedAccountName: string | null = null;
		const getAccountName = async (): Promise<string | null> => {
			if (!accountNameLoaded) {
				accountNameLoaded = true;
				cachedAccountName = request.accountUsed
					? await this.lookupAccountName(request.accountUsed)
					: null;
			}
			return cachedAccountName;
		};

		// 1. Stale combo override downgrading latest model within same family
		const override = request.comboModelOverride;
		if (override) {
			const family = getModelFamily(override.from);
			if (
				family &&
				getModelFamily(override.to) === family &&
				LATEST_MODEL_BY_FAMILY[family] === override.from
			) {
				await this.engine.observe(
					{
						ruleId: "route.silent_downgrade",
						fingerprint: `route.silent_downgrade:${family}:${override.to}`,
						severity: "warning",
						summary: `${family} combo routing rewrites ${override.from} -> ${override.to} while ${override.from} is the canonical latest model. Update the combo to the '${family}' alias if it should follow latest, or dismiss/snooze if this pin is deliberate.`,
						accountId: request.accountUsed,
						accountName: await getAccountName(),
						model: override.to,
						evidence: {
							family,
							from: override.from,
							to: override.to,
						},
					},
					nowMs,
				);
			}
		}

		// 2. Unknown Claude model (requested, served, or advisor) — 1 advisory per model ID
		const unknownCandidates: Array<
			["requested" | "served" | "advisor", string | undefined]
		> = [
			["requested", request.originalModel ?? request.model],
			["served", request.model],
			...(request.advisorModels ?? []).map((m): ["advisor", string] => [
				"advisor",
				m,
			]),
		];
		const seenModels = new Set<string>();
		for (const [source, model] of unknownCandidates) {
			if (!model || seenModels.has(model)) continue;
			if (!CLAUDE_MODEL_SHAPE_RE.test(model) || isValidModelId(model)) continue;
			seenModels.add(model);
			const family = getModelFamily(model);
			const passthroughNote =
				source === "requested" &&
				family &&
				isWellFormedConcreteClaudeModelId(model)
					? "Same-family bare-alias routes pass it through, but offline pricing, list-price eras, and pickers do not recognize it yet."
					: "Offline pricing, list-price eras, pickers, and family aliases do not recognize it yet.";
			await this.engine.observe(
				{
					ruleId: "catalog.unknown_model",
					fingerprint: `catalog.unknown_model:${model}`,
					severity: "warning",
					title: `Uncatalogued Claude model ${source}: ${model}`,
					summary: `Traffic ${source === "requested" ? "requested" : source === "served" ? "served" : "invoked advisor"} ${model} (missing from CLAUDE_MODEL_IDS). ${passthroughNote} Register it in packages/core/src/models.ts; this advisory auto-resolves on deploy.`,
					accountId: request.accountUsed,
					accountName: await getAccountName(),
					provider: "anthropic",
					model,
					evidence: {
						source,
						family: family ?? "unknown",
					},
				},
				nowMs,
			);
		}

		// 3. Optional budget guards (only queried when threshold > 0)
		const requestTokenThreshold = this.config.getAlertRequestTokens();
		if (requestTokenThreshold > 0) {
			const total = requestTokenTotal(request);
			if (total >= requestTokenThreshold) {
				await this.engine.observe(
					{
						ruleId: "budget.request_tokens",
						fingerprint: `budget.request_tokens:${request.id}`,
						severity: "warning",
						summary: `Request ${request.id} used ${total.toLocaleString("en-US")} tokens, meeting the configured ${requestTokenThreshold.toLocaleString("en-US")} token limit.`,
						accountId: request.accountUsed,
						accountName: await getAccountName(),
						model: request.model ?? null,
						evidence: {
							tokens: total,
							threshold: requestTokenThreshold,
							requestId: request.id,
						},
					},
					nowMs,
				);
			}
		}

		const dailySpendThreshold = this.config.getAlertDailySpendUsd();
		if (dailySpendThreshold > 0) {
			const dayStart = new Date(nowMs);
			dayStart.setHours(0, 0, 0, 0);
			const dayKey = dayStart.toISOString().slice(0, 10);
			const row = await this.db.getMain<{ total: number | null }>(
				`SELECT SUM(COALESCE(cost_usd, 0)) AS total FROM requests WHERE timestamp >= ?`,
				[dayStart.getTime()],
			);
			const total = Number(row?.total) || 0;
			if (total >= dailySpendThreshold) {
				await this.engine.observe(
					{
						ruleId: "budget.daily_spend",
						fingerprint: `budget.daily_spend:${dayKey}`,
						severity: "warning",
						summary: `Today's estimated spend reached $${total.toFixed(2)}, meeting the configured $${dailySpendThreshold.toFixed(2)} daily ceiling.`,
						evidence: {
							spendUsd: Number(total.toFixed(2)),
							thresholdUsd: dailySpendThreshold,
							day: dayKey,
						},
					},
					nowMs,
				);
			}
		}

		const hourlyTokenThreshold = this.config.getAlertTokensPerHour();
		if (hourlyTokenThreshold > 0) {
			const row = await this.db.getMain<{ total: number | null }>(
				`SELECT SUM(COALESCE(total_tokens, 0)) AS total FROM requests WHERE timestamp >= ?`,
				[nowMs - HOUR_MS],
			);
			const total = Number(row?.total) || 0;
			if (total >= hourlyTokenThreshold) {
				await this.engine.observe(
					{
						ruleId: "budget.tokens_per_hour",
						fingerprint: "budget.tokens_per_hour:global",
						severity: "warning",
						summary: `Rolling 1-hour usage reached ${total.toLocaleString("en-US")} tokens, meeting the configured ${hourlyTokenThreshold.toLocaleString("en-US")} token/hour ceiling.`,
						evidence: {
							tokensPerHour: total,
							threshold: hourlyTokenThreshold,
						},
					},
					nowMs,
				);
			} else {
				await this.engine.resolveByFingerprint(
					"budget.tokens_per_hour:global",
					nowMs,
				);
			}
		}
	}

	async evaluateCodexCatalogEvent(
		event: CodexCatalogEvt,
		nowMs: number = Date.now(),
	): Promise<void> {
		switch (event.type) {
			case "role_target_changed":
				// Healthy automatic adoption of a new catalog model is not an incident.
				return;

			case "own_catalog_published": {
				// Fresh catalog publication proves this account's catalog is no longer stale.
				await this.engine.resolveByFingerprint(
					`codex.catalog_stale:${event.accountId}`,
					nowMs,
				);
				await this.reconcileCodexPins(event, nowMs);
				await this.reconcileCodexLineFallbacks(event, nowMs);
				return;
			}

			case "catalog_stale": {
				const minutes = Math.floor(event.ageMs / 60_000);
				await this.engine.observe(
					{
						ruleId: "codex.catalog_stale",
						fingerprint: `codex.catalog_stale:${event.accountId}`,
						severity: "warning",
						summary: `Codex account ${event.accountName}'s model catalog was last refreshed ${minutes} minutes ago and the latest refresh failed. Routing continues on the last-good catalog until refresh succeeds.`,
						accountId: event.accountId,
						accountName: event.accountName,
						provider: "codex",
						evidence: { ageMinutes: minutes },
					},
					nowMs,
				);
				return;
			}

			case "route_role_unavailable": {
				const accountName = event.accountId
					? await this.lookupAccountName(event.accountId)
					: null;
				const summary =
					event.reason === "catalog_role_unavailable"
						? `Route profile ${event.profileId} failed closed: ${accountName ? `Codex account ${accountName} has` : "no account in its pool has"} a target model in its own loaded catalog yet, so the request was refused.`
						: accountName
							? `Route profile ${event.profileId} failed closed: Codex account ${accountName}'s pin disagrees with its own catalog target. Remove the pin to follow the catalog or use an exact-model profile.`
							: `Route profile ${event.profileId} failed closed: no account in its pool has a matching model in its own catalog, so the request was refused.`;
				await this.engine.observe(
					{
						ruleId: "route.failed_closed",
						fingerprint: `route.failed_closed:${event.profileId}:${event.accountId ?? "pool"}:${event.reason}`,
						severity: "warning",
						title: `Route profile ${event.profileId} failed closed`,
						summary,
						accountId: event.accountId ?? null,
						accountName,
						provider: "codex",
						evidence: {
							profileId: event.profileId,
							reason: event.reason,
						},
					},
					nowMs,
				);
				return;
			}

			case "identity_record_stale": {
				const detail =
					event.error === "stale_record"
						? `verified Codex CLI version record is past freshness${event.verifiedAt ? ` (last verified ${event.verifiedAt})` : ""}`
						: event.error === "unavailable_record"
							? "configured verified Codex CLI version record is missing"
							: event.error === "invalid_record"
								? "configured verified Codex CLI version record is invalid"
								: "configured verified Codex CLI version path is not a valid absolute path";
				await this.engine.observe(
					{
						ruleId: "codex.identity_stale",
						fingerprint: `codex.identity_stale:${event.error}`,
						severity: "warning",
						summary: `The ${detail}. ${PRODUCT_NAME} continues advertising Codex CLI version ${event.version}; check the managed Codex updater.`,
						provider: "codex",
						evidence: {
							error: event.error,
							version: event.version,
							verifiedAt: event.verifiedAt ?? null,
						},
					},
					nowMs,
				);
				return;
			}
		}
	}

	/**
	 * One incident per account and family while its catalog lacks the family's
	 * line. The fingerprint is stable, so repeated publications of the same gap
	 * update one row instead of raising another, and a catalog that regains the
	 * line closes it.
	 */
	private async reconcileCodexLineFallbacks(
		event: CodexOwnCatalogPublishedEvt,
		nowMs: number,
	): Promise<void> {
		const signals: IncidentSignal[] = event.slotFallbackFamilies.map(
			(family) => ({
				ruleId: "codex.family_line_missing",
				fingerprint: `codex.family_line_missing:${event.accountId}:${family}`,
				severity: "warning",
				summary: `Codex account ${event.accountName}'s own catalog has no model in the line ${family} follows, so ${family} takes a catalog slot (${event.roleTargets[family] ?? "none"}) instead of the newest model of its line.`,
				accountId: event.accountId,
				accountName: event.accountName,
				provider: "codex",
				evidence: {
					family,
					slotTarget: event.roleTargets[family] ?? null,
				},
			}),
		);
		await this.engine.reconcileRulePrefix(
			"codex.family_line_missing",
			`codex.family_line_missing:${event.accountId}:`,
			signals,
			nowMs,
		);
	}

	private async reconcileCodexPins(
		event: CodexOwnCatalogPublishedEvt,
		nowMs: number,
	): Promise<void> {
		const row = await this.db.getMain<CodexPinAccountRow>(
			`SELECT id, name, provider, model_mappings, custom_endpoint, created_at
			 FROM accounts WHERE id = ?`,
			[event.accountId],
		);
		if (!row || row.provider !== "codex") return;
		const account = row as unknown as Account;
		const offered = new Set(event.models);
		const globalOverrides = getProviderModelDefaultOverrides().codex;
		const signals: IncidentSignal[] = [];

		for (const family of CODEX_CATALOG_FAMILIES) {
			const target = event.roleTargets[family];
			if (!target) continue;
			const attribution = resolveCodexAccountFamilyDefault(account, family, {
				globalOverride: globalOverrides?.[family],
				catalog: { source: "own" },
			});
			if (!attribution.pinned) continue;
			const pin = attribution.effectiveModel;
			if (pin === target || offered.has(pin)) continue;
			// Only unavailable pins are incidents; an intentional superseded pin is fine.
			const source = CODEX_PIN_SOURCE_LABEL[attribution.source];
			signals.push({
				ruleId: "codex.pin_unavailable",
				fingerprint: `codex.pin_unavailable:${row.id}:${family}`,
				severity: "warning",
				summary: `Codex account ${row.name} pins ${family} to ${pin} (${source}), which is no longer offered in its fresh catalog (current target: ${target}). Update or clear the pin.`,
				accountId: row.id,
				accountName: row.name,
				provider: "codex",
				model: pin,
				evidence: {
					family,
					pinnedModel: pin,
					catalogTarget: target,
					source,
				},
			});
		}

		await this.engine.reconcileRulePrefix(
			"codex.pin_unavailable",
			`codex.pin_unavailable:${row.id}:`,
			signals,
			nowMs,
		);
	}

	async handleMemberNoticeDeliveryFailed(
		status: string,
		nowMs: number = Date.now(),
	): Promise<void> {
		const hint =
			status === "401"
				? " HTTP 401 indicates a signing-secret mismatch between MEMBER_NOTICE_SIGNING_SECRET and BroBot."
				: "";
		await this.engine.observe(
			{
				ruleId: "integration.member_notice_failed",
				fingerprint: "integration.member_notice_failed:brobot",
				severity: "warning",
				summary: `BroBot member-notice intake refused a signed notice (status: ${status}); it will not be retried.${hint}`,
				evidence: { status },
			},
			nowMs,
		);
	}

	async handleMemberNoticeDelivered(nowMs: number = Date.now()): Promise<void> {
		await this.engine.resolveByFingerprint(
			"integration.member_notice_failed:brobot",
			nowMs,
		);
	}

	async evaluateClosedWindowPricing(
		window: UsageWindow,
		accountName: string,
		nowMs: number = Date.now(),
	): Promise<void> {
		const tokenFields = [
			"inputTokens",
			"cacheReadInputTokens",
			"cacheCreationInputTokens",
			"outputTokens",
		] as const;
		for (const [model, raw] of Object.entries(window.modelBreakdown ?? {})) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const entry = raw as Record<string, unknown>;
			if (entry.valueUsd !== null) continue;
			if (catalogSectionForModel(model) === null) continue;
			let tokens = 0;
			for (const field of tokenFields) {
				const value = entry[field];
				if (typeof value === "number" && Number.isFinite(value) && value > 0) {
					tokens += value;
				}
			}
			if (tokens === 0) continue;
			if (!(await isModelPriced(model))) continue;

			const eras = LIST_PRICE_ERAS[model] ?? [];
			const cause =
				eras.length === 0
					? `LIST_PRICE_ERAS has no era for ${model}`
					: !selectListPriceEra(model, window.startedAt)
						? `${model}'s first list-price era starts after the window opened`
						: `${model}'s list-price era is missing a required tier or cache-write rate`;
			const version = window.projectionVersion ?? VALUE_PRICING_VERSION;
			await this.engine.observe(
				{
					ruleId: "catalog.unpriced_window",
					fingerprint: `catalog.unpriced_window:${model}`,
					severity: "warning",
					title: `Unpriced tokens for ${model}`,
					summary: `${accountName}'s ${window.windowKey} window closed with ${tokens.toLocaleString("en-US")} unpriced ${model} tokens (${cause}). Add or extend the era in packages/core/src/value-pricing.ts and bump VALUE_PRICING_VERSION (${version}).`,
					accountName,
					model,
					evidence: {
						tokens,
						windowKey: window.windowKey,
						pricingVersion: version,
					},
				},
				nowMs,
			);
		}
	}
}
