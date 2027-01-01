#!/usr/bin/env bash
#
# deploy-hov-router.sh — deploy hov-router to the production systemd stack.
#
# WHY THIS SCRIPT EXISTS
#   Production has historically been deployed by hand: build whatever branch
#   happens to be checked out, hand-type a short hash into the binary
#   filename, hand-edit the root-owned systemd pin, restart. Nothing forced
#   deployed code to actually be on `main` — see the pile of hand-named
#   binaries (hov-router-v*-drill-*, -logfix-*, -progate-*, ...) in
#   /home/will/.config/hov-router. This script replaces that process
#   with one command, and — the actual point — it only ever ships the freshly
#   fetched origin/main tip. Run it from any checkout of the repository: that
#   checkout's branch, HEAD and uncommitted files are never built, and the
#   deploy itself runs origin/main's own copy of this script.
#
# USAGE
#   scripts/deploy-hov-router.sh            Build, deploy, restart, verify.
#                                        Refuses, before the build, when that
#                                        needs a full restart.
#   scripts/deploy-hov-router.sh --full-restart  Deploy even then. A full
#                                        restart closes the port on every
#                                        client: use it with the operator's go.
#   scripts/deploy-hov-router.sh --no-prune  Deploy normally, but preserve all old
#                                        binaries, guards, runners, pin backups
#                                        and their bootstrap snapshots
#                                        (including recovery backups).
#                                        Skips only step 8; all gates still run.
#   scripts/deploy-hov-router.sh --check    Run the source gate, then report what
#                                        a deploy would do: the target SHA, the
#                                        live git_sha, what the target's
#                                        migrations do to the live database's
#                                        layout, and "backend-only", "full
#                                        restart: <first differing field>" or
#                                        "unknown: <reason>". Takes
#                                        no lock, builds nothing, and never
#                                        uses sudo or systemd; it creates and
#                                        removes a temporary worktree. Exits 0
#                                        when the gate passes.
#
# WHAT A FULL RUN DOES
#   0. Fetch the explicit refs/heads/main ref (quiet), create a detached
#      worktree at that tip, and run the worktree's own copy of this script
#      from it. The worktree is removed afterwards, also on failure or
#      interrupt, and the exit status passes through.
#   1. Fetch again, then refuse unless that worktree is detached at the SHA
#      step 0 named, the SHA is still refs/remotes/origin/main, the worktree
#      is clean, and package versions are not behind the highest v* tag
#      already contained in HEAD.
#   2. Require the pinned-build drop-in to contain no operator policy outside
#      its deploy-owned markers, then create a second detached worktree at the
#      verified SHA, install its locked dependencies, and build there. Refuse
#      a `bun` on PATH, or a built binary's embedded runtime, that differs
#      from the snapshot's .bun-version.
#   3. Copy the binary to
#      /home/will/.config/hov-router/hov-router-v<version>-<short-sha>
#      and install the source-controlled guard + policy as an immutable pair
#      under guards/<full-sha>/.
#   4. Back up, then atomically replace the deploy-owned systemd pin
#      (/etc/systemd/system/hov-router.service.d/50-pinned-build.conf).
#      Operator policy must live in a later drop-in such as
#      90-operator-policy.conf.
#   5. `systemctl daemon-reload && systemctl restart hov-router.service`,
#      unless the running runner, guard, policy, timing and transaction
#      modules match the candidate byte for byte and the target's migrations
#      only add tables and columns: then only the backend is replaced
#      (backend-only handoff).
#      A full restart gives the running guard HOV_ROUTER_DEPLOY_STOP_GRACE_SECS
#      (300 by default, 0-3600) to drain once it stops listening, then cuts
#      that one process, so new connections are refused for about that long
#      plus the stack's stop and start, not for the guard's whole 600 s
#      shutdown grace (#1101).
#   6. Poll both proxy and guard health endpoints until they respond.
#   7. Require exact binary SHA, guard source ID, and guard policy ID matches.
#      Any failure after the pin backup restores the old pin and restarts it.
#   8. Prune old binaries, guard pairs, and pin backups conservatively. Keeps
#      one pin backup, this deploy's own (the pin it replaced), with its
#      bootstrap snapshot, and removes snapshots whose backup is gone. Keeps
#      only the binaries, guards and runners the new pin or that backup
#      names, plus this deploy's own: what is running and what rollback
#      restores. Never removes the artifacts that are newly deployed or
#      currently pinned.
#   9. After the summary, restart the Antigravity adapter (a user unit, with
#      --no-block) when packages/agy-adapter or packages/core changed since
#      the build it runs. --check reports whether a deploy would.
#
# REQUIRES: git, node, bun, curl, systemctl, systemd-analyze, and sudo
# (for the systemd pin + restart). Without ss (iproute2), a full restart
# keeps the old guard's whole drain.
#
set -Eeuo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# shellcheck source=deploy-hov-router-lib.sh
source "$REPO_ROOT/scripts/deploy-hov-router-lib.sh"

DEST="/home/will/.config/hov-router"
PIN="/etc/systemd/system/hov-router.service.d/50-pinned-build.conf"
LEGACY_UNIT_FILE="/etc/systemd/system/ccflare-stack.service"
HEALTH_URL="http://127.0.0.1:8788/health"
GUARD_HEALTH_URL="http://127.0.0.1:8788/_guard/health"
HEALTH_WAIT_SECS=60
# Pruning always keeps what the live pin and the kept backup name: the build
# that is running (a backend-only or worker handoff writes the retained guard,
# worker and runner into the new pin) and the one rollback restores. Older
# builds have no reader, so each limit keeps only this deploy's own artifacts.
KEEP_BINARIES=1
KEEP_GUARDS=1
KEEP_RUNNERS=1
# Rollback reads only the backup this deploy took. Older pins have no reader:
# going further back is a revert on main and a deploy.
KEEP_BACKUPS=1
GUARD_POLICY_ID="pool-exhaustion-finite-recovery-v1"
ROLLBACK_HARD_FAILURE=70

PIN_BACKUP=""
PIN_RENDERED=""
PIN_STAGED=""
PIN_ROLLBACK_ARMED=0
BOOTSTRAP_ROLLBACK_SNAPSHOT=""
BOOTSTRAP_ROLLBACK_DIGEST=""
SERVICE_RESTART_ATTEMPTED=0
BACKEND_DEPLOYMENT=0
WORKER_DEPLOYMENT=0
WORKER_PREPARED=0
HANDOFF_DIR="$DEST/handoff"
GUARD_STAGE_DIR=""
RUNNER_STAGE_DIR=""
BOOTSTRAP_PARENT=""
BOOTSTRAP_ROOT=""
BUILD_SNAPSHOT_PARENT=""
BUILD_SOURCE_ROOT=""
BUILD_SOURCE_REGISTERED=0
PRIOR_PROXY_HEALTH_JSON=""
PRIOR_GUARD_HEALTH_JSON=""
PROXY_HEALTH_JSON=""
GUARD_HEALTH_JSON=""

poll_stack_health() {
	PROXY_HEALTH_JSON=""
	GUARD_HEALTH_JSON=""
	# A held port takes the connection before any guard answers it, so each
	# look needs its own limit.
	local deadline=$((SECONDS + HEALTH_WAIT_SECS))
	while ((SECONDS < deadline)); do
		PROXY_HEALTH_JSON="$(curl -sf --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
		GUARD_HEALTH_JSON="$(curl -sf --max-time 5 "$GUARD_HEALTH_URL" 2>/dev/null || true)"
		if [[ -n "$PROXY_HEALTH_JSON" && -n "$GUARD_HEALTH_JSON" ]]; then
			return 0
		fi
		sleep 1
	done
	return 1
}

verify_service_process_identity() {
	if [[ "$#" -ne 2 ]]; then
		return 2
	fi
	local guard_json="$1" expected_runner="$2" main_pid health_runner_pid
	main_pid="$(systemctl show hov-router.service --property MainPID --value)" || return 1
	health_runner_pid="$(
		node -e '
			try {
				const value = JSON.parse(process.argv[1])?.runtime?.process?.runnerPid;
				if (!Number.isSafeInteger(value)) process.exit(1);
				process.stdout.write(String(value));
			} catch { process.exit(1); }
		' "$guard_json"
	)" || return 1
	[[ "$main_pid" == "$health_runner_pid" ]] || return 1
	verify_process_start_identity "$main_pid" "$expected_runner" || return 1
	printf '%s\n' "$main_pid"
}

# Run a full-restart command with the deploy stop grace applied to the guard
# running now (restart_with_stop_grace, #1101). The guard's PID, script and
# port come from its health, read just before the restart.
restart_with_deploy_stop_grace() {
	local health guard_fields=()
	health="$(curl -sf --max-time 5 "$GUARD_HEALTH_URL" 2>/dev/null || true)"
	readarray -t guard_fields < <(
		node -e '
			let h = {};
			try { h = JSON.parse(process.argv[1]); } catch {}
			const managed = h?.managedWorkers !== undefined;
			const owner = h?.managedWorkers?.owner;
			const pid = managed ? owner?.process?.pid : h?.runtime?.process?.guardPid;
			const script = managed ? owner?.artifact?.path : h?.runtime?.artifacts?.guard?.path;
			const port = h?.listenPort;
			const start = owner?.process?.startTime;
			console.log(Number.isSafeInteger(pid) ? pid : "");
			console.log(typeof script === "string" ? script : "");
			console.log(Number.isSafeInteger(port) ? port : "");
			console.log(managed ? (typeof start === "string" && /^\d+$/.test(start) ? start : "invalid") : "");
		' "$health"
	)
	if [[ -n "${guard_fields[3]-}" && "$(process_start_ticks "${guard_fields[0]-}" /proc 2>/dev/null)" != "${guard_fields[3]}" ]]; then
		guard_fields[0]=""
	fi
	restart_with_stop_grace "${guard_fields[0]-}" "${guard_fields[1]-}" "${guard_fields[2]-}" "$DEPLOY_STOP_GRACE_MS" /proc "$@"
}

