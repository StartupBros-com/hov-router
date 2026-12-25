import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	buildHandoffDigest,
	type HandoffReason,
	handoffPointerLine,
	hasSubstantiveUserTurn,
} from "./handoff";
import {
	compactionContinuationBlockInMessage,
	compactionContinuationText,
	type PromptImage,
} from "./request";
import { type AdapterState, sha } from "./state";
import {
	type CompactionInspection,
	type CompactionOrigin,
	inspectCompaction,
} from "./workspace";

export interface TurnHistoryPlanInput {
	idx: number;
	priorLastIdx: number | null;
	localCompactedAtIndex: number | null;
	priorCompactionSig: string | null;
	priorAcpId: string | null;
	// biome-ignore lint/suspicious/noExplicitAny: Anthropic messages array is untyped JSON.
	messages?: any[];
	transcriptPath?: string | null;
	/**
	 * Claude Code is continuing a turn that is still running in this Antigravity session (turn-runner attachYielded),
	 * so the session already holds everything the summary covers: a compaction never resets it, whatever the
	 * transcript tail says (an older manual boundary, or a summary written by another model).
	 */
	continuation?: boolean;
	/**
	 * When this conversation last had a turn dispatched, resumed or answered here (journal time, ms). A manual
	 * boundary written before it belongs to an earlier compaction, not to the one this request carries.
	 */
	lastActivityMs?: number | null;
	/** The transcript reading to use: the caller waited for this request's own boundary (await-compaction-boundary). */
	inspection?: CompactionInspection;
}

export type TurnHistoryPlan =
	| { action: "normal"; contSig: string | null }
	| { action: "refuse-rewind"; contSig: string | null }
	| {
			action: "keep-warm-compaction";
			contSig: string;
			origin: CompactionOrigin;
	  }
	| {
			action: "reset-manual-compaction";
			contSig: string;
			origin: CompactionOrigin;
	  }
	| {
			action: "reset-remote-compaction";
			contSig: string;
			origin: CompactionOrigin;
	  }
	| {
			/** The tail ends in a manual boundary older than the last turn: wait for this compaction's own boundary. */
			action: "await-compaction-boundary";
			contSig: string;
			origin: CompactionOrigin;
	  };

/**
 * Pure history/compaction/rewind decision planner for a turn.
 * Distinguishes normal progress, non-compaction rewinds (409), local auto/idle
 * compactions (keep warm ACP session), manual /compact with external summary
 * (fresh session/new + handoff), and remote compactions (fresh session/new + handoff).
 */
export function planTurnHistory(input: TurnHistoryPlanInput): TurnHistoryPlan {
	const {
		idx,
		priorLastIdx,
		localCompactedAtIndex,
		priorCompactionSig,
		priorAcpId,
		messages,
		transcriptPath,
	} = input;

	const contText = Array.isArray(messages)
		? compactionContinuationText(messages)
		: null;
	const contSig = contText ? sha(contText).slice(0, 16) : null;
	const isOwnLocalStub =
		contText !== null &&
		priorAcpId !== null &&
		contText.includes(`Antigravity session: ${priorAcpId}`) &&
		contText.includes("Its context is unchanged by this compaction");
	const hasNewCompaction = contSig !== null && contSig !== priorCompactionSig;

	if (priorLastIdx !== null && priorLastIdx >= 0 && hasNewCompaction) {
		const seen = input.inspection ?? inspectCompaction(transcriptPath);
		const origin = seen.origin;
		// Only a manual reading resets a warm session, so only a stale manual one is worth a wait. Still stale after
		// the wait: keep the session warm, since a wrong keep-warm costs an unused summary and a wrong reset the session.
		const staleManual =
			origin === "local-manual" &&
			seen.boundaryMs !== null &&
			typeof input.lastActivityMs === "number" &&
			seen.boundaryMs <= input.lastActivityMs;
		if (staleManual && !input.inspection && !input.continuation)
			return { action: "await-compaction-boundary", contSig, origin };
		const keepWarm =
			origin === "local-auto-idle" ||
			(staleManual && priorAcpId !== null) ||
			(origin !== "remote" &&
				(isOwnLocalStub ||
					(origin === "unknown" && localCompactedAtIndex === priorLastIdx)));
		if (keepWarm || input.continuation) {
			return { action: "keep-warm-compaction", contSig, origin };
		}
		if (origin === "local-manual") {
			return { action: "reset-manual-compaction", contSig, origin };
		}
		return { action: "reset-remote-compaction", contSig, origin };
	}

	if (priorLastIdx !== null && priorLastIdx >= 0 && idx < priorLastIdx) {
		return { action: "refuse-rewind", contSig };
	}

	return { action: "normal", contSig };
}

/** Filter already-delivered text and image blocks at (kh, idx) so merged failed turns never re-send. */
export function filterUndelivered(
	state: AdapterState,
	kh: string,
	idx: number,
	parts: string[],
	images: PromptImage[],
): {
	fresh: string[];
	freshImages: PromptImage[];
	freshHashes: string[];
} {
	const fresh = state.undelivered(kh, idx, parts);
	const imageTokens = images.map(
		(img) => `image:${img.mimeType}:${sha(img.data)}`,
	);
	const freshImageTokens = state.undelivered(kh, idx, imageTokens);
	const freshImages: PromptImage[] = [];
	const wantCounts = new Map<string, number>();
	for (const tok of freshImageTokens)
		wantCounts.set(tok, (wantCounts.get(tok) ?? 0) + 1);
	for (let i = 0; i < images.length; i++) {
		const tok = imageTokens[i];
		const n = wantCounts.get(tok) ?? 0;
		if (n > 0) {
			wantCounts.set(tok, n - 1);
			freshImages.push(images[i]);
		}
	}
	const freshHashes = [...fresh.map(sha), ...freshImageTokens.map(sha)];
	return { fresh, freshImages, freshHashes };
}

