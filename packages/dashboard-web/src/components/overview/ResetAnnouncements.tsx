import type {
	AccountResponse,
	ResetAdvisoriesResponse,
	ResetAdvisory,
	ResetObservation,
} from "@hov-router/types";
import { CalendarClock, ExternalLink } from "lucide-react";
import { formatDuration, type PoolGroup } from "../../lib/pool-forecast";

const observationLabel: Record<ResetObservation["status"], string> = {
	early: "Weekly reset observed before the scheduled refill",
	possible_redemption: "Possible banked-reset redemption",
	scheduled: "Weekly reset observed at the scheduled refill",
	unchanged: "No reset seen in local readings",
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

function weeklyInScope(item: ResetAdvisory) {
	return !item.windows || item.windows.includes("seven_day");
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

export function ResetAnnouncements({
	bulletin,
	groups,
	now,
}: {
	bulletin?: ResetAdvisoriesResponse;
	groups: PoolGroup[];
	now: number;
}) {
	if (!bulletin || bulletin.status === "disabled") return null;
	if (bulletin.status === "unavailable")
		return (
			<p className="mb-3 text-xs text-muted-foreground">
				Reset announcements unavailable. Check the configured bulletin source
				and its expiry.
			</p>
		);
	if (!("validUntil" in bulletin) || Date.parse(bulletin.validUntil) <= now)
		return null;
	const weekly = groups.find(
		(g) => g.provider === "codex" && g.kind === "weekly",
	);
	const members = new Map(
		groups
			.filter((group) => group.provider === "codex")
			.flatMap((group) =>
				group.members.map((account) => [account.id, account] as const),
			),
	);
	const seen = new Set<string>();
	return bulletin.advisories.map((item) => {
		if (Date.parse(item.expiresAt) <= now) return null;
		const expected = Date.parse(item.expectedAt);
		const passed = expected <= now;
		const weeklyScope = weeklyInScope(item);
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
			weekly && weeklyScope && !passed && bulletin.status === "current"
				? weekly.accounts.filter(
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
			return [
				{
					name: account.name,
					id: account.id,
					refill: account.resetMs,
					expires: resets.soonestExpiresAt,
				},
			];
		});
		return (
			<aside
				key={item.id}
				className="my-3 flex items-start gap-2 rounded-md border bg-muted/30 p-3 text-sm"
			>
				<CalendarClock
					className="mt-0.5 size-4 shrink-0 text-muted-foreground"
					aria-hidden="true"
				/>
				<div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
					<div className="flex flex-wrap items-baseline gap-x-2">
						<strong className="font-medium">Codex reset announced</strong>
						<span>
							{passed ? "Announced time passed" : `Expected ${item.timing}`}{" "}
							{passed && "· "}
							<time
								dateTime={item.expectedAt}
								title={sourceTime(expected, item.sourceZone)}
							>
								{localTime.format(expected)}
							</time>
						</span>
					</div>
					<p className="text-xs text-muted-foreground">
						{bulletin.status === "stale" && "Last known announcement · "}
						{bulletin.source === "signed" && "Signed bulletin · "}
						{bulletin.source === "file" && "Local bulletin file · "}
						{scope(item)} · Eligibility unconfirmed · Announcement link:{" "}
						<a
							className="underline underline-offset-2"
							href={item.sourceUrl}
							target="_blank"
							rel="noopener noreferrer"
						>
							{new URL(item.sourceUrl).hostname}
							<ExternalLink className="ml-1 inline size-3" aria-hidden="true" />
						</a>
					</p>
					{later.length > 0 && (
						<div className="pt-1 text-xs">
							<p>{`${later.length} full weekly window${later.length === 1 ? " is" : "s are"} scheduled to reset later. Forecast unchanged.`}</p>
							{held.length > 0 && (
								<ul className="mt-1 space-y-1">
									{held.map(({ name, id, refill, expires }) => (
										<li key={id}>
											{`${name} holds a banked reset: announced ${item.timing === "by" ? "deadline" : "time"} in ${formatDuration(expected - now)}; scheduled weekly refill in ${formatDuration(refill - now)} (${formatDuration(refill - expected)} later). `}
											{expires != null && expires <= expected
												? `A held reset expires in ${formatDuration(expires - now)}, by the announced time.`
												: "Waiting could save a banked reset if quota returns, but the announcement does not guarantee a refill."}
										</li>
									))}
								</ul>
							)}
						</div>
					)}
					{observations &&
						(observations.length > 0 || visible?.length === 0) && (
							<div className="space-y-1 pt-2 text-xs">
								<p className="font-medium">Local observations</p>
								{observations.length === 0 ? (
									<p>No local observations for visible Codex accounts.</p>
								) : (
									<>
										<p className="text-muted-foreground">
											Account readings only. They do not establish what caused a
											reset or change the forecast.
										</p>
										<ul className="space-y-1">
											{observations.map(({ accountId, status, observedAt }) => (
												<li
													key={JSON.stringify([accountId, status, observedAt])}
												>
													{`${members.get(accountId)?.name}: ${observationLabel[status]}`}
													{observedAt != null && (
														<>
															{" "}
															·{" "}
															<time
																dateTime={new Date(observedAt).toISOString()}
															>
																{localTime.format(observedAt)}
															</time>
														</>
													)}
												</li>
											))}
										</ul>
									</>
								)}
							</div>
						)}
				</div>
			</aside>
		);
	});
}