restore_bootstrap_pair() {
	sudo node --input-type=module - "${BOOTSTRAP_ROLLBACK_MODULE:-$SOURCE_TRANSACTION}" "$BOOTSTRAP_ROLLBACK_SNAPSHOT" "$BOOTSTRAP_ROLLBACK_DIGEST" <<'NODE'
import {pathToFileURL} from "node:url";
const [modulePath,snapshot,digest]=process.argv.slice(2);
const {restoreBootstrapRollback}=await import(pathToFileURL(modulePath));
restoreBootstrapRollback(snapshot,digest);
NODE
}

# Decide which restart a deploy of HEAD_SHA from source-root needs: --check
# reports it, a deploy refuses on it before the build and acts on it in step 4.
# An optional second argument, sudo, reads the handoff state as root. Sets
# RESTART_STATUS and RESTART_REASON (the classifier's, unless the database rules
# a backend swap out), SCHEMA_DIGEST and SCHEMA_NOTE. Fails only when the
# source's schema digest cannot be computed.
decide_restart() {
	local source_root="$1" unit=""
	local -a decided=() as=()
	[[ -z "${2:-}" ]] || as=("$2")
	SCHEMA_DIGEST="" SCHEMA_NOTE="" RESTART_REASON="" RESTART_STATUS=0
	readarray -t decided < <(judge_schema "$source_root" "$HANDOFF_DIR/runtime.json")
	SCHEMA_DIGEST="${decided[0]:-}" SCHEMA_NOTE="${decided[2]:-}"
	[[ -n "$SCHEMA_DIGEST" ]] || return 1
	if renders_installed_pin "$PIN" "$GUARD_POLICY_ID"; then unit=same-unit; fi
	if [[ ! -f "$source_root/scripts/hov-router-deploy-classify.mjs" ]]; then
		RESTART_STATUS=2 RESTART_REASON="deployment classifier unavailable"
		return 0
	fi
	RESTART_REASON="$("${as[@]}" node "$source_root/scripts/hov-router-deploy-classify.mjs" "$HANDOFF_DIR/runtime.json" "$REPO_ROOT" "$HEAD_SHA" "$SCHEMA_DIGEST" "$GUARD_HEALTH_URL" "$unit")" || RESTART_STATUS=$?
	if ((RESTART_STATUS == 1)) && [[ -z "$RESTART_REASON" ]]; then
		RESTART_STATUS=2 RESTART_REASON="the classifier gave no reason"
	fi
	if ((RESTART_STATUS == 0)) && [[ "${decided[1]:-}" != shared ]]; then
		RESTART_STATUS=1 RESTART_REASON="the running build cannot share the upgraded database"
	fi
	if ((RESTART_STATUS == 1)); then
		# The new build replaces everything, so it records its own schema.
		SCHEMA_DIGEST="$(deploy_schema_digest "$source_root")" || return 1
	fi
}

# Go on only with a decided restart. An unknown verdict, or a classifier that
# died, stops nothing. A full restart closes the port on every client, so one runs
# only when it was asked for by name.
require_decided_restart() {
	case "$RESTART_STATUS" in
		0 | 3 | 4) return 0 ;;
		1) ;;
		*)
			echo "HOLD: ${RESTART_REASON:-the classifier exited $RESTART_STATUS}; no process stop authorized" >&2
			return 70
			;;
	esac
	((!FULL_RESTART)) || return 0
	echo "refusing to deploy: this needs a full restart: $RESTART_REASON${SCHEMA_NOTE:+ ($SCHEMA_NOTE)}" >&2
	echo "It refuses every new connection until the guard has drained and the stack is back. With the operator's go, run it again with --full-restart." >&2
	return 1
}

# --check: report what a deploy of HEAD_SHA would do, without a lock, a build,
# sudo or systemd.
report_deploy_plan() {
	local live_json live_sha
	echo "==> What a deploy would do:"
	echo "target:  ${HEAD_SHA:0:12} (refs/remotes/origin/main, v$VERSION)"
	live_json="$(curl -sf --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
	live_sha="$(
		node -e '
			try {
				const value = JSON.parse(process.argv[1])?.git_sha;
				if (typeof value === "string" && /^[0-9a-f]{7,40}$/.test(value)) process.stdout.write(value);
			} catch {}
		' "$live_json"
	)"
	if [[ -z "$live_sha" ]]; then
		echo "live:    unavailable ($HEALTH_URL reported no git_sha)"
	elif [[ "$HEAD_SHA" == "$live_sha"* ]]; then
		echo "live:    $live_sha (already the target; a deploy would rebuild and re-verify it)"
	else
		echo "live:    $live_sha"
	fi
	local legacy_reason
	if legacy_reason="$(legacy_unit_host_reason "$LEGACY_UNIT_FILE" "$PIN" "")"; then
		echo "host:    a deploy refuses: $legacy_reason; move this host once with scripts/hov-router-cutover.sh"
	fi
	if ! decide_restart "$REPO_ROOT"; then
		echo "restart: unknown: could not compute the target's schema digest"
		return 0
	fi
	if [[ -n "$SCHEMA_NOTE" ]]; then echo "schema:  $SCHEMA_NOTE"; fi
	case "$RESTART_STATUS" in
		0) echo "restart: backend-only (the running guard and runner stay up)" ;;
		1) echo "restart: full restart: $RESTART_REASON" ;;
		3) echo "restart: compatible worker transaction: $RESTART_REASON" ;;
		4) echo "restart: no runtime change: $RESTART_REASON" ;;
		*) echo "restart: unknown: ${RESTART_REASON:-the classifier exited $RESTART_STATUS}" ;;
	esac
}

rollback_on_failure() {
	local status="$1"
	trap - EXIT
	# A TERM or HUP may have started this cleanup; another one (a process-group
	# signal that step 0 also forwards) must not cut it short. Neither must a
	# Ctrl-C: between the stop and the restart it would leave the service down.
	trap '' TERM HUP INT
	set +e

	# Step 0's worktree. A deploy running from it removes only its own build
	# snapshot; the invoking script removes this one after that deploy exits.
	if [[ -n "$BOOTSTRAP_ROOT" ]]; then
		if ! remove_verified_source_snapshot "$REPO_ROOT" "$BOOTSTRAP_ROOT"; then
			echo "WARNING: could not remove deploy bootstrap snapshot $BOOTSTRAP_ROOT" >&2
		fi
	fi
	if [[ -n "$BOOTSTRAP_PARENT" && -d "$BOOTSTRAP_PARENT" ]]; then
		if ! rmdir "$BOOTSTRAP_PARENT" 2>/dev/null; then
			echo "WARNING: deploy bootstrap snapshot parent was not empty: $BOOTSTRAP_PARENT" >&2
		fi
	fi

	if [[ "$BUILD_SOURCE_REGISTERED" == "1" && -n "$BUILD_SOURCE_ROOT" ]]; then
		if ! remove_verified_source_snapshot "$REPO_ROOT" "$BUILD_SOURCE_ROOT"; then
			echo "WARNING: could not remove verified source snapshot $BUILD_SOURCE_ROOT" >&2
		else
			BUILD_SOURCE_REGISTERED=0
		fi
	fi
	if [[ -n "$BUILD_SNAPSHOT_PARENT" && -d "$BUILD_SNAPSHOT_PARENT" ]]; then
		if ! rmdir "$BUILD_SNAPSHOT_PARENT" 2>/dev/null; then
			echo "WARNING: verified source snapshot parent was not empty: $BUILD_SNAPSHOT_PARENT" >&2
		fi
	fi

	[[ -n "$PIN_RENDERED" && -f "$PIN_RENDERED" ]] && rm -f "$PIN_RENDERED"
	if [[ -n "$GUARD_STAGE_DIR" && -d "$GUARD_STAGE_DIR" ]]; then
		for guard_module in "${GUARD_MODULES[@]}"; do rm -f "$GUARD_STAGE_DIR/$guard_module"; done
		rmdir "$GUARD_STAGE_DIR" 2>/dev/null
	fi
	if [[ -n "$RUNNER_STAGE_DIR" && -d "$RUNNER_STAGE_DIR" ]]; then
		rm -f "$RUNNER_STAGE_DIR/run-hov-router.sh" "$RUNNER_STAGE_DIR/hov-router-deployment-transaction.mjs"
		rmdir "$RUNNER_STAGE_DIR" 2>/dev/null
	fi

	if [[ "$status" -ne 0 && "$BACKEND_DEPLOYMENT" == "1" ]]; then
		echo "HARD FAILURE: backend deployment failed; the runner owns any handoff already started. Check the transactionId and phase in $HANDOFF_DIR/intent.json and the health git_sha before recovery: rolled_back means the runner restored the previous build, held means the guard stays fenced for operator recovery, and a phase before committed rolls back once the runner's commit wait expires." >&2
		PIN_ROLLBACK_ARMED=0
	fi
	if [[ "$status" -ne 0 && "$WORKER_PREPARED" == "1" && -n "$PIN_BACKUP" ]]; then
		if ! sudo node --input-type=module - "$WORKER_TRANSACTION_MODULE" "$HANDOFF_DIR" "$PIN_BACKUP" <<'NODE'
import fs from "node:fs";import {pathToFileURL} from "node:url";const [p,d,backup]=process.argv.slice(2),{fileHash}=await import(pathToFileURL(p)),t=JSON.parse(fs.readFileSync(d+"/intent.json"));if(fileHash(backup)!==t.manifest.previousPinHash)throw Error("rollback backup changed");const current=fileHash(t.previous.pinPath);if(current!==t.manifest.candidatePinHash&&current!==t.manifest.previousPinHash)throw Error("external pin change; rollback held");if(current===t.manifest.candidatePinHash){const staged=t.previous.pinPath+".worker-rollback-"+process.pid;fs.copyFileSync(backup,staged);const fd=fs.openSync(staged,"r");fs.fsyncSync(fd);fs.closeSync(fd);fs.renameSync(staged,t.previous.pinPath);const dir=fs.openSync(new URL(".","file://"+t.previous.pinPath),"r");fs.fsyncSync(dir);fs.closeSync(dir);}
NODE
		then echo "HARD FAILURE: exact worker pin rollback unavailable; holding" >&2; exit 70; fi
		local worker_rollback_command
		worker_rollback_command="$(mktemp)"
		node - "$HANDOFF_DIR/intent.json" "$HANDOFF_DIR/runtime.json" "$worker_rollback_command" <<'NODE'
const fs=require("node:fs"),t=JSON.parse(fs.readFileSync(process.argv[2])),r=JSON.parse(fs.readFileSync(process.argv[3]));fs.writeFileSync(process.argv[4],JSON.stringify(["prepared","worker_ready"].includes(t.phase)?{command:"worker-cancel",transactionId:t.manifest.transactionId}:{command:"worker-rollback",id:r.managedWorkers.retiring?.id}));
NODE
		if ! sudo node "$WORKER_TRANSACTION_MODULE" client "$HANDOFF_DIR" "$worker_rollback_command"; then rm -f "$worker_rollback_command"; echo "HARD FAILURE: original worker rollback unavailable; holding" >&2; exit 70; fi
		rm -f "$worker_rollback_command"
		sudo systemctl daemon-reload || exit 70
		PIN_ROLLBACK_ARMED=0
	fi
	if [[ "$status" -ne 0 && ( "$PIN_ROLLBACK_ARMED" == "1" || -n "${BOOTSTRAP_ROLLBACK_DIGEST:-}" ) ]]; then
		echo "ERROR: deployment failed; restoring systemd pin from $PIN_BACKUP" >&2
		local rollback_stage="${PIN}.rollback-$$"
		local restored_runner_path="" restored_main_pid=""
		if [[ -n "${BOOTSTRAP_ROLLBACK_DIGEST:-}" ]]; then
			if ! restore_bootstrap_pair; then
				echo "HARD FAILURE: bootstrap pair restoration failed" >&2
				exit "$ROLLBACK_HARD_FAILURE"
			fi
		elif ! sudo cp --preserve=all "$PIN_BACKUP" "$rollback_stage" || ! sudo mv -f "$rollback_stage" "$PIN"; then
			echo "HARD FAILURE: systemd pin restoration failed" >&2
			exit "$ROLLBACK_HARD_FAILURE"
		fi
		if ! sudo systemctl daemon-reload; then
			echo "HARD FAILURE: systemd pin restoration failed" >&2
			sudo rm -f "$rollback_stage" 2>/dev/null
			exit "$ROLLBACK_HARD_FAILURE"
		fi
		if [[ "$SERVICE_RESTART_ATTEMPTED" == "0" ]]; then
			echo "==> Restored prior pin before any service restart; live process was left untouched." >&2
		elif ! restart_with_deploy_stop_grace restart_restored_service "$PIN" \
			|| ! poll_stack_health \
			|| ! restored_runner_path="$(
				node -e '
					try {
						const value = JSON.parse(process.argv[1])?.runtime?.artifacts?.runner?.path;
						if (typeof value !== "string" || value.length === 0) process.exit(1);
						process.stdout.write(value);
					} catch { process.exit(1); }
				' "$GUARD_HEALTH_JSON"
			)" \
			|| ! restored_main_pid="$(verify_service_process_identity "$GUARD_HEALTH_JSON" "$restored_runner_path")" \
			|| ! validate_rollback_health \
				"$PRIOR_PROXY_HEALTH_JSON" \
				"$PRIOR_GUARD_HEALTH_JSON" \
				"$PROXY_HEALTH_JSON" \
				"$GUARD_HEALTH_JSON"; then
			echo "HARD FAILURE: restored binary/runner/guard/policy identity could not be proven" >&2
			sudo rm -f "$rollback_stage" 2>/dev/null
			exit "$ROLLBACK_HARD_FAILURE"
		else
			echo "==> Rollback identity verified against captured prior runtime." >&2
		fi
	fi

	[[ -n "$PIN_STAGED" ]] && sudo rm -f "$PIN_STAGED" 2>/dev/null
	exit "$status"
}

