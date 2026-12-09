/**
 * Which Claude Code requests an adapter-backed route answers itself (#1178, #1198).
 *
 * Delegates directly to `@hov-router/core`'s shared wire-protocol classifier so
 * the Router and `@hov-router/agy-adapter` share a single source of truth:
 *
 * - `served`: the adapter answers it (session title or main-thread turn);
 *   the request stays on the route.
 * - `helper`: stateless tool-less request (`tools` absent or empty, not a
 *   title, not a subagent); routed to `sideRequests.helperModel` (or `.model`).
 * - `agent`: non-main tool-bearing or subagent request (subagent markers, or
 *   `tools` with `output_config.format`); routed to `sideRequests.agentModel`
 *   (or `.model`, preserving an explicit stock model requested by a subagent).
 */
export {
	classifyAdapterSideRequest as classifyRouteSideRequest,
	type RouteSideRequestClass,
} from "@hov-router/core";
