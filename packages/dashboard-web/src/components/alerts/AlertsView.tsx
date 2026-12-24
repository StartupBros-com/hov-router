import type {
	Incident,
	IncidentCategory,
	IncidentRuleId,
	IncidentRuleSummary,
	IncidentSeverity,
	IncidentTier,
} from "@hov-router/types";
import { useQueryClient } from "@tanstack/react-query";
import {
	ArrowUpRight,
	BellOff,
	Check,
	CheckCheck,
	CheckCircle2,
	Clock,
	type LucideIcon,
	OctagonAlert,
	Send,
	TriangleAlert,
	Wrench,
} from "lucide-react";
import React, { useMemo, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import {
	useAcknowledgeAlert,
	useAcknowledgeAllAlerts,
	useAlerts,
	useAlertsConfig,
	useResolveAlert,
	useSnoozeAlert,
	useTestAlertWebhook,
	useUpdateAlertsConfig,
} from "../../hooks/queries";
import { useAlertStream } from "../../hooks/useAlertStream";
import { useApiError } from "../../hooks/useApiError";
import { formatElapsed } from "../../lib/alert-attention";
import { queryKeys } from "../../lib/query-keys";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader } from "../ui/card";
import { EventTime } from "../ui/event-time";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Notice } from "../ui/notice";
import { EmptyState, ErrorState, LoadingState } from "../ui/state";
import { type PillTone, StatusPill } from "../ui/status-pill";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";

const SEVERITY_META: Record<
	IncidentSeverity,
	{ label: string; tone: PillTone; icon: LucideIcon; iconClass: string }
> = {
	critical: {
		label: "Critical",
		tone: "danger",
		icon: OctagonAlert,
		iconClass: "text-(--danger)",
	},
	warning: {
		label: "Warning",
		tone: "warning",
		icon: TriangleAlert,
		iconClass: "text-(--warning)",
	},
};

const CATEGORY_LABEL: Record<IncidentCategory, string> = {
	account: "Accounts",
	pool: "Pools",
	routing: "Routing",
	runtime: "Runtime & Storage",
	catalog: "Catalog & Pricing",
	integration: "Integrations",
	budget: "Budgets",
};

const TIER_OPTIONS: ReadonlyArray<{
	value: IncidentTier;
	label: string;
}> = [
	{ value: "page", label: "Page" },
	{ value: "advisory", label: "Advisory" },
	{ value: "off", label: "Off" },
];

function ActionLink({ href, label }: { href: string; label: string }) {
	const inRouter = useInRouterContext();
	const classes =
		"inline-flex items-center gap-1 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground transition-colors";
	if (inRouter) {
		return (
			<Link to={href} className={classes}>
				{label}
				<ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
			</Link>
		);
	}
	return (
		<a href={href} className={classes}>
			{label}
			<ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
		</a>
	);
}

