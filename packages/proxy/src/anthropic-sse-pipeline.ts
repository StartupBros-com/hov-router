import {
	BUFFER_SIZES,
	createStreamLifecycleController,
	registerStreamLifecycle,
	SseFrameBuffer,
} from "@hov-router/core";
import { drainReaderWithDeadline } from "@hov-router/providers/stream-drain";
import {
	ANTHROPIC_SEMANTIC_LIVENESS_ERROR_FRAME,
	type AnthropicLivenessTimeoutMetadata,
	type AnthropicLivenessTimeoutReason,
	type AnthropicSemanticLivenessOptions,
} from "./anthropic-semantic-liveness";
import { claimReleasedStreamSource } from "./anthropic-semantic-preflight";
import {
	type AnthropicTransientSseErrorType,
	createAnthropicSseFrameKindCounts,
	incrementAnthropicSseFrameKindCount,
	type ParsedAnthropicSseFrame,
	parseAndClassifyAnthropicSseFrame,
	scanFastMeaningfulContentDeltaChunk,
} from "./anthropic-sse-frame-classifier";
import {
	type AnthropicStreamOutcome,
	AnthropicStreamOutcomeTracker,
} from "./anthropic-stream-outcome";
import {
	ANTHROPIC_DRAIN_DEADLINE_MS,
	ANTHROPIC_MESSAGE_STOP_FRAME,
	ANTHROPIC_TERMINAL_RECOVERY_GRACE_MS,
	type AnthropicTerminalRecoveryOptions,
	type AnthropicTerminalRecoveryReason,
	type AnthropicTerminalState,
} from "./anthropic-terminal-recovery";

const encoder = new TextEncoder();
const semanticTimeoutBytes = encoder.encode(
	ANTHROPIC_SEMANTIC_LIVENESS_ERROR_FRAME,
);
const messageStopBytes = encoder.encode(ANTHROPIC_MESSAGE_STOP_FRAME);
const parsedSemanticTimeoutFrame = parseAndClassifyAnthropicSseFrame(
	ANTHROPIC_SEMANTIC_LIVENESS_ERROR_FRAME.trimEnd(),
);
const parsedMessageStopFrame = parseAndClassifyAnthropicSseFrame(
	ANTHROPIC_MESSAGE_STOP_FRAME.trimEnd(),
);

function positiveInteger(value: number, optionName: string): number {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new RangeError(`${optionName} must be a positive safe integer`);
	}
	return value;
}

function boundedAgeMs(timestamp: number | null): number | null {
	if (timestamp === null) return null;
	return Math.min(
		Number.MAX_SAFE_INTEGER,
		Math.max(0, performance.now() - timestamp),
	);
}

export interface UnifiedAnthropicSsePipelineOptions {
	/** Optional post-commit semantic liveness monitoring (omit when header-scoped gate is off). */
	liveness?: AnthropicSemanticLivenessOptions | null;
	/** Terminal recovery & drain options (always active on Anthropic Messages SSE). */
	terminalRecovery?: AnthropicTerminalRecoveryOptions;
	/** Called once per chunk with already-parsed SSE frames when the shared parser is healthy. */
	onParsedChunk?: (
		rawChunk: Uint8Array,
		parsedFrames: readonly ParsedAnthropicSseFrame[],
	) => void;
	/**
	 * Optional fast-path callback for chunks strictly verified to contain only
	 * complete, pure-ASCII, non-empty `content_block_delta` frames (`text_delta`,
	 * `thinking_delta`, `input_json_delta`) with no `usage`, `message`, `ping`,
	 * or `error` fields. Enables zero-decode / zero-JSON.parse streaming.
	 */
	onFastMeaningfulDeltaChunk?: (rawChunk: Uint8Array) => void;
	/** Called per chunk after a parser limit failure. */
	onRawChunkFallback?: (rawChunk: Uint8Array) => void;
	/** Called on EOF if an unterminated tail contains newline-terminated lines for usage extraction. */
	onTailLinesFallback?: (tailText: string) => void;
	/** Called once when the stream closes cleanly or after recovery/liveness close. */
	onClose?: (outcome: AnthropicStreamOutcome) => void;
	/** Called once when upstream transport throws. */
	onError?: (error: Error, outcome: AnthropicStreamOutcome) => void;
	/** Called once when downstream cancels (after onTerminalState has fired synchronously). */
	onCancel?: (reason: unknown, outcome: AnthropicStreamOutcome) => void;
}

