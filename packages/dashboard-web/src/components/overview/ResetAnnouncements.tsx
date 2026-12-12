import type {
	AccountResponse,
	ResetAdvisoriesResponse,
	ResetAdvisory,
	ResetObservation,
} from "@hov-router/types";
import { CalendarClock, ChevronDown, ExternalLink } from "lucide-react";
import {
	formatDuration,
	type PoolGroup,
	weeklyQuotaRows,
} from "../../lib/pool-forecast";
import { StatusPill } from "../ui/status-pill";

const observationLabel: Record<ResetObservation["status"], string> = {
	early: "Early reset",
	possible_redemption: "Possible banked-reset redemption",
	scheduled: "Scheduled refill",
	unchanged: "No change seen",
	unknown: "Not enough local data",
};

function matchesPlan(item: ResetAdvisory, account?: AccountResponse) {
	if (!item.plans) return true;
	const usage = account?.usageData;
	const plan = usage && "plan_type" in usage ? usage.plan_type : null;
	return (
		typeof plan === "string" &&
		item.plans.some(
			(name) => name.trim().toLowerCase() === plan.trim().toLowerCase(),
		)
	);
}

const localTime = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	timeZoneName: "short",
});

function scope(item: ResetAdvisory) {
	if (!item.plans && !item.windows) return "Plans and windows unspecified";
	const windows = item.windows?.map((key) =>
		key === "five_hour" ? "5-hour" : "weekly",
	);
	return `${item.plans?.join(", ") ?? "Plans unspecified"} · ${windows?.join(", ") ?? "Windows unspecified"}`;
}

function sourceTime(ms: number, zone: string) {
	const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4));
	const source = new Date(ms + (zone[0] === "-" ? -1 : 1) * minutes * 60_000);
	return `${source.toISOString().slice(0, 16).replace("T", " ")} UTC${zone}`;
}

function AnnouncedTime({ item, now }: { item: ResetAdvisory; now: number }) {
	const expected = Date.parse(item.expectedAt);
	return (
		<>
			{expected > now ? "Expected" : "Was expected"} {item.timing}{" "}
			<time
				dateTime={item.expectedAt}
				title={sourceTime(expected, item.sourceZone)}
			>
				{localTime.format(expected)}
			</time>
		</>
	);
}

function interval(ms: number) {
	return ms < 60_000 ? "<1m" : formatDuration(ms);
}

function localStatus(rows: ResetObservation[]) {
	const early = rows.filter((row) => row.status === "early").length;
	if (early) return `${early} early reset${early === 1 ? "" : "s"}`;
	if (rows.some((row) => row.status === "possible_redemption"))
		return "Possible redemption";
	if (rows.some((row) => row.status === "scheduled"))
		return "Scheduled refill seen";
	if (rows.length && rows.every((row) => row.status === "unchanged"))
		return "No change seen";
	return "Unconfirmed";
}

function WeeklyReadings({
	rows,
	members,
}: {
	rows: ResetObservation[];
	members: Map<string, AccountResponse>;
}) {
	if (!rows.length)
		return <p>No local observations for visible Codex accounts.</p>;
	if (rows.every((row) => row.status === "unknown")) {
		return (
			<p>
				Not enough local data for {rows.length}{" "}
				{rows.length === 1 ? "account" : "accounts"}.
			</p>
		);
	}
	return (
		<ul className="max-w-xl space-y-1">
			{rows.map(({ accountId, status, observedAt }) => (
				<li key={accountId} className="flex flex-wrap justify-between gap-x-3">
					<span>{members.get(accountId)?.name}</span>
					<span>
						{observationLabel[status]}
						{observedAt != null && (
							<time
								className="ms-2 text-muted-foreground tabular-nums"
								dateTime={new Date(observedAt).toISOString()}
							>
								{localTime.format(observedAt)}
							</time>
						)}
					</span>
				</li>
			))}
		</ul>
	);
}