function IncidentCard({
	incident,
	now,
	onAck,
	onSnooze,
	onResolve,
	busy,
}: {
	incident: Incident;
	now: number;
	onAck: (id: string) => void;
	onSnooze: (id: string, durationMinutes: number) => void;
	onResolve: (id: string) => void;
	busy: boolean;
}) {
	const resolved = incident.status === "resolved";
	const snoozed =
		!resolved && incident.snoozedUntil !== null && incident.snoozedUntil > now;
	const severity = SEVERITY_META[incident.severity] ?? SEVERITY_META.warning;
	const Icon = resolved
		? CheckCircle2
		: incident.tier === "advisory"
			? Wrench
			: severity.icon;
	const iconClass = resolved
		? "text-(--success)"
		: incident.tier === "advisory"
			? "text-(--info)"
			: severity.iconClass;

	const start = incident.openedAt ?? incident.firstSeenAt;
	const durationLabel = resolved
		? formatElapsed(
				Math.max(0, (incident.resolvedAt ?? incident.lastSeenAt) - start),
			)
		: formatElapsed(Math.max(0, now - start));

	return (
		<Card>
			<CardHeader className="pb-3">
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-0 flex-1 space-y-1.5">
						<div className="flex flex-wrap items-center gap-2">
							<Icon
								aria-hidden="true"
								className={`h-4 w-4 shrink-0 ${iconClass}`}
							/>
							<span className="font-medium">{incident.title}</span>
							{resolved ? (
								<StatusPill tone="success">Resolved</StatusPill>
							) : incident.tier === "advisory" ? (
								<StatusPill tone="info">Advisory</StatusPill>
							) : (
								<StatusPill tone={severity.tone}>{severity.label}</StatusPill>
							)}
							{snoozed && (
								<StatusPill tone="neutral">
									<BellOff className="h-3 w-3" aria-hidden="true" />
									Snoozed
								</StatusPill>
							)}
							{!resolved && incident.acknowledgedAt !== null && !snoozed && (
								<Badge variant="outline">Acknowledged</Badge>
							)}
						</div>
						<p className="text-sm text-muted-foreground break-words">
							{incident.summary}
						</p>
						{incident.blastRadius && !resolved && (
							<p className="text-xs font-medium text-foreground">
								Pool impact: {incident.blastRadius}
							</p>
						)}
						<div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-muted-foreground">
							{incident.accountName && (
								<Badge variant="secondary">{incident.accountName}</Badge>
							)}
							{incident.provider && (
								<Badge variant="outline">{incident.provider}</Badge>
							)}
							{incident.model && (
								<Badge variant="outline">{incident.model}</Badge>
							)}
							<span>
								{resolved
									? `Resolved after ${durationLabel}`
									: `Open for ${durationLabel}`}
							</span>
							{incident.occurrences > 1 && (
								<span>· seen {incident.occurrences}×</span>
							)}
							{incident.deliveryError && !resolved && (
								<span className="text-(--danger)">
									· Webhook error: {incident.deliveryError}
								</span>
							)}
						</div>
					</div>
				</div>
			</CardHeader>
			<CardContent className="flex flex-wrap items-center justify-between gap-2 pb-3 pt-0 text-xs text-muted-foreground">
				<div className="flex flex-wrap items-center gap-2">
					<EventTime
						value={
							resolved ? (incident.resolvedAt ?? incident.lastSeenAt) : start
						}
					/>
					<span className="font-mono text-[11px]">{incident.ruleId}</span>
				</div>
				{!resolved && (
					<div className="flex flex-wrap items-center gap-1.5">
						{incident.action && (
							<ActionLink
								href={incident.action.href}
								label={incident.action.label}
							/>
						)}
						{incident.tier === "page" && incident.acknowledgedAt === null && (
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => onAck(incident.id)}
							>
								<Check className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
								Acknowledge
							</Button>
						)}
						{snoozed ? (
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => onSnooze(incident.id, 0)}
							>
								<Clock className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
								Unsnooze
							</Button>
						) : (
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() =>
									onSnooze(
										incident.id,
										incident.tier === "advisory" ? 7 * 24 * 60 : 24 * 60,
									)
								}
							>
								<BellOff className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
								{incident.tier === "advisory" ? "Snooze 7d" : "Snooze 24h"}
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => onResolve(incident.id)}
						>
							{incident.tier === "advisory" ? "Dismiss" : "Resolve"}
						</Button>
					</div>
				)}
			</CardContent>
		</Card>
	);
}