export interface HandoffOutcome {
	pointer: string | null;
	notice: string | null;
	log: Record<string, unknown> | null;
}

/**
 * Compute and write an optional one-time private TMPDIR handoff digest for
 * mid-chat switches, return-gap switches, remote/manual compactions, or -32002
 * session recovery. Never uses _meta.antigravity.systemPrompt.append.
 */
export function prepareHandoff(opts: {
	tmpDir: string;
	kh: string;
	key: string;
	acpId: string;
	idx: number;
	sessLastUserIndex: number | null;
	justResetAfterCompaction: boolean;
	compactionResetReason: "remote-compaction" | "manual-compaction" | null;
	recoveredFromLostSession: boolean;
	// biome-ignore lint/suspicious/noExplicitAny: Anthropic messages array is untyped JSON.
	messages?: any[];
	// biome-ignore lint/suspicious/noExplicitAny: Anthropic tool_result blocks are untyped JSON.
	mergedToolResults?: any[];
	handoffMaxChars: number;
}): HandoffOutcome {
	const {
		tmpDir,
		kh,
		key,
		acpId,
		idx,
		sessLastUserIndex,
		justResetAfterCompaction,
		compactionResetReason,
		recoveredFromLostSession,
		messages,
		mergedToolResults,
		handoffMaxChars,
	} = opts;

	const hasMergedTools =
		Array.isArray(mergedToolResults) && mergedToolResults.length > 0;
	// The summary block as it was sent: the digest strips its reminders, once, like those of any other user text.
	const contInNewest =
		Array.isArray(messages) && idx >= 0 && idx < messages.length
			? compactionContinuationBlockInMessage(messages[idx])
			: null;

	if (
		justResetAfterCompaction ||
		!Array.isArray(messages) ||
		(idx <= 0 && !contInNewest)
	) {
		return {
			pointer: null,
			notice: recoveredFromLostSession
				? "› Recovered expired Antigravity session\n"
				: null,
			log: null,
		};
	}

	let reason: HandoffReason | null = null;
	let unseenStart = 0;

	if (recoveredFromLostSession) {
		reason = "session-recovery";
		unseenStart = 0;
	} else if (compactionResetReason) {
		reason = compactionResetReason;
		unseenStart = 0;
	} else if (sessLastUserIndex !== null && sessLastUserIndex < 0) {
		reason = "mid-chat";
		unseenStart = 0;
	} else if (
		sessLastUserIndex !== null &&
		sessLastUserIndex >= 0 &&
		(idx > sessLastUserIndex + 2 || hasMergedTools)
	) {
		reason = "return-gap";
		unseenStart =
			messages[sessLastUserIndex + 1]?.role === "assistant"
				? sessLastUserIndex + 2
				: sessLastUserIndex + 1;
	} else if (hasMergedTools) {
		reason = "return-gap";
		unseenStart =
			idx > 0 && messages[idx - 1]?.role === "assistant" ? idx - 1 : idx;
	}

	const includeContInNewest =
		contInNewest !== null && reason !== null && reason !== "return-gap";

	if (
		!reason ||
		!(unseenStart < idx || hasMergedTools || includeContInNewest)
	) {
		return {
			pointer: null,
			notice: recoveredFromLostSession
				? "› Recovered expired Antigravity session\n"
				: null,
			log: null,
		};
	}

	const unseen = [
		...(unseenStart < idx ? messages.slice(unseenStart, idx) : []),
		...(includeContInNewest ? [{ role: "user", content: contInNewest }] : []),
		...(hasMergedTools ? [{ role: "user", content: mergedToolResults }] : []),
	];
	const digest =
		reason === "return-gap" && !hasSubstantiveUserTurn(unseen)
			? null
			: buildHandoffDigest(unseen, {
					reason,
					maxChars: handoffMaxChars,
				});
	if (!digest) {
		return {
			pointer: null,
			notice: recoveredFromLostSession
				? "› Recovered expired Antigravity session\n"
				: null,
			log: null,
		};
	}

	mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
	const prefix = `handoff-${kh}-`;
	try {
		for (const name of readdirSync(tmpDir)) {
			if (name.startsWith(prefix) && name.endsWith(".md")) {
				try {
					unlinkSync(join(tmpDir, name));
				} catch {}
			}
		}
	} catch {}
	const handoffPath = join(tmpDir, `${prefix}${idx}.md`);
	writeFileSync(handoffPath, digest.markdown, { mode: 0o600 });
	const pointer = handoffPointerLine(handoffPath);

	let notice: string;
	if (reason === "session-recovery") {
		notice = "› Recovered expired Antigravity session (context handed off)\n";
	} else {
		const reasonLabel =
			reason === "mid-chat"
				? "mid-conversation switch"
				: reason === "remote-compaction"
					? "compacted on another model"
					: reason === "manual-compaction"
						? "manual /compact"
						: "turns since last Antigravity reply";
		const omitNote =
			digest.omittedMessages > 0
				? `, ${digest.omittedMessages} earlier omitted`
				: "";
		notice = `› Context handoff (${reasonLabel}): ${digest.includedMessages} message(s)${omitNote} saved for Antigravity\n`;
	}

	return {
		pointer,
		notice,
		log: {
			acpSession: acpId,
			sessionKey: key.slice(0, 8),
			reason,
			handoffMessages: digest.includedMessages,
			handoffChars: digest.chars,
			handoffOmitted: digest.omittedMessages,
		},
	};
}