trap 'rollback_on_failure $?' EXIT

CHECK_ONLY=0
FULL_RESTART=0
NO_PRUNE=0
for arg in "$@"; do
	case "$arg" in
		--check) CHECK_ONLY=1 ;;
		--full-restart) FULL_RESTART=1 ;;
		--no-prune) NO_PRUNE=1 ;;
		-h|--help) awk 'NR > 1 { if (!/^#/) exit; print }' "$0"; exit 0 ;;
		*) echo "Unknown arg: $arg" >&2; exit 2 ;;
	esac
done

DEPLOY_STOP_GRACE_SECS="${HOV_ROUTER_DEPLOY_STOP_GRACE_SECS:-300}"
if [[ ! "$DEPLOY_STOP_GRACE_SECS" =~ ^[0-9]{1,4}$ ]] || ((10#$DEPLOY_STOP_GRACE_SECS > 3600)); then
	echo "ERROR: HOV_ROUTER_DEPLOY_STOP_GRACE_SECS must be whole seconds from 0 to 3600, not '$DEPLOY_STOP_GRACE_SECS'" >&2
	exit 2
fi
DEPLOY_STOP_GRACE_MS=$((10#$DEPLOY_STOP_GRACE_SECS * 1000))

# ---------------------------------------------------------------------------
# 0) Bootstrap — run origin/main's own copy of this script from a detached
#    snapshot of that tip. The checkout this was started from supplies only
#    the Git repository: its branch, HEAD and working tree are never built,
#    and its copy of this script (possibly older or edited) never deploys.
# ---------------------------------------------------------------------------
if [[ -z "${HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA:-}" ]]; then
	echo "==> Fetching refs/heads/main from origin…"
	git fetch origin refs/heads/main:refs/remotes/origin/main --quiet
	BOOTSTRAP_SHA="$(git rev-parse refs/remotes/origin/main)"
	CALLER_REF="$(git symbolic-ref -q --short HEAD 2>/dev/null || echo "detached HEAD") at $(git rev-parse --short HEAD)"
	echo "==> Target: refs/remotes/origin/main at ${BOOTSTRAP_SHA:0:12}. This checkout ($CALLER_REF) and its uncommitted files are not what ships."
	BOOTSTRAP_PARENT="$(mktemp -d "${TMPDIR:-/tmp}/hov-router-deploy-bootstrap.XXXXXX")"
	BOOTSTRAP_ROOT="$(cd "$BOOTSTRAP_PARENT" && pwd -P)/source"
	create_verified_source_snapshot "$REPO_ROOT" "$BOOTSTRAP_ROOT" "$BOOTSTRAP_SHA"
	# The deploy owns interrupts. Ctrl-C reaches it directly through the
	# process group, and a TERM or HUP sent to this shell alone is forwarded,
	# so `kill <pid>` still runs the deploy's rollback. Either way this shell
	# waits for that cleanup, exits with the deploy's status, and its EXIT trap
	# then removes the snapshot. The deploy runs asynchronously so these traps
	# can fire while it runs: env restores the SIGINT that bash ignores in an
	# asynchronous child, and <&0 keeps the caller's stdin. The snapshot runs
	# detached in a temporary directory, so the checkout and branch this was
	# started from travel with it for the deploy lock's holder record.
	export HOV_ROUTER_DEPLOY_CALLER_REF="$CALLER_REF" HOV_ROUTER_DEPLOY_CALLER_DIR="$REPO_ROOT"
	BOOTSTRAP_PID=""
	BOOTSTRAP_SIGNALLED=0
	forward_to_deploy() {
		BOOTSTRAP_SIGNALLED=1
		if [[ -n "$1" && -n "$BOOTSTRAP_PID" ]]; then
			kill -s "$1" "$BOOTSTRAP_PID" 2>/dev/null || true
		fi
	}
	trap 'forward_to_deploy TERM' TERM
	trap 'forward_to_deploy HUP' HUP
	trap 'forward_to_deploy ""' INT
	HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA="$BOOTSTRAP_SHA" HOV_ROUTER_DEPLOY_BOOTSTRAP_ROOT="$BOOTSTRAP_ROOT" \
		env --default-signal=INT,QUIT bash "$BOOTSTRAP_ROOT/scripts/deploy-hov-router.sh" "$@" <&0 &
	BOOTSTRAP_PID=$!
	# wait returns early (status > 128) whenever a trap runs, so wait again
	# until the deploy has exited.
	BOOTSTRAP_STATUS=0
	wait "$BOOTSTRAP_PID" || BOOTSTRAP_STATUS=$?
	while kill -0 "$BOOTSTRAP_PID" 2>/dev/null; do
		BOOTSTRAP_SIGNALLED=0
		BOOTSTRAP_STATUS=0
		wait "$BOOTSTRAP_PID" || BOOTSTRAP_STATUS=$?
	done
	if ((BOOTSTRAP_SIGNALLED)); then
		# A trap interrupted the last wait after the deploy exited: collect the
		# status the shell recorded (127 means that wait already returned it).
		BOOTSTRAP_RECORDED=0
		wait "$BOOTSTRAP_PID" 2>/dev/null || BOOTSTRAP_RECORDED=$?
		((BOOTSTRAP_RECORDED == 127)) || BOOTSTRAP_STATUS=$BOOTSTRAP_RECORDED
	fi
	exit "$BOOTSTRAP_STATUS"
fi
if [[ "$(pwd -P)" != "${HOV_ROUTER_DEPLOY_BOOTSTRAP_ROOT:-}" ]]; then
	echo "refusing to deploy: HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA is set, but this script is not running from the bootstrap snapshot named by HOV_ROUTER_DEPLOY_BOOTSTRAP_ROOT" >&2
	exit 1
fi

# ---------------------------------------------------------------------------
# 1) Main source gate — the actual guardrail. Everything else is convenience.
# ---------------------------------------------------------------------------
echo "==> Fetching refs/heads/main from origin…"
# The repository also has a local tag named `main`. Use fully qualified refs
# for fetch, branch identity, and comparison so the tag can never satisfy (or
# make ambiguous) the production source gate. Fetching again here makes a
# push to main after step 0 a refusal rather than a silent older deploy.
git fetch origin refs/heads/main:refs/remotes/origin/main --quiet

HEAD_SHA="$(git rev-parse HEAD)"
SHORT="$(git rev-parse --short "$HEAD_SHA")"
ORIGIN_MAIN_SHA="$(git rev-parse refs/remotes/origin/main)"
CURRENT_BRANCH_REF="$(git symbolic-ref -q HEAD 2>/dev/null || true)"

MAIN_SOURCE_OK=0
if validate_main_deploy_source \
	"$CURRENT_BRANCH_REF" \
	"$HEAD_SHA" \
	"$ORIGIN_MAIN_SHA" \
	"$HOV_ROUTER_DEPLOY_BOOTSTRAP_SHA"; then
	MAIN_SOURCE_OK=1
fi

# Retain the historical ancestry proof as a separate defense-in-depth check.
# Exact tip equality above is stricter, but this also makes the intended Git
# relationship explicit if the gate evolves later.
ANCESTRY_OK=0
if git merge-base --is-ancestor "$HEAD_SHA" refs/remotes/origin/main; then
	ANCESTRY_OK=1
	echo "OK: $SHORT is an ancestor of refs/remotes/origin/main."
else
	echo "refusing to deploy: $SHORT is not an ancestor of refs/remotes/origin/main" >&2
fi

# Clean-tree gate: this script runs from step 0's fresh snapshot, and the build
# below uses a second one, so nothing should ever have touched this tree. A
# dirty tree means this copy of the script is not the one origin/main carries.
TREE_OK=0
if [[ -z "$(git status --porcelain)" ]]; then
	TREE_OK=1
else
	echo "refusing to deploy: the deploy snapshot $REPO_ROOT has uncommitted changes" >&2
fi

# Version consistency gate: refuse to ship a binary whose package version is
# lower than the highest v* tag already contained in HEAD. Upstream merges can
# silently keep a fork's older package.json while absorbing a newer tagged
# release, and the binary name/health endpoint would then lie about the
# release lineage even though the code is present.
VERSION="$(
	git show "${HEAD_SHA}:apps/cli/package.json" \
		| node -e 'let input=""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => process.stdout.write(JSON.parse(input).version));'
)"
ROOT_VERSION="$(
	git show "${HEAD_SHA}:package.json" \
		| node -e 'let input=""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => process.stdout.write(JSON.parse(input).version));'
)"
VERSION_OK=0
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo "refusing to deploy: apps/cli/package.json version '$VERSION' is not a plain semver x.y.z" >&2
elif [[ "$ROOT_VERSION" != "$VERSION" ]]; then
	echo "refusing to deploy: root package.json version '$ROOT_VERSION' does not match apps/cli version '$VERSION'" >&2
else
	LATEST_CONTAINED_VERSION="$(
		git tag --list 'v[0-9]*' --merged "$HEAD_SHA" 2>/dev/null \
			| sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' \
			| sort -V \
			| tail -n 1
	)"
	if [[ -z "$LATEST_CONTAINED_VERSION" ]]; then
		VERSION_OK=1
		echo "OK: package version $VERSION (no merged v* tags to compare)."
	elif [[ "$VERSION" == "$LATEST_CONTAINED_VERSION" ]]; then
		VERSION_OK=1
		echo "OK: package version $VERSION matches highest contained tag v$LATEST_CONTAINED_VERSION."
	else
		HIGHER="$(printf '%s\n' "$VERSION" "$LATEST_CONTAINED_VERSION" | sort -V | tail -n 1)"
		if [[ "$HIGHER" == "$VERSION" ]]; then
			VERSION_OK=1
			echo "OK: package version $VERSION is ahead of highest contained tag v$LATEST_CONTAINED_VERSION."
		else
			echo "refusing to deploy: package version $VERSION is behind highest v* tag already in HEAD (v$LATEST_CONTAINED_VERSION). Sync package.json and apps/cli/package.json before shipping." >&2
		fi
	fi
fi

if [[ "$CHECK_ONLY" == "1" ]]; then
	if [[ "$MAIN_SOURCE_OK" == "1" && "$ANCESTRY_OK" == "1" && "$TREE_OK" == "1" && "$VERSION_OK" == "1" ]]; then
		report_deploy_plan
		follow_agy_adapter plan "$HEAD_SHA" "$REPO_ROOT"
		exit 0
	fi
	exit 1
fi

if [[ "$MAIN_SOURCE_OK" != "1" || "$ANCESTRY_OK" != "1" || "$TREE_OK" != "1" || "$VERSION_OK" != "1" ]]; then
	exit 1
fi

# The check path exits above without opening a lock or invoking sudo. A full
# deploy takes one non-blocking host lock before build or deployment mutation.
# The winner records who it is beside the lock, and a refusal prints that
# record, so a second deploy learns who holds the lock without asking around.
# A deploy started from an older checkout's script passes no caller.
DEPLOY_LOCK="${XDG_RUNTIME_DIR:-/tmp}/hov-router-deploy-${UID}.lock"
DEPLOY_LOCK_HOLDER="${DEPLOY_LOCK}.holder"
exec 9>"$DEPLOY_LOCK"
if ! flock -n 9; then
	echo "refusing to deploy: another hov-router deployment holds $DEPLOY_LOCK" >&2
	describe_deploy_lock_holder "$DEPLOY_LOCK_HOLDER" >&2 || true
	exit 75
fi
write_deploy_lock_holder "$DEPLOY_LOCK_HOLDER" "$HEAD_SHA" \
	"${HOV_ROUTER_DEPLOY_CALLER_REF:-unknown}" "${HOV_ROUTER_DEPLOY_CALLER_DIR:-unknown}" \
	|| echo "WARNING: could not record this deploy as the lock holder in $DEPLOY_LOCK_HOLDER" >&2

LEGACY_UNIT_STATE="$(systemctl is-active "${LEGACY_UNIT_FILE##*/}" 2>/dev/null || true)"
if LEGACY_UNIT_REASON="$(legacy_unit_host_reason "$LEGACY_UNIT_FILE" "$PIN" "$LEGACY_UNIT_STATE")"; then
	echo "refusing to deploy: $LEGACY_UNIT_REASON. Release 8.0.0 renamed the unit to hov-router.service; move this host once with scripts/hov-router-cutover.sh --check, then --apply." >&2
	exit 1
fi

# Validate ownership before an expensive build or any host artifact/systemd
# mutation. render_systemd_pin repeats this validation against the exact backup
# snapshot after the immutable source build, and installation compares that
# snapshot with the live pin so a later edit is rejected rather than discarded.
validate_deploy_owned_systemd_pin "$PIN"

# Refuse here, before minutes of building. Step 4 decides again.
decide_restart "$REPO_ROOT" sudo || { echo "ERROR: could not compute the schema digest" >&2; exit 1; }
require_decided_restart

# ---------------------------------------------------------------------------
# 2) Build
# ---------------------------------------------------------------------------
BUILD_SNAPSHOT_PARENT="$(
	mktemp -d "${TMPDIR:-/tmp}/hov-router-deploy-${SHORT}.XXXXXX"
)"
BUILD_SOURCE_ROOT="$BUILD_SNAPSHOT_PARENT/source"
create_verified_source_snapshot "$REPO_ROOT" "$BUILD_SOURCE_ROOT" "$HEAD_SHA"
BUILD_SOURCE_REGISTERED=1

GUARDS_ROOT="${DEST}/guards"
GUARD_DIR="${GUARDS_ROOT}/${HEAD_SHA}"
GUARD_SCRIPT="${GUARD_DIR}/hov-router-guard.mjs"
GUARD_POLICY="${GUARD_DIR}/hov-router-guard-policy.mjs"
GUARD_TIMING="${GUARD_DIR}/hov-router-managed-timing.mjs"
RUNNERS_ROOT="${DEST}/runners"
RUNNER_DIR="${RUNNERS_ROOT}/${HEAD_SHA}"
RUNNER_SCRIPT="${RUNNER_DIR}/run-hov-router.sh"
GUARD_SOURCE_ID="$HEAD_SHA"
SOURCE_GUARD="$BUILD_SOURCE_ROOT/scripts/hov-router-guard.mjs"
SOURCE_GUARD_POLICY="$BUILD_SOURCE_ROOT/scripts/hov-router-guard-policy.mjs"
SOURCE_GUARD_TIMING="$BUILD_SOURCE_ROOT/scripts/hov-router-managed-timing.mjs"
SOURCE_RUNNER="$BUILD_SOURCE_ROOT/scripts/run-hov-router.sh"
SOURCE_TRANSACTION="$BUILD_SOURCE_ROOT/scripts/hov-router-deployment-transaction.mjs"
GUARD_MODULES=(
	hov-router-guard.mjs hov-router-guard-policy.mjs hov-router-managed-timing.mjs
	hov-router-guard-admission.mjs hov-router-guard-config.mjs hov-router-guard-identity.mjs
	hov-router-guard-lifecycle.mjs hov-router-guard-runtime.mjs hov-router-guard-owner.mjs
	hov-router-guard-worker.mjs hov-router-deployment-transaction.mjs
)

echo "==> Building hov-router v${VERSION} (${SHORT}) from verified source snapshot…"
# The same toolchain gate CI applies after setup-bun.
validate_bun_runtime_version "build toolchain" bun "$BUILD_SOURCE_ROOT/.bun-version"
EXPECTED_BACKEND_BUILD_SHA="$(git -C "$BUILD_SOURCE_ROOT/apps/cli" rev-parse --short HEAD)"
(
	cd "$BUILD_SOURCE_ROOT"
	bun install --frozen-lockfile
	bun run build
)

BUILT_BIN="$BUILD_SOURCE_ROOT/apps/cli/dist/hov-router"
if [[ ! -f "$BUILT_BIN" ]]; then
	echo "ERROR: build did not produce $BUILT_BIN" >&2
	exit 1
fi
# `bun run build` compiles with the `bun` that node_modules/.bin resolves, not
# the one checked above, and the binary embeds that runtime. Refuse to ship a
# runtime other than the one CI tests.
validate_bun_runtime_version "built binary" "$BUILT_BIN" "$BUILD_SOURCE_ROOT/.bun-version"

# ---------------------------------------------------------------------------
# 3) Install the binary
# ---------------------------------------------------------------------------
BUILT_BIN_SHA256="$(sha256_file "$BUILT_BIN")"
BIN_NAME="$(immutable_binary_name "$VERSION" "$SHORT" "$BUILT_BIN_SHA256")"
mkdir -p "$DEST"
DEST_BIN="${DEST}/${BIN_NAME}"
if [[ -e "$DEST_BIN" ]]; then
 if ! cmp -s "$BUILT_BIN" "$DEST_BIN"; then echo "ERROR: immutable binary path already has different bytes" >&2; exit 1; fi
else
 cp "$BUILT_BIN" "$DEST_BIN"
fi
chmod 0555 "$DEST_BIN"
DEST_BIN_SHA256="$(sha256_file "$DEST_BIN")"
if [[ "$BUILT_BIN_SHA256" != "$DEST_BIN_SHA256" ]]; then
	echo "ERROR: installed binary digest differs from build output" >&2
	exit 1
fi
echo "==> Installed $DEST_BIN"

# Install the guard and its policy together under a commit-addressed
# directory. An existing directory at this SHA is immutable: reuse it only if
# both files exactly match the checkout, otherwise refuse the deployment.
if [[ ! -f "$SOURCE_GUARD" || ! -f "$SOURCE_GUARD_POLICY" || ! -f "$SOURCE_RUNNER" ]]; then
	echo "ERROR: source-controlled runner/guard artifacts are missing" >&2
	exit 1
fi

mkdir -p "$GUARDS_ROOT"
GUARD_SET_EXISTED=0
if [[ -d "$GUARD_DIR" ]]; then
	GUARD_SET_EXISTED=1
	if ! cmp -s "$SOURCE_GUARD" "$GUARD_SCRIPT" \
		|| ! cmp -s "$SOURCE_GUARD_POLICY" "$GUARD_POLICY" \
		|| ! cmp -s "$SOURCE_GUARD_TIMING" "$GUARD_TIMING"; then
		echo "ERROR: immutable guard directory $GUARD_DIR does not match deployed source" >&2
		exit 1
	fi
	echo "==> Reusing verified guard pair $GUARD_DIR"
else
	GUARD_STAGE_DIR="${GUARD_DIR}.tmp-$$"
	mkdir "$GUARD_STAGE_DIR"
	cp "$SOURCE_GUARD" "$GUARD_STAGE_DIR/hov-router-guard.mjs"
	cp "$SOURCE_GUARD_POLICY" "$GUARD_STAGE_DIR/hov-router-guard-policy.mjs"
	cp "$SOURCE_GUARD_TIMING" "$GUARD_STAGE_DIR/hov-router-managed-timing.mjs"
	for guard_module in "${GUARD_MODULES[@]}"; do
		cp "$BUILD_SOURCE_ROOT/scripts/$guard_module" "$GUARD_STAGE_DIR/$guard_module"
		chmod 0444 "$GUARD_STAGE_DIR/$guard_module"
	done
	chmod 0555 "$GUARD_STAGE_DIR/hov-router-guard.mjs"
	chmod 0444 "$GUARD_STAGE_DIR/hov-router-guard-policy.mjs" "$GUARD_STAGE_DIR/hov-router-managed-timing.mjs"
	mv "$GUARD_STAGE_DIR" "$GUARD_DIR"
	GUARD_STAGE_DIR=""
	echo "==> Installed immutable guard pair $GUARD_DIR"
fi
for guard_module in "${GUARD_MODULES[@]}"; do
	if [[ -f "$GUARD_DIR/$guard_module" ]]; then
		cmp -s "$BUILD_SOURCE_ROOT/scripts/$guard_module" "$GUARD_DIR/$guard_module" || { echo "ERROR: immutable guard dependency differs: $guard_module" >&2; exit 1; }
	else
		if ((GUARD_SET_EXISTED)); then echo "ERROR: immutable guard dependency missing: $guard_module" >&2; exit 1; fi
		cp "$BUILD_SOURCE_ROOT/scripts/$guard_module" "$GUARD_DIR/$guard_module"
		chmod 0444 "$GUARD_DIR/$guard_module"
	fi
done

mkdir -p "$RUNNERS_ROOT"
if [[ -d "$RUNNER_DIR" ]]; then
	if ! cmp -s "$SOURCE_RUNNER" "$RUNNER_SCRIPT" || ! cmp -s "$SOURCE_TRANSACTION" "$RUNNER_DIR/hov-router-deployment-transaction.mjs"; then
		echo "ERROR: immutable runner directory $RUNNER_DIR does not match deployed source" >&2
		exit 1
	fi
	echo "==> Reusing verified runner $RUNNER_DIR"
else
	RUNNER_STAGE_DIR="${RUNNER_DIR}.tmp-$$"
	mkdir "$RUNNER_STAGE_DIR"
	cp "$SOURCE_RUNNER" "$RUNNER_STAGE_DIR/run-hov-router.sh"
	cp "$SOURCE_TRANSACTION" "$RUNNER_STAGE_DIR/hov-router-deployment-transaction.mjs"
	chmod 0555 "$RUNNER_STAGE_DIR/run-hov-router.sh"
	chmod 0444 "$RUNNER_STAGE_DIR/hov-router-deployment-transaction.mjs"
	mv "$RUNNER_STAGE_DIR" "$RUNNER_DIR"
	RUNNER_STAGE_DIR=""
	echo "==> Installed immutable runner $RUNNER_DIR"
fi

RUNNER_SHA256="$(sha256_file "$RUNNER_SCRIPT")"
GUARD_SHA256="$(sha256_file "$GUARD_SCRIPT")"
POLICY_SHA256="$(sha256_file "$GUARD_POLICY")"
for digest_pair in \
	"$(sha256_file "$SOURCE_RUNNER"):$RUNNER_SHA256:runner" \
	"$(sha256_file "$SOURCE_GUARD"):$GUARD_SHA256:guard" \
	"$(sha256_file "$SOURCE_GUARD_POLICY"):$POLICY_SHA256:policy" \
	"$(sha256_file "$SOURCE_GUARD_TIMING"):$(sha256_file "$GUARD_TIMING"):timing" \
	"$(sha256_file "$SOURCE_TRANSACTION"):$(sha256_file "$RUNNER_DIR/hov-router-deployment-transaction.mjs"):transaction"; do
	IFS=: read -r source_digest installed_digest artifact_name <<<"$digest_pair"
	if [[ "$source_digest" != "$installed_digest" ]]; then
		echo "ERROR: installed $artifact_name digest differs from source" >&2
		exit 1
	fi
done

# ---------------------------------------------------------------------------
# 4) Replace the deploy-owned systemd pin atomically
# ---------------------------------------------------------------------------
echo "==> Updating systemd pin ($PIN)…"
# Capture the pre-deploy runtime before arming rollback. A legacy first
# deployment may not expose complete runtime identity; any later rollback will
# hard-fail rather than claim an unproven restore.
PRIOR_PROXY_HEALTH_JSON="$(curl -sf --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
PRIOR_GUARD_HEALTH_JSON="$(curl -sf --max-time 5 "$GUARD_HEALTH_URL" 2>/dev/null || true)"

PIN_BACKUP="${PIN}.bak-$(date -u +%Y%m%dT%H%M%SZ)-${SHORT}"
sudo cp --preserve=all "$PIN" "$PIN_BACKUP"

# Render from the exact backup snapshot, not the mutable live path. This binds
# the proposed pin to the file revision that rollback will restore and that the
# compare-and-swap installation below requires to remain current.
decide_restart "$BUILD_SOURCE_ROOT" sudo || { echo "ERROR: could not compute the schema digest" >&2; exit 1; }
if [[ -n "$SCHEMA_NOTE" ]]; then echo "==> Schema: $SCHEMA_NOTE"; fi
require_decided_restart
if ((RESTART_STATUS == 4)); then echo "==> No runtime change: $RESTART_REASON"; exit 0; fi
if ((RESTART_STATUS == 3)); then WORKER_DEPLOYMENT=1; fi
if ((WORKER_DEPLOYMENT)); then
	WORKER_PATH="$GUARD_DIR/hov-router-guard-worker.mjs"
	WORKER_TRANSACTION_MODULE="$GUARD_DIR/hov-router-deployment-transaction.mjs"
	WORKER_SOURCE_SHA="$HEAD_SHA"
	readarray -t retained_paths < <(sudo node - "$HANDOFF_DIR/runtime.json" <<'NODE'
const fs=require("node:fs"),r=JSON.parse(fs.readFileSync(process.argv[2])),p=fs.readFileSync(r.pinPath,"utf8");const get=k=>{const m=p.match(new RegExp("^Environment="+k+"=(.+)$","m"));if(!m)throw Error("missing pin field "+k);return m[1];};for(const x of [r.binary,r.backendSourceSha,get("GUARD_SCRIPT"),get("GUARD_SOURCE_ID"),p.match(/^ExecStart=(.+run-hov-router\.sh)$/m)[1]])console.log(x);
NODE
)
	DEST_BIN="${retained_paths[0]}"; BACKEND_SOURCE_SHA="${retained_paths[1]}"
	GUARD_SCRIPT="${retained_paths[2]}"; GUARD_SOURCE_ID="${retained_paths[3]}"; RUNNER_SCRIPT="${retained_paths[4]}"
	GUARD_POLICY="$(dirname "$GUARD_SCRIPT")/hov-router-guard-policy.mjs"
	GUARD_SHA256="$(sha256_file "$GUARD_SCRIPT")"; POLICY_SHA256="$(sha256_file "$GUARD_POLICY")"; RUNNER_SHA256="$(sha256_file "$RUNNER_SCRIPT")"
	DEST_BIN_SHA256="$(sha256_file "$DEST_BIN")"
	echo "==> Compatible worker transaction: retaining exact backend $BACKEND_SOURCE_SHA"
elif ((RESTART_STATUS == 1)); then
	echo "==> Full restart required: $RESTART_REASON"
else
	BACKEND_DEPLOYMENT=1
	readarray -t retained_paths < <(node - "$PRIOR_GUARD_HEALTH_JSON" <<'NODE'
const h=JSON.parse(process.argv[2]);for(const v of [h.runtime.artifacts.runner.path,h.runtime.artifacts.guard.path,h.runtime.artifacts.policy.path,h.sourceId])console.log(v);
NODE
)
	RUNNER_SCRIPT="${retained_paths[0]}"; GUARD_SCRIPT="${retained_paths[1]}"; GUARD_POLICY="${retained_paths[2]}"; GUARD_SOURCE_ID="${retained_paths[3]}"
	WORKER_PATH="$(sudo node -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1]));process.stdout.write(r.managedWorkers.selected.bundle.path)' "$HANDOFF_DIR/runtime.json")"
	WORKER_SOURCE_SHA="$(sudo node -e 'const r=JSON.parse(require("node:fs").readFileSync(process.argv[1]));process.stdout.write(r.managedWorkers.selected.sourceId)' "$HANDOFF_DIR/runtime.json")"
	echo "==> Backend-only transaction: retaining existing ingress and runner artifacts."
fi
BACKEND_SOURCE_SHA="${BACKEND_SOURCE_SHA:-$HEAD_SHA}"
if ((WORKER_DEPLOYMENT)); then
	EXPECTED_BACKEND_BUILD_SHA="$(retained_backend_build_identity "$SOURCE_TRANSACTION" "$HANDOFF_DIR/runtime.json" "$PRIOR_PROXY_HEALTH_JSON" "$PRIOR_GUARD_HEALTH_JSON")"
fi
PIN_RENDERED="$(mktemp)"
render_systemd_pin \
	"$PIN_BACKUP" \
	"$PIN_RENDERED" \
	"$DEST_BIN" \
	"$RUNNER_SCRIPT" \
	"$GUARD_SCRIPT" \
	"$GUARD_SOURCE_ID" \
	"$GUARD_POLICY_ID" \
	"$GUARD_POLICY" \
	"$BACKEND_SOURCE_SHA" \
	"$SCHEMA_DIGEST"
if ((WORKER_DEPLOYMENT || BACKEND_DEPLOYMENT)); then
	set_pin_worker "$PIN_RENDERED" "$WORKER_PATH" "$WORKER_SOURCE_SHA"
fi

if ! CONFIGURED_DEPLOYMENT_TIMING="$(
	validate_deployment_timing "$PIN_RENDERED"
)"; then
	echo "ERROR: rendered systemd pin has an unsafe guard deadline or stop policy" >&2
	exit 1