function RulesPanel({
	rules,
	webhookConfigured,
	webhookKind,
}: {
	rules: IncidentRuleSummary[];
	webhookConfigured: boolean;
	webhookKind: "discord" | "generic" | "none";
}) {
	const { data: config } = useAlertsConfig();
	const updateConfig = useUpdateAlertsConfig();
	const testWebhook = useTestAlertWebhook();
	const { formatError } = useApiError();

	const [webhookInput, setWebhookInput] = useState<string | null>(null);
	const [dailySpendInput, setDailySpendInput] = useState<string | null>(null);

	const effectiveWebhook = webhookInput ?? config?.webhookUrl ?? "";
	const effectiveDailySpend =
		dailySpendInput ?? String(config?.dailySpendUsd ?? 0);

	const grouped = useMemo(() => {
		const map = new Map<IncidentCategory, IncidentRuleSummary[]>();
		for (const rule of rules) {
			const list = map.get(rule.category) ?? [];
			list.push(rule);
			map.set(rule.category, list);
		}
		return [...map.entries()];
	}, [rules]);

	const handleTierChange = (
		rule: IncidentRuleSummary,
		nextTier: IncidentTier,
	) => {
		const nextOverrides: Partial<Record<IncidentRuleId, IncidentTier>> = {
			...(config?.ruleOverrides ?? {}),
		};
		if (nextTier === rule.defaultTier) {
			delete nextOverrides[rule.id];
		} else {
			nextOverrides[rule.id] = nextTier;
		}
		void updateConfig.mutateAsync({ ruleOverrides: nextOverrides });
	};

	const handleSaveDelivery = (event: React.FormEvent) => {
		event.preventDefault();
		const parsedSpend = Number(effectiveDailySpend);
		void updateConfig
			.mutateAsync({
				webhookUrl: effectiveWebhook.trim(),
				dailySpendUsd:
					Number.isFinite(parsedSpend) && parsedSpend >= 0 ? parsedSpend : 0,
			})
			.then(() => {
				setWebhookInput(null);
				setDailySpendInput(null);
			});
	};

	return (
		<div className="space-y-4">
			<Card>
				<CardHeader className="pb-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h3 className="text-base font-medium">Webhook &amp; Delivery</h3>
							<p className="text-xs text-muted-foreground">
								Only rules set to <strong>Page</strong> send Discord/webhook
								notifications and increment the sidebar badge.{" "}
								<strong>Advisory</strong> rules stay in the Advisories queue.
							</p>
						</div>
						<Button
							size="sm"
							variant="outline"
							disabled={!webhookConfigured || testWebhook.isPending}
							onClick={() => void testWebhook.mutateAsync()}
						>
							<Send className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
							{testWebhook.isPending ? "Sending…" : "Send test alert"}
						</Button>
					</div>
				</CardHeader>
				<CardContent className="space-y-3">
					<form
						onSubmit={handleSaveDelivery}
						className="grid gap-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end"
					>
						<div className="space-y-1">
							<Label htmlFor="alerts-webhook-url" className="text-xs">
								Webhook URL (
								{webhookKind === "discord"
									? "Discord live embed"
									: webhookKind === "generic"
										? "Generic JSON"
										: "Not configured"}
								)
							</Label>
							<Input
								id="alerts-webhook-url"
								type="url"
								placeholder="https://discord.com/api/webhooks/..."
								value={effectiveWebhook}
								onChange={(e) => setWebhookInput(e.target.value)}
							/>
						</div>
						<div className="space-y-1">
							<Label htmlFor="alerts-daily-spend" className="text-xs">
								Daily spend cap (USD, 0 = off)
							</Label>
							<Input
								id="alerts-daily-spend"
								type="number"
								min="0"
								step="1"
								value={effectiveDailySpend}
								onChange={(e) => setDailySpendInput(e.target.value)}
							/>
						</div>
						<Button type="submit" size="sm" disabled={updateConfig.isPending}>
							Save
						</Button>
					</form>
					{updateConfig.isError && (
						<Notice tone="danger" title="Could not save alert settings">
							{formatError(updateConfig.error)}
						</Notice>
					)}
					{testWebhook.data && (
						<Notice
							tone={testWebhook.data.ok ? "info" : "danger"}
							title={
								testWebhook.data.ok
									? "Test alert delivered"
									: "Test alert failed"
							}
						>
							{testWebhook.data.ok
								? `Delivered cleanly via ${testWebhook.data.kind} webhook (HTTP ${testWebhook.data.status ?? 200}).`
								: (testWebhook.data.error ?? "Delivery failed.")}
						</Notice>
					)}
				</CardContent>
			</Card>

			{grouped.map(([category, categoryRules]) => (
				<Card key={category}>
					<CardHeader className="pb-2">
						<h3 className="text-sm font-medium">{CATEGORY_LABEL[category]}</h3>
					</CardHeader>
					<CardContent className="divide-y divide-border pt-0">
						{categoryRules.map((rule) => (
							<div
								key={rule.id}
								className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
							>
								<div className="min-w-0 flex-1 space-y-0.5">
									<div className="flex flex-wrap items-center gap-2">
										<span className="text-sm font-medium">{rule.title}</span>
										<span className="font-mono text-[11px] text-muted-foreground">
											{rule.id}
										</span>
										{rule.holdDownMs > 0 && (
											<Badge variant="outline">
												for {formatElapsed(rule.holdDownMs)}
											</Badge>
										)}
										{rule.openCount > 0 && (
											<StatusPill tone="warning">
												{rule.openCount} open
											</StatusPill>
										)}
										{rule.overridden && (
											<Badge variant="secondary">Overridden</Badge>
										)}
									</div>
									<p className="text-xs text-muted-foreground">
										{rule.description}
									</p>
								</div>
								<fieldset
									aria-label={`Delivery tier for ${rule.id}`}
									className="m-0 inline-flex rounded-md border border-input bg-muted/40 p-0.5"
								>
									{TIER_OPTIONS.map((option) => {
										const active = rule.effectiveTier === option.value;
										return (
											<button
												key={option.value}
												type="button"
												disabled={updateConfig.isPending}
												aria-pressed={active}
												onClick={() => handleTierChange(rule, option.value)}
												className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
													active
														? "bg-background text-foreground shadow-sm"
														: "text-muted-foreground hover:text-foreground"
												}`}
											>
												{option.label}
											</button>
										);
									})}
								</fieldset>
							</div>
						))}
					</CardContent>
				</Card>
			))}
		</div>
	);
}

export const AlertsView = React.memo(() => {
	const queryClient = useQueryClient();
	const { data, dataUpdatedAt, isError, error, refetch } = useAlerts();
	const { formatError } = useApiError();
	const ack = useAcknowledgeAlert();
	const ackAll = useAcknowledgeAllAlerts();
	const snooze = useSnoozeAlert();
	const resolve = useResolveAlert();
	const [historyCategory, setHistoryCategory] = useState<string>("all");

	useAlertStream({
		onAlert: () => {
			void queryClient.invalidateQueries({ queryKey: queryKeys.alerts() });
		},
	});

	const now = dataUpdatedAt || Date.now();

	const { activeIncidents, advisoryIncidents, resolvedIncidents } =
		useMemo(() => {
			const list = data?.incidents ?? [];
			return {
				activeIncidents: list.filter(
					(inc) => inc.status === "open" && inc.tier === "page",
				),
				advisoryIncidents: list.filter(
					(inc) => inc.status === "open" && inc.tier === "advisory",
				),
				resolvedIncidents: list.filter((inc) => inc.status === "resolved"),
			};
		}, [data?.incidents]);

	const filteredHistory = useMemo(() => {
		if (historyCategory === "all") return resolvedIncidents;
		return resolvedIncidents.filter((inc) => inc.category === historyCategory);
	}, [resolvedIncidents, historyCategory]);

	if (data === undefined) {
		return isError ? (
			<ErrorState
				title="Alerts could not load"
				message={formatError(error)}
				onRetry={() => void refetch()}
			/>
		) : (
			<LoadingState label="Loading alerts" />
		);
	}

	const { counts, rules, webhook } = data;
	const busy =
		ack.isPending || ackAll.isPending || snooze.isPending || resolve.isPending;

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="space-y-0.5">
					<h3 className="flex items-center gap-2 text-lg font-medium">
						{counts.attention === 0 ? (
							<>
								<CheckCircle2
									className="h-5 w-5 text-(--success)"
									aria-hidden="true"
								/>
								All clear — no active incidents needing attention
							</>
						) : (
							<>
								<OctagonAlert
									className="h-5 w-5 text-(--danger)"
									aria-hidden="true"
								/>
								Needs attention: {counts.attention}
							</>
						)}
					</h3>
					<p className="text-sm text-muted-foreground">
						{counts.active} active{" "}
						{counts.active === 1 ? "incident" : "incidents"}
						{" · "}
						{counts.advisories}{" "}
						{counts.advisories === 1 ? "advisory" : "advisories"}
						{" · "}
						{counts.resolved} resolved in history
					</p>
				</div>
				{counts.attention > 0 && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => void ackAll.mutateAsync()}
					>
						<CheckCheck className="mr-1 h-4 w-4" aria-hidden="true" />
						Acknowledge all
					</Button>
				)}
			</div>

			{webhook.lastError && (
				<Notice tone="danger" title="Alert webhook delivery error">
					Latest webhook delivery failed ({webhook.lastError}). Check your
					webhook URL in the Rules tab and send a test alert.
				</Notice>
			)}

			<Tabs defaultValue="active">
				<TabsList className="flex flex-wrap h-auto gap-1">
					<TabsTrigger value="active">
						Active{counts.active > 0 ? ` (${counts.active})` : ""}
					</TabsTrigger>
					<TabsTrigger value="advisories">
						Advisories{counts.advisories > 0 ? ` (${counts.advisories})` : ""}
					</TabsTrigger>
					<TabsTrigger value="history">
						History{counts.resolved > 0 ? ` (${counts.resolved})` : ""}
					</TabsTrigger>
					<TabsTrigger value="rules">Rules ({rules.length})</TabsTrigger>
				</TabsList>

				<TabsContent value="active" className="space-y-3 pt-2">
					{activeIncidents.length === 0 ? (
						<EmptyState
							title="No active incidents."
							description="Only actionable faults appear here and page Discord. Resolved items automatically move to History."
						/>
					) : (
						<ul className="space-y-3">
							{activeIncidents.map((incident) => (
								<li key={incident.id}>
									<IncidentCard
										incident={incident}
										now={now}
										busy={busy}
										onAck={(id) => void ack.mutateAsync(id)}
										onSnooze={(id, durationMinutes) =>
											void snooze.mutateAsync({ id, durationMinutes })
										}
										onResolve={(id) => void resolve.mutateAsync(id)}
									/>
								</li>
							))}
						</ul>
					)}
				</TabsContent>

				<TabsContent value="advisories" className="space-y-3 pt-2">
					{advisoryIncidents.length === 0 ? (
						<EmptyState
							title="No open advisories."
							description="Maintenance items like newly released models, list-price mismatches, and Combos reviews appear here without paging Discord."
						/>
					) : (
						<ul className="space-y-3">
							{advisoryIncidents.map((incident) => (
								<li key={incident.id}>
									<IncidentCard
										incident={incident}
										now={now}
										busy={busy}
										onAck={(id) => void ack.mutateAsync(id)}
										onSnooze={(id, durationMinutes) =>
											void snooze.mutateAsync({ id, durationMinutes })
										}
										onResolve={(id) => void resolve.mutateAsync(id)}
									/>
								</li>
							))}
						</ul>
					)}
				</TabsContent>

				<TabsContent value="history" className="space-y-3 pt-2">
					{resolvedIncidents.length > 0 && (
						<div className="flex flex-wrap items-center gap-1.5">
							{(
								[
									"all",
									"account",
									"pool",
									"routing",
									"runtime",
									"catalog",
									"integration",
								] as const
							).map((cat) => (
								<Button
									key={cat}
									size="sm"
									variant={historyCategory === cat ? "secondary" : "ghost"}
									onClick={() => setHistoryCategory(cat)}
								>
									{cat === "all" ? "All" : CATEGORY_LABEL[cat]}
								</Button>
							))}
						</div>
					)}
					{filteredHistory.length === 0 ? (
						<EmptyState title="No resolved incidents yet." />
					) : (
						<ul className="space-y-3">
							{filteredHistory.map((incident) => (
								<li key={incident.id}>
									<IncidentCard
										incident={incident}
										now={now}
										busy={busy}
										onAck={(id) => void ack.mutateAsync(id)}
										onSnooze={(id, durationMinutes) =>
											void snooze.mutateAsync({ id, durationMinutes })
										}
										onResolve={(id) => void resolve.mutateAsync(id)}
									/>
								</li>
							))}
						</ul>
					)}
				</TabsContent>

				<TabsContent value="rules" className="pt-2">
					<RulesPanel
						rules={rules}
						webhookConfigured={webhook.configured}
						webhookKind={webhook.kind}
					/>
				</TabsContent>
			</Tabs>
		</div>
	);
});

AlertsView.displayName = "AlertsView";
