import type * as acp from "@agentclientprotocol/sdk";
import type {
	HostDeps,
	ResponseCtx,
	Segment,
	Sess,
	TurnArgs,
} from "./host-types";
import { ProcessSupervisor } from "./process-supervisor";
import { clampEffort, SessionManager } from "./session-manager";
import { TurnRunner } from "./turn-runner";

export {
	type Ev,
	fingerprint,
	type HostDeps,
	type Segment,
	type Sess,
	SIGN_IN_HINT,
	type State,
	type TurnArgs,
	type TurnUsage,
	truncateWordBoundary,
	turnUsage,
} from "./host-types";
export { clampEffort };

/**
 * Thin facade coordinating one `agy acp` process for one workspace across its
 * single-responsibility components:
 * - `ProcessSupervisor` (spawn/init, watchdog, active-tool heartbeats, SIGKILL)
 * - `SessionManager` (`session/new`, `session/resume`, `-32002` recovery, clamping)
 * - `TurnRunner` (`session/prompt`, event reducer, tool batching, FIFO permissions)
 * - `history-sync` (pure compaction/rewind/dedup/handoff planning)
 * - `sse-streamer` (Anthropic SSE framing, silence-gated 25 s ping, disconnect grace)
 */
export class AgentHost {
	private readonly supervisor: ProcessSupervisor;
	private readonly sessionManager: SessionManager;
	private readonly turnRunner: TurnRunner;

	constructor(
		readonly workspace: string,
		deps: HostDeps,
	) {
		this.supervisor = new ProcessSupervisor(workspace, deps, {
			getSessions: () => this.sessionManager.sessions.values(),
			onUpdate: (n) => this.turnRunner.onUpdate(n),
			onPermission: (r, s) => this.turnRunner.onPermission(r, s),
			onAgentExit: () => this.turnRunner.failAllActiveOnAgentExit(),
			cancelTask: (t, why, fault) => this.turnRunner.cancelTask(t, why, fault),
			mapRpcError: (e, what, acpSession, model) =>
				this.turnRunner.rpcError(e, what, acpSession, model),
		});
		this.sessionManager = new SessionManager(
			workspace,
			deps,
			this.supervisor,
			(e, what, acpSession, model) =>
				this.turnRunner.rpcError(e, what, acpSession, model),
		);
		this.turnRunner = new TurnRunner(
			workspace,
			deps,
			this.supervisor,
			this.sessionManager,
		);
	}

	get live(): boolean {
		return this.supervisor.live;
	}

	set live(v: boolean) {
		this.supervisor.live = v;
	}

	get lastUsed(): number {
		return this.supervisor.lastUsed;
	}

	set lastUsed(v: number) {
		this.supervisor.lastUsed = v;
	}

	get sessions(): Map<string, Sess> {
		return this.sessionManager.sessions;
	}

	get busy(): boolean {
		return this.supervisor.busy;
	}

	get holdsAnswer(): boolean {
		return this.supervisor.holdsAnswer;
	}

	get stopping(): boolean {
		return this.supervisor.isStopping;
	}

	waitForStop(): Promise<void> {
		return this.supervisor.waitForStop();
	}

	get hasProcess(): boolean {
		return this.supervisor.hasProcess;
	}

	get activeTurnCount(): number {
		return this.supervisor.activeTurnCount;
	}

	reserve() {
		this.supervisor.reserve();
	}

	releaseIfUnused() {
		this.supervisor.releaseIfUnused();
	}

	segment(key: string, fp: string): Segment | undefined {
		return this.sessionManager.segment(key, fp);
	}

	awaitingAnswer(key: string): boolean {
		return this.sessionManager.awaitingAnswer(key);
	}

	compactionInfo(key: string) {
		return this.sessionManager.compactionInfo(key);
	}

	/** Inject an ACP session/update frame directly (used by unit tests for late/orphan updates). */
	onUpdate(n: acp.SessionNotification) {
		this.turnRunner.onUpdate(n);
	}

	turn(a: TurnArgs): Promise<Response> {
		return this.turnRunner.runTurn(a);
	}

	streamSegment(seg: Segment, model: string, ctx: ResponseCtx): Response {
		return this.turnRunner.streamSegment(seg, model, ctx);
	}

	/** Continue a turn whose last response yielded; null when this conversation has none (see TurnRunner). */
	attachYielded(
		a: Parameters<TurnRunner["attachYielded"]>[0],
	): Promise<Response | null> {
		return this.turnRunner.attachYielded(a);
	}

	stopIdle(why: string): Promise<boolean> {
		return this.supervisor.stopIdle(why);
	}

	shutdown(): Promise<void> {
		return this.supervisor.shutdown();
	}
}