fi
CONFIGURED_GUARD_TOTAL_DEADLINE_MS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_total_deadline_ms)"
CONFIGURED_GUARD_RETRY_ATTEMPT_HEADROOM_MS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_retry_attempt_headroom_ms)"
CONFIGURED_GUARD_MAX_RECOVERY_SLEEP_MS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_max_recovery_sleep_ms)"
CONFIGURED_GUARD_SHUTDOWN_GRACE_MS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_shutdown_grace_ms)"
CONFIGURED_GUARD_MAX_RECOVERY_WAITS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_max_recovery_waits)"
CONFIGURED_GUARD_MAX_REQUEST_BODY_BYTES="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_max_request_body_bytes)"
CONFIGURED_GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" guard_max_buffered_request_body_bytes)"
CONFIGURED_BODY_ADMISSION_BUDGET_BYTES="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" body_admission_budget_bytes)"
CONFIGURED_BODY_ADMISSION_QUEUE_LIMIT="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" body_admission_queue_limit)"
CONFIGURED_STOP_TIMEOUT_MS="$(deployment_timing_value "$CONFIGURED_DEPLOYMENT_TIMING" stop_timeout_ms)"

if ((BACKEND_DEPLOYMENT)); then
	request_backend_handoff "$HANDOFF_DIR" "$(dirname "$RUNNER_SCRIPT")/hov-router-deployment-transaction.mjs" "$DEST_BIN" "$HEAD_SHA" "$PIN_RENDERED" "$SCHEMA_DIGEST"
	await_backend_handoff_phase "$HANDOFF_DIR" candidate_verified 800 || { echo "ERROR: candidate verification failed or timed out" >&2; exit 70; }
