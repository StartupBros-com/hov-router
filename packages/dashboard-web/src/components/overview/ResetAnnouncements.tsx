import type { ResetAdvisoriesResponse, ResetAdvisory } from "@hov-router/types";
import { CalendarClock, ExternalLink } from "lucide-react";
import type { PoolGroup } from "../../lib/pool-forecast";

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
				Local reset announcements unavailable. Check the bulletin file and its
				expiry.
			</p>
		);
	if (!("validUntil" in bulletin) || Date.parse(bulletin.validUntil) <= now)
		return null;
	const weekly = groups.find(
		(g) => g.provider === "codex" && g.kind === "weekly",
	);
	return bulletin.advisories.map((item) => {
		if (Date.parse(item.expiresAt) <= now) return null;
		const expected = Date.parse(item.expectedAt);
		const passed = expected <= now;
		let later = 0;
		if (
			weekly &&
			!passed &&
			!item.plans &&
			(!item.windows || item.windows.includes("seven_day"))
		) {
			for (const account of weekly.accounts) {
				if (
					account.state === "out" &&
					account.resetMs != null &&
					account.resetMs > expected
				)
					later++;
			}
		}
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
						{scope(item)} · Eligibility unconfirmed ·{" "}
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
					{later > 0 && (
						<p className="text-xs">{`${later} full weekly window${later === 1 ? " is" : "s are"} scheduled to reset later. Forecast unchanged.`}</p>
					)}
				</div>
			</aside>
		);
	});
}