/**
 * Unified single-pass Anthropic Messages SSE pipeline.
 *
 * Replaces the stacked `createReleasedStream` -> `createAnthropicSemanticLivenessStream`
 * -> `createAnthropicTerminalRecoveryStream` -> `teeStream` (+ `AnthropicStreamOutcomeTracker`
 * + `UsageCollector` + `SseRateLimitSniffer`) chain with:
 *   - ONE `ReadableStream<Uint8Array>` (registered with `StreamLifecycleHandle` so outer
 *     ping-compat, degraded-telemetry, body-admission, shutdown-tracking, and managed-ingress
 *     attach with zero extra `ReadableStream` wrappers),
 *   - ONE `SseFrameBuffer` (one `TextDecoder`), and
 *   - ONE `parseAndClassifyAnthropicSseFrame()` (`JSON.parse`) pass per SSE frame.
 */
export function createUnifiedAnthropicSseStream(
	upstream: ReadableStream<Uint8Array>,
	options: UnifiedAnthropicSsePipelineOptions = {},
): ReadableStream<Uint8Array> {
	const livenessOpts = options.liveness ?? null;
	const semanticTimeoutMs = livenessOpts
		? positiveInteger(livenessOpts.semanticTimeoutMs, "semanticTimeoutMs")
		: 0;
	const meaningfulProgressTimeoutMs =
		livenessOpts?.meaningfulProgressTimeoutMs == null
			? null
			: positiveInteger(
					livenessOpts.meaningfulProgressTimeoutMs,
					"meaningfulProgressTimeoutMs",
				);

	const recoveryOpts = options.terminalRecovery ?? {};
	const gracePeriodMs =
		recoveryOpts.gracePeriodMs ?? ANTHROPIC_TERMINAL_RECOVERY_GRACE_MS;
	const drainDeadlineMs =
		recoveryOpts.drainDeadlineMs ?? ANTHROPIC_DRAIN_DEADLINE_MS;
	const drainAbort = recoveryOpts.drainAbort;

	// Adopt preflight's underlying reader + buffered chunks directly when available
	// so we bypass createReleasedStream's intermediate ReadableStream completely.
	const claimedSource = claimReleasedStreamSource(upstream);
	const reader = claimedSource ? claimedSource.reader : upstream.getReader();
	const preBufferedChunks = claimedSource ? claimedSource.bufferedChunks : null;
	const onUpstreamValueRead = claimedSource
		? claimedSource.onUpstreamValueRead
		: null;
	let preBufferedIndex = 0;

	let frames: SseFrameBuffer | null = new SseFrameBuffer({
		maxFrameBytes: BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES,
		maxBufferBytes: BUFFER_SIZES.SSE_TRANSPORT_TAIL_MAX_BYTES,
	});
	const outcomeTracker = new AnthropicStreamOutcomeTracker();

	let finalized = false;
	let parserDisabled = false;
	let terminalCallbackFired = false;

	// --- Liveness state ---
	let semanticCommitted = false;
	let semanticMonitoringEnded = livenessOpts === null;
	let livenessErrorBoundarySeen = false;
	let transientUpstreamErrorReported = false;
	let livenessMessageStopSeen = false;
	let terminalSuccessReported = false;
	let livenessProtocolClean = true;
	let framesSeen = 0;
	let validProtocolFramesSeen = 0;
	const frameKindCounts = createAnthropicSseFrameKindCounts();
	let lastValidProtocolActivityAt: number | null = null;
	let lastMeaningfulProgressAt: number | null = null;
	let remainingProtocolIdleMs = semanticTimeoutMs;
	let remainingMeaningfulProgressMs: number | null =
		meaningfulProgressTimeoutMs;
	let observationStartedAt: number | null = null;
	let livenessTimer: ReturnType<typeof setTimeout> | null = null;
	let livenessTimerDeadlineAt: number | null = null;
	let livenessCancelPromise: Promise<void> | null = null;

	// --- Terminal recovery state ---
	let terminalDeltaSeen = false;
	let recoveryMessageStopSeen = false;
	let recoveryDisabled = false;
	let terminalFailureSeen = false;
	let recoveryHappened = false;
	let terminalStateFired = false;
	let clientCancelled = false;
	let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
	let upstreamDrainPromise: Promise<void> | null = null;

	const runIsolated = (fn: () => void): void => {
		try {
			fn();
		} catch {
			// Observability / collector callbacks must never corrupt the client stream.
		}
	};

	const clearLivenessTimer = (): void => {
		if (livenessTimer === null) return;
		clearTimeout(livenessTimer);
		livenessTimer = null;
		livenessTimerDeadlineAt = null;
	};

	const clearRecoveryTimer = (): void => {
		if (recoveryTimer === null) return;
		clearTimeout(recoveryTimer);
		recoveryTimer = null;
	};

	const pauseActiveObservation = (): number | null => {
		if (observationStartedAt === null) return null;
		const now = performance.now();
		const elapsedMs = now - observationStartedAt;
		remainingProtocolIdleMs = Math.max(0, remainingProtocolIdleMs - elapsedMs);
		if (remainingMeaningfulProgressMs !== null) {
			remainingMeaningfulProgressMs = Math.max(
				0,
				remainingMeaningfulProgressMs - elapsedMs,
			);
		}
		observationStartedAt = null;
		return now;
	};

	const stopActiveObservation = (): void => {
		pauseActiveObservation();
		clearLivenessTimer();
	};

	const disableRecovery = (): void => {
		recoveryDisabled = true;
		terminalDeltaSeen = false;
		clearRecoveryTimer();
	};

	const markTerminalFailure = (): void => {
		terminalFailureSeen = true;
	};

	const determineTerminalState = (): AnthropicTerminalState => {
		if (clientCancelled) return "client_cancelled";
		if (terminalFailureSeen) return "error";
		if (recoveryMessageStopSeen) return "complete";
		if (terminalDeltaSeen) return recoveryHappened ? "recovered" : "truncated";
		return "truncated";
	};

	const fireTerminalState = (): void => {
		if (terminalStateFired) return;
		terminalStateFired = true;
		const state = determineTerminalState();
		runIsolated(() => recoveryOpts.onTerminalState?.(state));
	};

	const fireCloseCallback = (): void => {
		if (terminalCallbackFired) return;
		terminalCallbackFired = true;
		const outcome = outcomeTracker.finish();
		runIsolated(() => options.onClose?.(outcome));
	};

	const fireErrorCallback = (error: Error): void => {
		if (terminalCallbackFired) return;
		terminalCallbackFired = true;
		const outcome = outcomeTracker.finish();
		runIsolated(() => options.onError?.(error, outcome));
	};

	const fireCancelCallback = (reason: unknown): void => {
		if (terminalCallbackFired) return;
		terminalCallbackFired = true;
		const outcome = outcomeTracker.finish();
		runIsolated(() => options.onCancel?.(reason, outcome));
	};

	const cancelUpstreamForLiveness = (reason: unknown): Promise<void> => {
		if (livenessCancelPromise) return livenessCancelPromise;
		try {
			livenessCancelPromise = reader.cancel(reason);
		} catch (error) {
			livenessCancelPromise = Promise.reject(error);
		}
		return livenessCancelPromise;
	};

	const drainUpstreamReader = (): Promise<void> => {
		if (upstreamDrainPromise) return upstreamDrainPromise;
		upstreamDrainPromise = drainReaderWithDeadline(reader, {
			deadlineMs: drainDeadlineMs,
			drainAbort,
		});
		return upstreamDrainPromise;
	};

	const cancelAfterForcedRecoveryClose = (
		reason: AnthropicTerminalRecoveryReason,
	): void => {
		void drainUpstreamReader().catch((error: unknown) => {
			runIsolated(() => recoveryOpts.onCancelError?.(error, reason));
		});
	};

	const handleDownstreamCancel = (reason: unknown): void => {
		if (finalized) return;
		finalized = true;
		stopActiveObservation();
		clearRecoveryTimer();
		frames = null;
		clientCancelled = true;
		fireTerminalState();
		fireCancelCallback(reason);
		drainAbort?.abort(reason);
		void drainUpstreamReader().catch(() => {
			// Client departure already owns the terminal; cleanup is best-effort.
		});
	};

	const lifecycle = createStreamLifecycleController(handleDownstreamCancel);

	const armLivenessTimer = (now: number, remainingMs: number): void => {
		const delayMs = Math.max(0, Math.ceil(remainingMs));
		livenessTimerDeadlineAt = now + delayMs;
		livenessTimer = setTimeout(handleLivenessTimeout, delayMs);
	};

	const beginActiveObservation = (): void => {
		if (
			finalized ||
			!livenessOpts ||
			!semanticCommitted ||
			semanticMonitoringEnded ||
			observationStartedAt !== null
		) {
			return;
		}
		const now = performance.now();
		observationStartedAt = now;
		const remainingMs =
			remainingMeaningfulProgressMs !== null &&
			remainingMeaningfulProgressMs <= remainingProtocolIdleMs
				? remainingMeaningfulProgressMs
				: remainingProtocolIdleMs;
		const desiredDeadline = now + Math.max(0, Math.ceil(remainingMs));
		if (
			livenessTimer !== null &&
			livenessTimerDeadlineAt !== null &&
			livenessTimerDeadlineAt <= desiredDeadline
		) {
			return;
		}
		clearLivenessTimer();
		armLivenessTimer(now, remainingMs);
	};

	const handleLivenessTimeout = (): void => {
		livenessTimer = null;
		livenessTimerDeadlineAt = null;
		if (
			finalized ||
			!livenessOpts ||
			!semanticCommitted ||
			semanticMonitoringEnded ||
			observationStartedAt === null
		) {
			return;
		}

		const now = performance.now();
		const elapsedMs = now - observationStartedAt;
		remainingProtocolIdleMs = Math.max(0, remainingProtocolIdleMs - elapsedMs);
		if (remainingMeaningfulProgressMs !== null) {
			remainingMeaningfulProgressMs = Math.max(
				0,
				remainingMeaningfulProgressMs - elapsedMs,
			);
		}
		const meaningfulProgressExpiresFirst =
			remainingMeaningfulProgressMs !== null &&
			remainingMeaningfulProgressMs <= remainingProtocolIdleMs;
		const nextRemainingMs = meaningfulProgressExpiresFirst
			? (remainingMeaningfulProgressMs as number)
			: remainingProtocolIdleMs;

		if (nextRemainingMs > 0) {
			observationStartedAt = now;
			armLivenessTimer(now, nextRemainingMs);
			return;
		}

		observationStartedAt = null;
		const timeoutReason: AnthropicLivenessTimeoutReason =
			meaningfulProgressExpiresFirst
				? "meaningful_progress_timeout"
				: "protocol_idle_timeout";
		finalized = true;
		clearRecoveryTimer();
		frames = null;

		const timeoutError = new Error(
			timeoutReason === "meaningful_progress_timeout"
				? "Anthropic stream stopped producing meaningful progress after commitment"
				: "Anthropic stream stopped producing valid protocol activity after commitment",
		);
		const timeoutBytes = semanticTimeoutBytes.slice();
		lifecycle.emitChunk(timeoutBytes);

		// Mirror the synthetic liveness error frame flowing through recovery,
		// outcome tracker, and usage/sniffer observers before close.
		markTerminalFailure();
		disableRecovery();
		outcomeTracker.recordChunkMeta(timeoutBytes.byteLength);
		outcomeTracker.observeParsedFrame(parsedSemanticTimeoutFrame);
		runIsolated(() =>
			options.onParsedChunk?.(timeoutBytes, [parsedSemanticTimeoutFrame]),
		);

		const metadata: AnthropicLivenessTimeoutMetadata = {
			reason: timeoutReason,
			framesSeen,
			validProtocolFramesSeen,
			frameKindCounts: { ...frameKindCounts },
			lastValidProtocolActivityAgeMs: boundedAgeMs(lastValidProtocolActivityAt),
			lastMeaningfulProgressAgeMs: boundedAgeMs(lastMeaningfulProgressAt),
		};
		fireTerminalState();
		runIsolated(() => livenessOpts.onTimeout?.(metadata));
		fireCloseCallback();
		lifecycle.close();
		void cancelUpstreamForLiveness(timeoutError).catch((error) => {
			runIsolated(() => livenessOpts.onCancelError?.(error));
		});
	};

	const inspectLivenessFrame = (
		parsedFrame: ParsedAnthropicSseFrame,
		chunkNow: number | null,
	): number | null => {
		if (!livenessOpts) return chunkNow;
		const classification = parsedFrame.classification;
		framesSeen = Math.min(Number.MAX_SAFE_INTEGER, framesSeen + 1);
		incrementAnthropicSseFrameKindCount(frameKindCounts, classification.kind);
		let activityNow = chunkNow;
		if (classification.validProtocolActivity) {
			validProtocolFramesSeen = Math.min(
				Number.MAX_SAFE_INTEGER,
				validProtocolFramesSeen + 1,
			);
			if (activityNow === null) activityNow = performance.now();
			lastValidProtocolActivityAt = activityNow;
		}
		if (classification.kind === "malformed") livenessProtocolClean = false;
		if (classification.kind === "error") {
			if (semanticCommitted && classification.transientErrorType) {
				if (!transientUpstreamErrorReported) {
					transientUpstreamErrorReported = true;
					const errType: AnthropicTransientSseErrorType =
						classification.transientErrorType;
					runIsolated(() => livenessOpts.onTransientUpstreamError?.(errType));
				}
			}
			livenessErrorBoundarySeen = true;
			semanticMonitoringEnded = true;
			stopActiveObservation();
			return activityNow;
		}
		if (classification.kind === "message_stop") {
			livenessMessageStopSeen = true;
			semanticMonitoringEnded = true;
			stopActiveObservation();
			return activityNow;
		}
		if (semanticMonitoringEnded) return activityNow;

		switch (classification.kind) {
			case "meaningful":
			case "unknown":
				semanticCommitted = true;
				remainingProtocolIdleMs = semanticTimeoutMs;
				if (meaningfulProgressTimeoutMs !== null) {
					remainingMeaningfulProgressMs = meaningfulProgressTimeoutMs;
				}
				if (activityNow === null) activityNow = performance.now();
				lastMeaningfulProgressAt = activityNow;
				return activityNow;
			case "terminal_delta":
				semanticMonitoringEnded = true;
				stopActiveObservation();
				return activityNow;
			case "keepalive":
			case "structural":
				if (semanticCommitted && classification.validProtocolActivity) {
					remainingProtocolIdleMs = semanticTimeoutMs;
				}
				return activityNow;
			case "malformed":
				return activityNow;
		}
	};

	const inspectRecoveryFrame = (parsedFrame: ParsedAnthropicSseFrame): void => {
		if (recoveryDisabled || recoveryMessageStopSeen) return;
		switch (parsedFrame.classification.kind) {
			case "message_stop":
				recoveryMessageStopSeen = true;
				clearRecoveryTimer();
				return;
			case "error":
				markTerminalFailure();
				disableRecovery();
				return;
			case "terminal_delta":
				terminalDeltaSeen = true;
				armRecoveryTimer();
				return;
			case "malformed":
			case "unknown":
				disableRecovery();
				return;
			case "keepalive":
			case "structural":
			case "meaningful":
				return;
		}
	};

	const emitCompletedTailDelimiter = (
		delimiter: string,
		parsedTail: ParsedAnthropicSseFrame | null,
	): void => {
		if (!delimiter) return;
		const delimBytes = encoder.encode(delimiter);
		lifecycle.emitChunk(delimBytes);
		outcomeTracker.recordChunkMeta(delimBytes.byteLength);
		if (parsedTail) {
			outcomeTracker.observeParsedFrame(parsedTail);
			runIsolated(() => options.onParsedChunk?.(delimBytes, [parsedTail]));
		}
	};

	const recover = (
		reason: AnthropicTerminalRecoveryReason,
		missingEventDelimiter = "",
		parsedTail: ParsedAnthropicSseFrame | null = null,
	): void => {
		if (finalized || recoveryMessageStopSeen || recoveryDisabled) return;

		finalized = true;
		recoveryHappened = true;
		stopActiveObservation();
		clearRecoveryTimer();
		frames = null;

		emitCompletedTailDelimiter(missingEventDelimiter, parsedTail);
		const stopBytes = messageStopBytes.slice();
		lifecycle.emitChunk(stopBytes);
		// Synthesized message_stop is observed by OutcomeTracker + UsageCollector
		// (post-recovery) but NEVER by SemanticLiveness (so clean terminal route
		// success stays strictly bound to real upstream message_stop + EOF).
		outcomeTracker.recordChunkMeta(stopBytes.byteLength);
		outcomeTracker.observeParsedFrame(parsedMessageStopFrame);
		runIsolated(() =>
			options.onParsedChunk?.(stopBytes, [parsedMessageStopFrame]),
		);

		fireTerminalState();
		fireCloseCallback();
		lifecycle.close();
		runIsolated(() => recoveryOpts.onRecovery?.(reason));
		cancelAfterForcedRecoveryClose(reason);
	};

	const flushBufferedTail = (): {
		rawTail: string;
		missingEventDelimiter: string;
		parsedTail: ParsedAnthropicSseFrame | null;
	} => {
		if (!frames || parserDisabled) {
			return { rawTail: "", missingEventDelimiter: "", parsedTail: null };
		}
		const activeFrames = frames;
		frames = null;
		let rawTail = "";
		try {
			rawTail = activeFrames.flush();
		} catch (error) {
			disableRecovery();
			outcomeTracker.captureExternalParserFailure(error);
			return { rawTail: "", missingEventDelimiter: "", parsedTail: null };
		}
		if (rawTail.length === 0) {
			return { rawTail: "", missingEventDelimiter: "", parsedTail: null };
		}
		// If recovery already observed a blank-line-terminated message_stop (or was
		// already disabled), trailing bytes are never completed with a delimiter.
		if (recoveryDisabled || recoveryMessageStopSeen) {
			return { rawTail, missingEventDelimiter: "", parsedTail: null };
		}
		const parsedTail = parseAndClassifyAnthropicSseFrame(rawTail);
		inspectRecoveryFrame(parsedTail);
		if (recoveryDisabled) {
			return { rawTail, missingEventDelimiter: "", parsedTail };
		}
		const missingEventDelimiter = rawTail.endsWith("\r\n")
			? "\r\n"
			: rawTail.endsWith("\n")
				? "\n"
				: "\n\n";
		return { rawTail, missingEventDelimiter, parsedTail };
	};

	const handleRecoveryTimeout = (): void => {
		recoveryTimer = null;
		if (finalized || recoveryDisabled) return;
		const { missingEventDelimiter, parsedTail } = flushBufferedTail();
		if (recoveryDisabled) return;
		if (recoveryMessageStopSeen) {
			finalized = true;
			stopActiveObservation();
			clearRecoveryTimer();
			frames = null;
			emitCompletedTailDelimiter(missingEventDelimiter, parsedTail);
			fireTerminalState();
			fireCloseCallback();
			lifecycle.close();
			cancelAfterForcedRecoveryClose("timeout");
			return;
		}
		recover("timeout", missingEventDelimiter, parsedTail);
	};

	const armRecoveryTimer = (): void => {
		if (
			recoveryTimer !== null ||
			finalized ||
			recoveryMessageStopSeen ||
			recoveryDisabled
		) {
			return;
		}
		recoveryTimer = setTimeout(handleRecoveryTimeout, gracePeriodMs);
	};

	const onParsedChunk = options.onParsedChunk;
	const onFastMeaningfulDeltaChunk = options.onFastMeaningfulDeltaChunk;
	const onRawChunkFallback = options.onRawChunkFallback;
	const allowFastDeltaPath =
		!onParsedChunk || onFastMeaningfulDeltaChunk !== undefined;

	const observeFastMeaningfulDeltaChunk = (
		chunk: Uint8Array,
		frameCount: number,
		readNow: number | null,
	): void => {
		outcomeTracker.recordFastMeaningfulDeltaChunk(chunk.byteLength, frameCount);
		if (livenessOpts !== null) {
			framesSeen = Math.min(Number.MAX_SAFE_INTEGER, framesSeen + frameCount);
			frameKindCounts.meaningful = Math.min(
				Number.MAX_SAFE_INTEGER,
				frameKindCounts.meaningful + frameCount,
			);
			validProtocolFramesSeen = Math.min(
				Number.MAX_SAFE_INTEGER,
				validProtocolFramesSeen + frameCount,
			);
			const now = readNow ?? performance.now();
			lastValidProtocolActivityAt = now;
			if (!semanticMonitoringEnded) {
				semanticCommitted = true;
				remainingProtocolIdleMs = semanticTimeoutMs;
				if (meaningfulProgressTimeoutMs !== null) {
					remainingMeaningfulProgressMs = meaningfulProgressTimeoutMs;
				}
				lastMeaningfulProgressAt = now;
			}
		}
		if (onFastMeaningfulDeltaChunk) {
			try {
				onFastMeaningfulDeltaChunk(chunk);
			} catch {
				// Observability / collector callbacks must never corrupt the client stream.
			}
		}
	};

	const inspectChunk = (chunk: Uint8Array, readNow: number | null): void => {
		outcomeTracker.recordChunkMeta(chunk.byteLength);
		if (parserDisabled || !frames) {
			if (onRawChunkFallback) {
				try {
					onRawChunkFallback(chunk);
				} catch {
					// Observability / collector callbacks must never corrupt the client stream.
				}
			}
			return;
		}

		let rawFrames: string[];
		try {
			rawFrames = frames.push(chunk);
		} catch (error) {
			parserDisabled = true;
			frames = null;
			livenessProtocolClean = false;
			semanticMonitoringEnded = true;
			stopActiveObservation();
			disableRecovery();
			outcomeTracker.captureExternalParserFailure(error);
			if (onRawChunkFallback) {
				try {
					onRawChunkFallback(chunk);
				} catch {
					// Observability / collector callbacks must never corrupt the client stream.
				}
			}
			return;
		}

		const frameCount = rawFrames.length;
		if (frameCount === 0) {
			if (onParsedChunk) {
				try {
					onParsedChunk(chunk, []);
				} catch {
					// Observability / collector callbacks must never corrupt the client stream.
				}
			}
			return;
		}

		let chunkNow = readNow;
		const parsedFrames: ParsedAnthropicSseFrame[] = new Array(frameCount);
		for (let i = 0; i < frameCount; i++) {
			const parsedFrame = parseAndClassifyAnthropicSseFrame(
				rawFrames[i] as string,
			);
			parsedFrames[i] = parsedFrame;
			chunkNow = inspectLivenessFrame(parsedFrame, chunkNow);
			inspectRecoveryFrame(parsedFrame);
			outcomeTracker.observeParsedFrame(parsedFrame);
		}

		if (onParsedChunk) {
			try {
				onParsedChunk(chunk, parsedFrames);
			} catch {
				// Observability / collector callbacks must never corrupt the client stream.
			}
		}
	};

	const stream = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				lifecycle.bindController(controller);
			},

			async pull() {
				while (true) {
					if (finalized || lifecycle.settled) return;
					try {
						let value: Uint8Array;
						let readNow: number | null = null;
						if (
							preBufferedChunks &&
							preBufferedIndex < preBufferedChunks.length
						) {
							const buffered = preBufferedChunks[preBufferedIndex++];
							if (!buffered) continue;
							value = buffered;
						} else {
							beginActiveObservation();
							const next = await reader.read();
							readNow = pauseActiveObservation();
							if (finalized || lifecycle.settled) return;

							if (next.done) {
								// Liveness clean terminal success requires a real upstream
								// blank-line-delimited message_stop before EOF.
								const shouldReportCleanSuccess =
									livenessOpts !== null &&
									livenessMessageStopSeen &&
									!livenessErrorBoundarySeen &&
									livenessProtocolClean &&
									!parserDisabled;

								const { rawTail, missingEventDelimiter, parsedTail } =
									flushBufferedTail();

								if (
									terminalDeltaSeen &&
									!recoveryMessageStopSeen &&
									!recoveryDisabled
								) {
									recover("eof", missingEventDelimiter, parsedTail);
									return;
								}

								finalized = true;
								clearLivenessTimer();
								clearRecoveryTimer();
								frames = null;

								if (shouldReportCleanSuccess && !terminalSuccessReported) {
									terminalSuccessReported = true;
									runIsolated(() => livenessOpts?.onTerminalSuccess?.());
								}

								if (recoveryMessageStopSeen && missingEventDelimiter) {
									emitCompletedTailDelimiter(missingEventDelimiter, parsedTail);
								} else if (rawTail.length > 0) {
									outcomeTracker.observeExternalTruncatedTail(rawTail);
									// Preserve UsageCollector's line-based parsing if a trailing
									// incomplete SSE event had a newline-terminated data line.
									if (rawTail.includes("\n")) {
										runIsolated(() => options.onTailLinesFallback?.(rawTail));
									}
								}

								fireTerminalState();
								fireCloseCallback();
								lifecycle.close();
								reader.releaseLock();
								return;
							}

							onUpstreamValueRead?.();
							value = next.value;
						}

						const fastDeltaCount =
							allowFastDeltaPath && !parserDisabled && frames?.isClean
								? scanFastMeaningfulContentDeltaChunk(
										value,
										BUFFER_SIZES.SSE_TRANSPORT_FRAME_MAX_BYTES,
									)
								: 0;
						if (fastDeltaCount > 0) {
							const emitted = lifecycle.emitCleanNonPingChunk(value);
							observeFastMeaningfulDeltaChunk(value, fastDeltaCount, readNow);
							if (emitted) return;
							continue;
						}

						const emitted = lifecycle.emitChunk(value);
						inspectChunk(value, readNow);

						if (livenessOpts !== null && livenessErrorBoundarySeen) {
							finalized = true;
							clearLivenessTimer();
							clearRecoveryTimer();
							frames = null;
							fireTerminalState();
							fireCloseCallback();
							lifecycle.close();
							const terminalError = new Error(
								"Anthropic stream emitted a terminal SSE error event",
							);
							void cancelUpstreamForLiveness(terminalError).catch((error) => {
								runIsolated(() => livenessOpts.onCancelError?.(error));
							});
							return;
						}

						if (emitted) return;
						// If an attached chunk transform buffered the entire chunk, loop
						// to pull the next upstream chunk so the ReadableStream never stalls.
					} catch (error) {
						stopActiveObservation();
						clearRecoveryTimer();
						if (finalized || lifecycle.settled) return;
						finalized = true;
						frames = null;
						markTerminalFailure();
						fireTerminalState();
						const err =
							error instanceof Error ? error : new Error(String(error));
						fireErrorCallback(err);
						lifecycle.error(error);
						reader.releaseLock();
						return;
					}
				}
			},

			cancel(reason) {
				return lifecycle.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);

	return registerStreamLifecycle(stream, lifecycle.handle);
}