fi
if ((WORKER_DEPLOYMENT)); then
	WORKER_COMMAND="$(mktemp)"
	node --input-type=module - "$SOURCE_TRANSACTION" "$HANDOFF_DIR/runtime.json" "$WORKER_PATH" "$HEAD_SHA" "$PIN_RENDERED" "$WORKER_COMMAND" <<'NODE'
import fs from "node:fs";import {pathToFileURL} from "node:url";import {randomUUID,randomBytes} from "node:crypto";const [modulePath,runtimePath,path,source,pin,out]=process.argv.slice(2),{workerArtifact,fileHash}=await import(pathToFileURL(modulePath)),r=JSON.parse(fs.readFileSync(runtimePath)),owner=r.managedWorkers.owner;fs.writeFileSync(out,JSON.stringify({command:"worker-prepare",manifest:{kind:"worker",transactionId:randomUUID(),candidateNonce:randomBytes(16).toString("hex"),previousPinHash:r.pinHash,candidatePinHash:fileHash(pin),worker:workerArtifact(path,source),owner:owner.process,binding:owner.binding,protocol:owner.protocol,configHash:owner.configHash}}));
NODE
	WORKER_PREPARED=1
	sudo node "$SOURCE_TRANSACTION" client "$HANDOFF_DIR" "$WORKER_COMMAND"
	rm -f "$WORKER_COMMAND"