export function ResetAnnouncements({
	bulletin,
	groups,
	accounts,
	now,
}: {
	bulletin?: ResetAdvisoriesResponse;
	now: number;
} & (
	| { groups: PoolGroup[]; accounts?: never }
	| { accounts: AccountResponse[]; groups?: never }
)) {
	if (!bulletin || bulletin.status === "disabled") return null;
	if (bulletin.status === "unavailable")
		return (
			<p className="mb-3 text-xs text-muted-foreground">
				Reset announcements unavailable. Check the source and expiry.
			</p>
		);
	if (!("validUntil" in bulletin) || Date.parse(bulletin.validUntil) <= now)
		return null;
	const active = bulletin.advisories
		.filter((item) => Date.parse(item.expiresAt) > now)
		.sort((a, b) => Date.parse(a.expectedAt) - Date.parse(b.expectedAt));
	if (!active.length) return null;
	// Lead with the next announcement, falling back to the most recent past one.
	const next = active.findIndex((item) => Date.parse(item.expectedAt) > now);
	const ordered =
		next === -1
			? active.reverse()
			: [...active.slice(next), ...active.slice(0, next).reverse()];
	const pools = groups?.filter((group) => group.provider === "codex") ?? [];
	// Accounts can show a local reading even for a row without forecast data.
	const visibleAccounts = accounts ?? pools.flatMap((group) => group.members);
	const members = new Map(
		visibleAccounts.map((account) => [account.id, account]),
	);
	const weekly = accounts
		? weeklyQuotaRows(accounts, now)
		: pools.find((group) => group.kind === "weekly")?.accounts;
	const stale = bulletin.status === "stale";
	const seen = new Set<string>();
	const notices = ordered.map((item) => {
		const expected = Date.parse(item.expectedAt);
		const weeklyScope = !item.windows || item.windows.includes("seven_day");
		const visible = weeklyScope
			? bulletin.observations?.filter(
					(row) => row.advisoryId === item.id && members.has(row.accountId),
				)
			: undefined;
		const observations = visible?.filter((row) => {
			const key = JSON.stringify([row.accountId, row.status, row.observedAt]);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		const later =
			weekly && weeklyScope && expected > now && !stale
				? weekly.filter(
						(account) =>
							account.state === "out" &&
							account.resetMs != null &&
							account.resetMs > expected &&
							matchesPlan(item, members.get(account.id)),
					)
				: [];
		const held = later.flatMap((account) => {
			const resets = members.get(account.id)?.bankedResets;
			if (
				account.resetMs == null ||
				!resets?.tracked ||
				resets.stale ||
				!resets.appliesNow ||
				(resets.availableCount ?? 0) <= 0 ||
				(resets.soonestExpiresAt != null && resets.soonestExpiresAt <= now)
			)
				return [];
			const expires = resets.soonestExpiresAt;
			return [
				{
					name: account.name,
					id: account.id,
					refill: account.resetMs,
					expiresFirst: expires != null && expires <= expected ? expires : null,
				},
			];
		});
		return {
			item,
			expected,
			observations,
			later,
			held,
			showReadings: visible?.length === 0 || Boolean(observations?.length),
		};
	});
	const lead = notices[0];
	const delta = lead.expected - now;
	const soonestExpiry = Math.min(
		...lead.held.map((credit) => credit.expiresFirst ?? Infinity),
	);
	const status = localStatus(lead.observations ?? []);
	return (
		<aside className="my-2 min-w-0 rounded-md border bg-muted/20 text-sm [overflow-wrap:anywhere]">
			<details className="group/notice">
				<summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden">
					<CalendarClock
						className="size-4 shrink-0 text-muted-foreground"
						aria-hidden="true"
					/>
					<span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 [&>[data-tone]]:whitespace-normal">
						<strong className="font-medium">Codex reset announced</strong>
						{stale && (
							<StatusPill tone="warning">Last known announcement</StatusPill>
						)}
						<span className="text-muted-foreground tabular-nums">
							<AnnouncedTime item={lead.item} now={now} />
						</span>
						<span className="text-xs tabular-nums">
							{delta > 0 ? `in ${interval(delta)}` : `${interval(-delta)} ago`}
						</span>
						{Number.isFinite(soonestExpiry) ? (
							<StatusPill tone="warning">
								Banked reset expires in {interval(soonestExpiry - now)}
							</StatusPill>
						) : (
							(delta <= 0 || status !== "Unconfirmed") && (
								<StatusPill>{status}</StatusPill>
							)
						)}
						{notices.length > 1 && (
							<span className="text-xs text-muted-foreground">
								+{notices.length - 1} more
							</span>
						)}
					</span>
					<ChevronDown
						aria-hidden="true"
						className="size-4 shrink-0 group-open/notice:rotate-180"
					/>
				</summary>
				<div className="divide-y px-3 text-xs leading-relaxed">
					{notices.map(
						(
							{ item, expected, later, held, observations, showReadings },
							index,
						) => (
							<div key={item.id} className="space-y-2 border-t py-2">
								<div className="flex flex-wrap items-center gap-x-3 text-muted-foreground">
									{index > 0 && (
										<span className="font-medium text-foreground">
											<AnnouncedTime item={item} now={now} />
										</span>
									)}
									<span>{scope(item)} · Eligibility unconfirmed</span>
									{bulletin.source && (
										<span>
											{bulletin.source === "signed"
												? "Signed bulletin"
												: "Local bulletin file"}
										</span>
									)}
									<a
										className="inline-flex min-h-7 items-center gap-1 text-foreground underline underline-offset-2"
										href={item.sourceUrl}
										target="_blank"
										rel="noopener noreferrer"
									>
										Source: {new URL(item.sourceUrl).hostname}
										<ExternalLink className="size-3" aria-hidden="true" />
									</a>
								</div>
								{later.length > 0 && (
									<p>{`${later.length} full weekly window${later.length === 1 ? " is" : "s are"} scheduled to reset later. Forecast unchanged.`}</p>
								)}
								{held.length > 0 && (
									<ul className="space-y-1">
										{held.map(({ name, id, refill, expiresFirst }) => (
											<li key={id}>
												<strong className="font-medium">{name}</strong>
												{` · Weekly refill in ${interval(refill - now)} (${interval(refill - expected)} later) · `}
												{expiresFirst != null
													? `Banked reset expires in ${interval(expiresFirst - now)}, by the announced time.`
													: "Waiting could save a banked reset if quota returns."}
											</li>
										))}
									</ul>
								)}
								{showReadings && observations && (
									<div className="space-y-1">
										<p className="font-medium">Weekly readings</p>
										<WeeklyReadings rows={observations} members={members} />
									</div>
								)}
							</div>
						),
					)}
				</div>
			</details>
		</aside>
	);
}
