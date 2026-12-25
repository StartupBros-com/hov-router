/**
 * Which Claude model a bare family alias ("opus") means right now.
 *
 * The newest active model in the family, by release date, from the best list
 * the router has: the live Anthropic catalog (`line` + `lifecycle`), else the
 * models.dev catalogue it already downloads for pricing (`family` +
 * `release_date`). With neither, core falls back to its compiled constant.
 * A live catalog older than `LIVE_CATALOG_MAX_AGE_MS` counts as unavailable.
 */
import {
	type CatalogModelSummary,
	getCatalogModelSummaries,
	getPricingCatalogSnapshotSync,
	isWellFormedConcreteClaudeModelId,
	registerLatestModelResolver,
} from "@hov-router/core";
import type { ComboFamily } from "@hov-router/types";
import {
	getLiveModelCatalogSync,
	getModelCatalog,
	type ModelCatalog,
	type ModelCatalogEntry,
} from "./model-catalog";

/** A live catalog fetched longer ago than this no longer outranks models.dev. */
export const LIVE_CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a memoized answer stays valid when no source object changed. */
const MEMO_TTL_MS = 60_000;

/** models.dev `status` values that mean generally available (no status also does). */
const USABLE_STATUSES: ReadonlySet<string> = new Set([
	"active",
	"stable",
	"ga",
	"released",
]);

const DATED_SUFFIX = /-\d{8}$/;

interface Candidate {
	id: string;
	/** Epoch ms of the release date. */
	releasedAt: number;
}

function undatedBase(id: string): string {
	return id.replace(DATED_SUFFIX, "");
}

function versionParts(id: string): number[] {
	return undatedBase(id)
		.split("-")
		.slice(2)
		.map((part) => Number(part))
		.filter((n) => Number.isFinite(n));
}

function compareVersionsDesc(a: string, b: string): number {
	const pa = versionParts(a);
	const pb = versionParts(b);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const diff = (pb[i] ?? -1) - (pa[i] ?? -1);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * Newest candidate by release date. Ties go to the id without a `-YYYYMMDD`
 * suffix, then to the higher version. A dated winner is swapped for its
 * undated twin when the list carries one.
 */
function pickNewest(candidates: Candidate[]): string | null {
	if (candidates.length === 0) return null;
	const sorted = [...candidates].sort((a, b) => {
		if (a.releasedAt !== b.releasedAt) return b.releasedAt - a.releasedAt;
		const aDated = DATED_SUFFIX.test(a.id) ? 1 : 0;
		const bDated = DATED_SUFFIX.test(b.id) ? 1 : 0;
		if (aDated !== bDated) return aDated - bDated;
		return compareVersionsDesc(a.id, b.id);
	});
	const winner = sorted[0];
	if (!winner) return null;
	if (!DATED_SUFFIX.test(winner.id)) return winner.id;
	const base = undatedBase(winner.id);
	return candidates.some((c) => c.id === base) ? base : winner.id;
}

function isCandidateId(id: string, family: ComboFamily): boolean {
	return (
		isWellFormedConcreteClaudeModelId(id) &&
		id.toLowerCase().startsWith(`claude-${family}-`)
	);
}

/** Newest `lifecycle: "active"` entry of the family's `line` in a live catalog. */
export function newestFromLiveCatalog(
	models: readonly ModelCatalogEntry[],
	family: ComboFamily,
): string | null {
	const candidates: Candidate[] = [];
	for (const model of models) {
		if (model.line?.toLowerCase() !== family) continue;
		if (model.lifecycle?.toLowerCase() !== "active") continue;
		if (!isCandidateId(model.id, family) || !model.createdAt) continue;
		const releasedAt = Date.parse(model.createdAt);
		if (Number.isNaN(releasedAt)) continue;
		candidates.push({ id: model.id, releasedAt });
	}
	return pickNewest(candidates);
}

// models.dev dates are YYYY-MM-DD, sometimes YYYY-MM.
function parseReleaseDate(value: string | undefined): number | null {
	if (!value) return null;
	const padded = /^\d{4}-\d{2}$/.test(value) ? `${value}-01` : value;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(padded)) return null;
	const ms = Date.parse(`${padded}T00:00:00Z`);
	return Number.isNaN(ms) ? null : ms;
}

/**
 * Newest entry of the family in models.dev. Only entries with no `status` or
 * a generally-available one count (so deprecated, alpha, beta, preview and
 * anything new are skipped), as do entries dated after `now` or undated ones.
 */
export function newestFromModelsDev(
	models: readonly CatalogModelSummary[],
	family: ComboFamily,
	now: number = Date.now(),
): string | null {
	const candidates: Candidate[] = [];
	for (const model of models) {
		if (!isCandidateId(model.id, family)) continue;
		const declared = model.family?.toLowerCase();
		if (declared !== undefined && declared !== `claude-${family}`) continue;
		const status = model.status?.trim().toLowerCase();
		if (status && !USABLE_STATUSES.has(status)) continue;
		const releasedAt = parseReleaseDate(model.releaseDate);
		if (releasedAt === null || releasedAt > now) continue;
		candidates.push({ id: model.id, releasedAt });
	}
	return pickNewest(candidates);
}

/** The live catalog when one is in memory and fetched within the max age. */
function freshLiveCatalog(now: number): ModelCatalog | null {
	const live = getLiveModelCatalogSync();
	if (!live) return null;
	const { fetchedAt } = live;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return null;
	return now - fetchedAt > LIVE_CATALOG_MAX_AGE_MS ? null : live;
}

interface MemoEntry {
	live: ModelCatalog | null;
	modelsDev: unknown;
	at: number;
	answer: string | null;
}

const memo = new Map<ComboFamily, MemoEntry>();

/**
 * The answer is recomputed when the live catalog object or the models.dev
 * data object changes (a refresh replaces them), or after `MEMO_TTL_MS`, which
 * keeps the age and release-date cutoffs honest.
 */
export function resolveNewestAnthropicModel(
	family: ComboFamily,
): string | null {
	const now = Date.now();
	const live = freshLiveCatalog(now);
	const modelsDev = getPricingCatalogSnapshotSync().data;
	const cached = memo.get(family);
	if (
		cached &&
		cached.live === live &&
		cached.modelsDev === modelsDev &&
		now - cached.at >= 0 &&
		now - cached.at < MEMO_TTL_MS
	) {
		return cached.answer;
	}
	const answer =
		(live ? newestFromLiveCatalog(live.models, family) : null) ??
		newestFromModelsDev(getCatalogModelSummaries("anthropic"), family, now);
	memo.set(family, { live, modelsDev, at: now, answer });
	return answer;
}

/**
 * Install the resolver in core and start loading the on-disk live catalog, so
 * the synchronous request path can see it. Returns an unregister function.
 */
export function registerAnthropicLatestModelResolver(): () => void {
	memo.clear();
	registerLatestModelResolver(resolveNewestAnthropicModel);
	void getModelCatalog();
	return () => {
		memo.clear();
		registerLatestModelResolver(null);
	};
}