elif ((!BACKEND_DEPLOYMENT)); then
 # Cleanup removes the build worktree before rollback; use the installed copy.
 BOOTSTRAP_ROLLBACK_MODULE="${GUARD_DIR:-$(dirname "$SOURCE_TRANSACTION")}/hov-router-deployment-transaction.mjs"
 BOOTSTRAP_ROLLBACK_SNAPSHOT="${PIN_BACKUP}.bootstrap.json"
 BOOTSTRAP_ROLLBACK_DIGEST="$(sudo node --input-type=module - "$SOURCE_TRANSACTION" "$HANDOFF_DIR" "$DEST_BIN" "$HEAD_SHA" "$SCHEMA_DIGEST" "$(sha256_file "$PIN_RENDERED")" "$PIN" "$PIN_BACKUP" "$BOOTSTRAP_ROLLBACK_SNAPSHOT" <<'NODE'
import {pathToFileURL} from "node:url";
const [modulePath,dir,binary,sourceSha,schemaDigest,pinHash,pin,backup,snapshot]=process.argv.slice(2);
const {prepareBootstrapRollback,fileHash}=await import(pathToFileURL(modulePath));
console.log(prepareBootstrapRollback(dir,{binary,binaryHash:fileHash(binary),sourceSha,schemaDigest,pinHash},pin,backup,snapshot));
NODE
)"
 sudo node --input-type=module - "$SOURCE_TRANSACTION" "$HANDOFF_DIR" "$DEST_BIN" "$HEAD_SHA" "$SCHEMA_DIGEST" "$(sha256_file "$PIN_RENDERED")" "$BOOTSTRAP_ROLLBACK_SNAPSHOT" "$BOOTSTRAP_ROLLBACK_DIGEST" <<'NODE'
const {pathToFileURL}=await import("node:url");const [modulePath,dir,binary,sourceSha,schemaDigest,pinHash,path,digest]=process.argv.slice(2);const {prepareBootstrap,fileHash}=await import(pathToFileURL(modulePath));prepareBootstrap(dir,{binary,binaryHash:fileHash(binary),sourceSha,schemaDigest,pinHash},{path,digest});
NODE
fi
PIN_STAGED="${PIN}.new-${SHORT}-$$"
replace_systemd_pin_if_snapshot_current \
	"$PIN" \
	"$PIN_BACKUP" \
	"$PIN_RENDERED" \
	"$PIN_STAGED"
PIN_STAGED=""
rm -f "$PIN_RENDERED"
PIN_RENDERED=""

for expected_line in \
	"Environment=HOV_ROUTER_BIN=${DEST_BIN}" \
	"Environment=HOV_ROUTER_DISTRIBUTION=v1:startupbros-managed-source" \
	"Environment=HOV_ROUTER_PRODUCER=startupbros" \
	"Environment=HOV_ROUTER_ARTIFACT_MODE=managed-source" \
	"Environment=HOV_ROUTER_GIT_SHA=${BACKEND_SOURCE_SHA}" \
	"Environment=HOV_ROUTER_GIT_REF=refs/heads/main" \
	"Environment=HOV_ROUTER_SOURCE_SHA=${BACKEND_SOURCE_SHA}" \
	"Environment=HOV_ROUTER_SOURCE_REF=refs/heads/main" \
	"Environment=GUARD_SCRIPT=${GUARD_SCRIPT}" \
	"Environment=GUARD_SOURCE_ID=${GUARD_SOURCE_ID}" \
	"Environment=GUARD_POLICY_ID=${GUARD_POLICY_ID}" \
	"Environment=GUARD_SHA256=${GUARD_SHA256}" \
	"Environment=GUARD_POLICY_SHA256=${POLICY_SHA256}" \
	"Environment=RUNNER_SHA256=${RUNNER_SHA256}" \
	"Environment=GUARD_MAX_REQUEST_BODY_BYTES=33554432" \
	"Environment=GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456" \
	"Environment=HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=1073741824" \
	"Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500" \
	"Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296" \
	"Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000" \
	"Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000" \
	"Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5" \
	"Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000" \
	"Environment=RUNNER_RSS_MAX_RECYCLES=8" \
	"Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000" \
	"ExecStart=" \
	"ExecStart=${RUNNER_SCRIPT}"; do
	if [[ "$(grep -Fxc "$expected_line" "$PIN")" -lt 1 ]]; then
		echo "ERROR: failed to atomically upsert '$expected_line' in $PIN" >&2
		exit 1
	fi
