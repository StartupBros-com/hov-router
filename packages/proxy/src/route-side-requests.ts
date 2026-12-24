/**
 * Which Claude Code requests a profile can send to ordinary routing through
 * `sideRequests`. A standalone `compactModel` opts in only compaction forks.
 *
 * Delegates directly to `@hov-router/core`'s shared 2-layer classifier so
 * Router and `@hov-router/agy-adapter` share a single source of truth:
 *
 * - `served`: actual main-thread turn (`main_turn`); stays on the adapter route.
 * - `helper`: stateless tool-less helper, session `title`, or anchored
 *   main-thread away-recap fork (`fork_recap`); routed to
 *   `sideRequests.helperModel` (or `.model`) when configured (with safe fork
 *   distillation for `fork_recap`).
 * - `compact`: anchored main-thread compaction fork (`fork_compact`); routed to
 *   `sideRequests.compactModel`, defaulting to `sideRequests.agentModel` (or
 *   `.model`) with recency-aware fork distillation.
 * - `agent`: non-main tool-bearing or subagent request (subagent markers, or
 *   `tools` with `output_config.format`); routed to `sideRequests.agentModel`
 *   (or `.model`, preserving an explicit stock model requested by a subagent).
 */
export {
	type ClaudeCodeRequestKind,
	classifyAdapterSideRequest as classifyRouteSideRequest,
	classifyClaudeCodeRequest,
	type RouteSideRequestClass,
	sideRequestClassForKind,
} from "@hov-router/core";