done
echo "==> Pin backed up to $PIN_BACKUP"

# ---------------------------------------------------------------------------
# 5) Reload and validate the effective unit before restarting. A later drop-in
#    can override the rendered 50-pin, so the merged systemd policy is the
#    authority. Validation failure restores the old pin and reloads it without
#    touching the still-running service.
# ---------------------------------------------------------------------------
PRE_RESTART_POLICY_STATUS=0
POLICY_ROLLBACK_ARGS=()
if [[ -n "$BOOTSTRAP_ROLLBACK_DIGEST" ]]; then
	POLICY_ROLLBACK_ARGS=(restore_bootstrap_pair)
fi
EFFECTIVE_DEPLOYMENT_TIMING="$(
	reload_validate_or_restore_systemd_policy \
		"$PIN" \
		"$PIN_BACKUP" \
		hov-router.service "${POLICY_ROLLBACK_ARGS[@]}"
)" \
	|| PRE_RESTART_POLICY_STATUS="$?"
if [[ "$PRE_RESTART_POLICY_STATUS" -ne 0 ]]; then
	if [[ "$PRE_RESTART_POLICY_STATUS" == "1" ]]; then
		PIN_ROLLBACK_ARMED=0
	fi
	exit "$PRE_RESTART_POLICY_STATUS"
fi
CONFIGURED_GUARD_TOTAL_DEADLINE_MS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_total_deadline_ms)"
CONFIGURED_GUARD_RETRY_ATTEMPT_HEADROOM_MS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_retry_attempt_headroom_ms)"
CONFIGURED_GUARD_MAX_RECOVERY_SLEEP_MS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_recovery_sleep_ms)"
CONFIGURED_GUARD_SHUTDOWN_GRACE_MS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_shutdown_grace_ms)"
CONFIGURED_GUARD_MAX_RECOVERY_WAITS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_recovery_waits)"
CONFIGURED_GUARD_MAX_REQUEST_BODY_BYTES="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_request_body_bytes)"
CONFIGURED_GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" guard_max_buffered_request_body_bytes)"
CONFIGURED_BODY_ADMISSION_BUDGET_BYTES="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" body_admission_budget_bytes)"
CONFIGURED_BODY_ADMISSION_QUEUE_LIMIT="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" body_admission_queue_limit)"
CONFIGURED_STOP_TIMEOUT_MS="$(deployment_timing_value "$EFFECTIVE_DEPLOYMENT_TIMING" stop_timeout_ms)"

if ((WORKER_DEPLOYMENT)); then
	sudo node --input-type=module - "$SOURCE_TRANSACTION" "$HANDOFF_DIR" <<'NODE'
import fs from "node:fs";import {pathToFileURL} from "node:url";const [p,d]=process.argv.slice(2),{commitWorkerTransaction}=await import(pathToFileURL(p));const t=JSON.parse(fs.readFileSync(d+"/intent.json"));commitWorkerTransaction(d,t.manifest.transactionId);
NODE
	WORKER_COMMAND="$(mktemp)"
	node - "$HANDOFF_DIR/intent.json" "$WORKER_COMMAND" <<'NODE'
const fs=require("node:fs"),t=JSON.parse(fs.readFileSync(process.argv[2]));fs.writeFileSync(process.argv[3],JSON.stringify({command:"worker-select",id:t.worker.id}));
NODE
	sudo node "$SOURCE_TRANSACTION" client "$HANDOFF_DIR" "$WORKER_COMMAND"
	rm -f "$WORKER_COMMAND"
elif ((BACKEND_DEPLOYMENT)); then
	commit_backend_handoff "$HANDOFF_DIR" "$(dirname "$RUNNER_SCRIPT")/hov-router-deployment-transaction.mjs"
	await_backend_handoff_phase "$HANDOFF_DIR" attached 60 || { echo "ERROR: committed candidate did not attach" >&2; exit 70; }
else
	echo "==> Restarting hov-router.service (bootstrap lifecycle/schema change)…"
	SERVICE_RESTART_ATTEMPTED=1
	restart_with_deploy_stop_grace sudo systemctl restart hov-router.service
fi

# ---------------------------------------------------------------------------
# 6) Wait for proxy and guard health
# ---------------------------------------------------------------------------
echo "==> Waiting for health at $HEALTH_URL and $GUARD_HEALTH_URL…"
if poll_stack_health; then
	echo "==> Proxy and guard health endpoints are responding."
else
	echo "ERROR: proxy and guard did not both respond within ${HEALTH_WAIT_SECS}s" >&2
	exit 1
fi

# ---------------------------------------------------------------------------
# 7) Verify exact binary and guard deployment identities
# ---------------------------------------------------------------------------
if ! MAIN_PID="$(verify_service_process_identity "$GUARD_HEALTH_JSON" "$RUNNER_SCRIPT")"; then
	echo "ERROR: systemd MainPID=$MAIN_PID was not started from $RUNNER_SCRIPT" >&2
	exit 1
fi

EXPECTED_IDENTITY_JSON="$(
	node - \
		"$EXPECTED_BACKEND_BUILD_SHA" \
		"$GUARD_SOURCE_ID" \
		"$GUARD_POLICY_ID" \
		"$MAIN_PID" \
		"$CONFIGURED_GUARD_TOTAL_DEADLINE_MS" \
		"$CONFIGURED_GUARD_RETRY_ATTEMPT_HEADROOM_MS" \
		"$CONFIGURED_GUARD_MAX_RECOVERY_SLEEP_MS" \
		"$CONFIGURED_GUARD_MAX_RECOVERY_WAITS" \
		"$CONFIGURED_GUARD_SHUTDOWN_GRACE_MS" \
		"$CONFIGURED_GUARD_MAX_REQUEST_BODY_BYTES" \
		"$CONFIGURED_GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES" \
		"$CONFIGURED_BODY_ADMISSION_BUDGET_BYTES" \
		"$CONFIGURED_BODY_ADMISSION_QUEUE_LIMIT" \
		"$(readlink -f "$DEST_BIN")" "$DEST_BIN_SHA256" \
		"$(readlink -f "$RUNNER_SCRIPT")" "$RUNNER_SHA256" \
		"$(readlink -f "$GUARD_SCRIPT")" "$GUARD_SHA256" \
		"$(readlink -f "$GUARD_POLICY")" "$POLICY_SHA256" <<'NODE'
const [
	proxyGitSha,
	sourceId,
	policyId,
	runnerPid,
	guardTotalDeadlineMs,
	guardRetryAttemptHeadroomMs,
	guardMaxRecoverySleepMs,
	guardMaxRecoveryWaits,
	guardShutdownGraceMs,
	guardMaxRequestBodyBytes,
	guardMaxBufferedRequestBodyBytes,
	bodyAdmissionBudgetBytes,
	bodyAdmissionQueueLimit,
	binaryPath,
	binarySha256,
	runnerPath,
	runnerSha256,
	guardPath,
	guardSha256,
	policyPath,
	policySha256,
] = process.argv.slice(2);
process.stdout.write(JSON.stringify({
	proxyGitSha,
	sourceId,
	policyId,
	runnerPid: Number(runnerPid),
	artifacts: {
		binary: { path: binaryPath, sha256: binarySha256 },
		runner: { path: runnerPath, sha256: runnerSha256 },
		guard: { path: guardPath, sha256: guardSha256 },
		policy: { path: policyPath, sha256: policySha256 },
	},
	bodyAdmission: {
		budgetBytes: Number(bodyAdmissionBudgetBytes),
		queueLimit: Number(bodyAdmissionQueueLimit),
	},
	limits: {
		totalDeadlineMs: Number(guardTotalDeadlineMs),
		retryAttemptHeadroomMs: Number(guardRetryAttemptHeadroomMs),
		maxRecoverySleepMs: Number(guardMaxRecoverySleepMs),
		maxRecoveryWaits: Number(guardMaxRecoveryWaits),
		shutdownGraceMs: Number(guardShutdownGraceMs),
		maxAttempts: 3,
		jitterMs: 2000,
		maxInspectionBytes: 65536,
		maxRequestBodyBytes: Number(guardMaxRequestBodyBytes),
		maxBufferedRequestBodyBytes: Number(guardMaxBufferedRequestBodyBytes),
	},
}));
NODE
)"
if ! validate_deploy_health \
	"$PROXY_HEALTH_JSON" \
	"$GUARD_HEALTH_JSON" \
	"$EXPECTED_IDENTITY_JSON"; then
	echo "ERROR: deployment health identity verification failed" >&2
	exit 1
fi
EXPECTED_ACCEPTED_CAP="$(systemd_environment_text_value "$(sudo systemctl show hov-router.service --property=Environment --value)" GUARD_ACCEPTED_CAP_MS)"
TIMING_RUNTIME_SCRIPT="${WORKER_PATH:-$GUARD_SCRIPT}"
node - "$PROXY_HEALTH_JSON" "$GUARD_HEALTH_JSON" "$BACKEND_SOURCE_SHA" "$GUARD_SOURCE_ID" "$SCHEMA_DIGEST" "$EXPECTED_ACCEPTED_CAP" "$(readlink -f "$(dirname "$TIMING_RUNTIME_SCRIPT")/hov-router-managed-timing.mjs")" "$(sha256_file "$SOURCE_GUARD_TIMING")" "$(readlink -f "$(dirname "$RUNNER_SCRIPT")/hov-router-deployment-transaction.mjs")" "$(sha256_file "$SOURCE_TRANSACTION")" <<'NODE'
const [proxyJson,guardJson,backendSource,ingressSource,schema,cap,timingPath,timingHash,transactionPath,transactionHash]=process.argv.slice(2);const proxy=JSON.parse(proxyJson),guard=JSON.parse(guardJson);const timing=guard.runtime.artifacts.timing,transaction=guard.runtime.artifacts.transaction;const checks={ingressSource:guard.sourceId===ingressSource,backendSource:guard.backendSourceSha===backendSource,acceptedCap:guard.acceptedCapMs===Number(cap),guardTiming:guard.timingContract==="v1",schema:proxy.managedIngress?.schemaDigest===schema,backendTiming:proxy.managedIngress?.timingContract==="v1",generation:Number.isSafeInteger(proxy.managedIngress?.generation),timingPath:timing?.path===timingPath,timingHash:timing?.sha256===timingHash,transactionPath:transaction?.path===transactionPath,transactionHash:transaction?.sha256===transactionHash};const failed=Object.keys(checks).filter(key=>!checks[key]);if(failed.length){console.error("deployment identity verification failed: "+failed.join(", "));process.exit(1);}
NODE
echo "==> Verified backend and ingress sources, timing/transaction artifacts, schema, process identity and effective guard limits."
if ((WORKER_DEPLOYMENT)); then
	WORKER_COMMAND="$(mktemp)"
	node - "$HANDOFF_DIR/intent.json" "$WORKER_COMMAND" <<'NODE'
const fs=require("node:fs"),t=JSON.parse(fs.readFileSync(process.argv[2]));fs.writeFileSync(process.argv[3],JSON.stringify({command:"worker-verify",id:t.worker.id}));
NODE
	sudo node "$SOURCE_TRANSACTION" client "$HANDOFF_DIR" "$WORKER_COMMAND"
	node - "$HANDOFF_DIR/runtime.json" "$WORKER_COMMAND" <<'NODE'
const fs=require("node:fs"),r=JSON.parse(fs.readFileSync(process.argv[2]));fs.writeFileSync(process.argv[3],JSON.stringify({command:"worker-release",id:r.managedWorkers.retiring.id}));
NODE
	sudo node "$SOURCE_TRANSACTION" client "$HANDOFF_DIR" "$WORKER_COMMAND"
	rm -f "$WORKER_COMMAND"
fi

# ---------------------------------------------------------------------------
# 8) Prune old artifacts. Conservative: never touch the binary we just
#    pinned, and only remove things strictly beyond the keep window.
# ---------------------------------------------------------------------------
if [[ "$NO_PRUNE" == "1" ]]; then
	echo "==> Skipping artifact pruning (--no-prune): preserving all binaries, guards, runners, pin backups and their bootstrap snapshots (including recovery backups)."
else
echo "==> Pruning old binaries, guard pairs, and pin backups…"

PIN_DIR="$(dirname "$PIN")"
# A full-restart deploy saves its bootstrap rollback snapshot beside its pin
# backup as "<backup>.bootstrap.json" (root 0600), staged through
# "<backup>.bootstrap.json.new-*". A snapshot is not a pin backup: it names no
# artifact to protect, does not count toward KEEP_BACKUPS, and goes with its own
# backup (#1111).

# Callers run this in an && list, where set -e is off: a failed removal must
# not fail the verified deploy, whose exit trap would roll it back. That
# rollback restores this deploy's own backup, so it is never removed here,
# even when a newer-looking file fills the mtime window.
remove_pin_backup() {
	[[ "$1" == "$PIN_BACKUP" ]] && return 0
	sudo rm -f "$1" || return 0
	echo "    removed $1"
	if [[ -e "$1.bootstrap.json" ]] && sudo rm -f "$1.bootstrap.json"; then
		echo "    removed $1.bootstrap.json"
	fi
}

mapfile -t OLD_PIN_BAKS < <(
	find "$PIN_DIR" -maxdepth 1 -type f -name '50-pinned-build.conf.bak-*' ! -name '*.bootstrap.json*' -printf '%T@ %p\n' 2>/dev/null \
		| sort -rn \
		| awk '{print $2}' \
		| tail -n "+$((KEEP_BACKUPS + 1))"
)
for f in "${OLD_PIN_BAKS[@]:-}"; do
	[[ -n "$f" ]] && remove_pin_backup "$f"
done

mapfile -t OLD_RECOVERY_BAKS < <(
	find "$PIN_DIR" -maxdepth 1 -type f -name '50-pinned-build.conf.bak-recovery-*' ! -name '*.bootstrap.json*' -printf '%T@ %p\n' 2>/dev/null \
		| sort -rn \
		| awk '{print $2}' \
		| tail -n "+$((KEEP_BACKUPS + 1))"
)
for f in "${OLD_RECOVERY_BAKS[@]:-}"; do
	[[ -n "$f" ]] && remove_pin_backup "$f"
done

# A snapshot whose backup is gone (pruning before #1111 left them, or its own
# removal above failed) has no reader: rollback restores from the backup.
while IFS= read -r snapshot; do
	[[ -n "$snapshot" && ! -e "${snapshot%.bootstrap.json}" ]] \
		&& sudo rm -f "$snapshot" \
		&& echo "    removed $snapshot"
done < <(find "$PIN_DIR" -maxdepth 1 -type f -name '50-pinned-build.conf.bak-*.bootstrap.json' -print 2>/dev/null)

# Only the pins left now protect artifacts. A backup pruned above has no
# reader, so neither does a build only it named. One whose removal failed is
# still here and still protects its build.
mapfile -t PIN_REFERENCE_FILES < <(
	find "$PIN_DIR" -maxdepth 1 -type f \
		\( -name '50-pinned-build.conf' -o -name '50-pinned-build.conf.bak-*' \) \
		! -name '*.bootstrap.json*' \
		-print 2>/dev/null
)
PROTECTED_BINARIES=("$DEST_BIN")
PROTECTED_GUARD_DIRS=("$GUARD_DIR")
PROTECTED_RUNNER_DIRS=("$RUNNER_DIR")
for reference_pin in "${PIN_REFERENCE_FILES[@]:-}"; do
	while IFS= read -r referenced_binary; do
		[[ -n "$referenced_binary" ]] && PROTECTED_BINARIES+=("$referenced_binary")
	done < <(sed -n 's/^Environment=HOV_ROUTER_BIN=//p' "$reference_pin")
	while IFS= read -r referenced_guard; do
		[[ -n "$referenced_guard" ]] && PROTECTED_GUARD_DIRS+=("$(dirname "$referenced_guard")")
	done < <(sed -n 's/^Environment=GUARD_SCRIPT=//p' "$reference_pin")
	while IFS= read -r referenced_worker; do
		[[ -n "$referenced_worker" ]] && PROTECTED_GUARD_DIRS+=("$(dirname "$referenced_worker")")
	done < <(sed -n 's/^Environment=HOV_ROUTER_WORKER_PATH=//p' "$reference_pin")
	while IFS= read -r referenced_runner; do
		[[ -n "$referenced_runner" ]] && PROTECTED_RUNNER_DIRS+=("$(dirname "$referenced_runner")")
	done < <(sed -n 's/^ExecStart=\([^[:space:]].*run-hov-router\.sh\)$/\1/p' "$reference_pin")
done

mapfile -t OLD_BINS < <(
	find "$DEST" -maxdepth 1 -type f -name 'hov-router-v*' -printf '%T@ %p\n' 2>/dev/null \
		| sort -rn \
		| awk '{print $2}' \
		| tail -n "+$((KEEP_BINARIES + 1))"
)
for f in "${OLD_BINS[@]:-}"; do
	[[ -n "$f" && -f "$f" ]] || continue
	for protected_binary in "${PROTECTED_BINARIES[@]}"; do
		[[ "$f" == "$protected_binary" ]] && continue 2
	done
	rm -f "$f"
	echo "    removed $f"
done

mapfile -t OLD_GUARD_DIRS < <(
	artifact_prune_candidates "$GUARDS_ROOT" "$KEEP_GUARDS" "${PROTECTED_GUARD_DIRS[@]}"
)
for guard_dir in "${OLD_GUARD_DIRS[@]:-}"; do
	[[ -n "$guard_dir" ]] || continue
	if [[ "$guard_dir" != "$GUARDS_ROOT/"* ]] || ! {
		artifact_module_set_matches "$guard_dir" "${GUARD_MODULES[@]}"
	}; then
		echo "    skipped non-standard guard directory $guard_dir" >&2
		continue
	fi
	for guard_module in "${GUARD_MODULES[@]}"; do rm -f "$guard_dir/$guard_module"; done
	rmdir "$guard_dir"
	echo "    removed $guard_dir"
done

mapfile -t OLD_RUNNER_DIRS < <(
	artifact_prune_candidates "$RUNNERS_ROOT" "$KEEP_RUNNERS" "${PROTECTED_RUNNER_DIRS[@]}"
)
for runner_dir in "${OLD_RUNNER_DIRS[@]:-}"; do
	[[ -n "$runner_dir" ]] || continue
	if [[ "$runner_dir" != "$RUNNERS_ROOT/"* ]] || ! {
		artifact_module_set_matches "$runner_dir" run-hov-router.sh hov-router-deployment-transaction.mjs
	}; then
		echo "    skipped non-standard runner directory $runner_dir" >&2
		continue
	fi
	rm -f "$runner_dir/run-hov-router.sh" "$runner_dir/hov-router-deployment-transaction.mjs"
	rmdir "$runner_dir"
	echo "    removed $runner_dir"
done

fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo
echo "=== Deploy summary ==="
echo "deployed sha:  $SHORT"
echo "version:       $VERSION"
echo "binary:        $DEST_BIN"
echo "runner:        $RUNNER_SCRIPT"
echo "guard:         $GUARD_SCRIPT"
echo "pin:           $PIN"
echo "  HOV_ROUTER_BIN= $DEST_BIN"
echo "  ExecStart=   $RUNNER_SCRIPT"
echo "  GUARD_SCRIPT=$GUARD_SCRIPT"
echo "source id:     $GUARD_SOURCE_ID"
echo "policy id:     $GUARD_POLICY_ID"
echo "sha256:        binary=$DEST_BIN_SHA256 runner=$RUNNER_SHA256 guard=$GUARD_SHA256 policy=$POLICY_SHA256"
echo "health:        VERIFIED"
report_route_profiles "$PROXY_HEALTH_JSON"
follow_agy_adapter apply "$HEAD_SHA" "$REPO_ROOT"
