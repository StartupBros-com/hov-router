#!/usr/bin/env bash
set -Eeuo pipefail

export HOME=${HOME:-/home/will}
export USER=${USER:-will}
export PATH=/home/will/.local/share/mise/shims:/home/will/.local/share/mise/installs/node/24.13.1/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# 8.0.0 renamed the variables inherited from better-ccflare, and nothing reads
# the old names: a drop-in that still sets one would leave its setting at the
# default. Refuse before starting anything, with the status the unit's
# RestartPreventExitStatus keeps systemd from restarting (EX_CONFIG). The
# backend refuses the same names, and its storage, with the same status.
RETIRED_NAME_EXIT_STATUS=78
refuse_retired_names() {
	local name
	local -a found=()
	while IFS= read -r name; do
		case "$name" in
			BETTER_CCFLARE_GIT_SHA) found+=("$name -> HOV_ROUTER_HEALTH_GIT_SHA") ;;
			BETTER_CCFLARE_*) found+=("$name -> HOV_ROUTER_${name#BETTER_CCFLARE_}") ;;
			CCFLARE_*) found+=("$name -> HOV_ROUTER_${name#CCFLARE_}") ;;
			ccflare_*) found+=("$name -> HOV_ROUTER_${name#ccflare_}") ;;
		esac
	done < <(compgen -e | LC_ALL=C sort)
	((${#found[@]} == 0)) && return 0
	{
		printf '%s\n' "HoV Router 8.0.0 renamed the names it inherited from better-ccflare and reads only the new ones."
		printf '%s\n' 'Rename these, then start it again (see "Renamed in 8.0.0" in docs/hov-router-migration.md):'
		printf '  %s\n' "${found[@]}"
	} >&2
	exit "$RETIRED_NAME_EXIT_STATUS"
}
refuse_retired_names

: "${HOV_ROUTER_BIN:?HOV_ROUTER_BIN must name the pinned hov-router binary}"
: "${GUARD_SCRIPT:?GUARD_SCRIPT must name the pinned guard script}"
NODE_BIN=${NODE_BIN:-/home/will/.local/share/mise/shims/node}
UPSTREAM_PORT=${HOV_ROUTER_UPSTREAM_PORT:-8789}
GUARD_PORT=${GUARD_PORT:-8788}
AI_GATEWAY_TUNNEL_ENABLED=${AI_GATEWAY_TUNNEL_ENABLED:-1}
AI_GATEWAY_TUNNEL_REQUIRED=${AI_GATEWAY_TUNNEL_REQUIRED:-1}
AI_GATEWAY_SSH_HOST=${AI_GATEWAY_SSH_HOST:-root@100.121.216.26}
AI_GATEWAY_SSH_BIN=${AI_GATEWAY_SSH_BIN:-ssh}
AI_GATEWAY_LOCAL_PORT=${AI_GATEWAY_LOCAL_PORT:-14000}
AI_GATEWAY_REMOTE_HOST=${AI_GATEWAY_REMOTE_HOST:-127.0.0.1}
AI_GATEWAY_REMOTE_PORT=${AI_GATEWAY_REMOTE_PORT:-4000}
AI_GATEWAY_TUNNEL_READY_ATTEMPTS=${AI_GATEWAY_TUNNEL_READY_ATTEMPTS:-40}
AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS=${AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS:-500}
AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS=${AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS:-10}
GUARD_TOTAL_DEADLINE_MS=${GUARD_TOTAL_DEADLINE_MS:-600000}
GUARD_RETRY_ATTEMPT_HEADROOM_MS=${GUARD_RETRY_ATTEMPT_HEADROOM_MS:-30000}
GUARD_MAX_RECOVERY_SLEEP_MS=${GUARD_MAX_RECOVERY_SLEEP_MS:-120000}
GUARD_EFFECTIVE_MAX_ACTIVE=${HOV_ROUTER_GUARD_MAX_ACTIVE:-${GUARD_MAX_ACTIVE:-12}}
GUARD_MAX_RECOVERY_WAITS=${GUARD_MAX_RECOVERY_WAITS:-$GUARD_EFFECTIVE_MAX_ACTIVE}
GUARD_SHUTDOWN_GRACE_MS=${GUARD_SHUTDOWN_GRACE_MS:-600000}
GUARD_SHUTDOWN_CUSHION_MS=${GUARD_SHUTDOWN_CUSHION_MS:-5000}
HOV_ROUTER_SERVER_DRAIN_MS=${HOV_ROUTER_SERVER_DRAIN_MS:-60000}
UPSTREAM_STOP_BUDGET_MS=$((HOV_ROUTER_SERVER_DRAIN_MS + 20000))
RUNNER_FAILURE_STOP_BUDGET_MS=${RUNNER_FAILURE_STOP_BUDGET_MS:-30000}
RUNNER_QUIESCE_PORT_TIMEOUT_MS=${RUNNER_QUIESCE_PORT_TIMEOUT_MS:-10000}
STOP_POLL_INTERVAL_MS=200
RUNNER_HEALTH_POLL_INTERVAL_MS=${RUNNER_HEALTH_POLL_INTERVAL_MS:-1000}
RUNNER_HEALTH_MAX_ATTEMPTS=${RUNNER_HEALTH_MAX_ATTEMPTS:-60}
RUNNER_HEALTH_STABILITY_DELAY_MS=${RUNNER_HEALTH_STABILITY_DELAY_MS:-200}
RUNNER_RESTART_BACKOFF_BASE_MS=${RUNNER_RESTART_BACKOFF_BASE_MS:-1000}
RUNNER_RESTART_BACKOFF_MAX_MS=${RUNNER_RESTART_BACKOFF_MAX_MS:-30000}
RUNNER_RESTART_MAX_FAILURES=${RUNNER_RESTART_MAX_FAILURES:-3}
RUNNER_RESTART_WINDOW_MS=${RUNNER_RESTART_WINDOW_MS:-300000}
RUNNER_RESTART_STABLE_MS=${RUNNER_RESTART_STABLE_MS:-60000}
rss_policy_keys=(RUNNER_RSS_THRESHOLD_BYTES RUNNER_RSS_POLL_INTERVAL_MS RUNNER_RSS_MIN_UPTIME_MS RUNNER_RSS_CONSECUTIVE_SAMPLES RUNNER_RSS_RECYCLE_COOLDOWN_MS RUNNER_RSS_MAX_RECYCLES RUNNER_RSS_RECYCLE_WINDOW_MS)
rss_policy_present=0
for rss_key in "${rss_policy_keys[@]}"; do
	[[ -v "$rss_key" ]] && ((rss_policy_present += 1))
done
if ((rss_policy_present != 0 && rss_policy_present != ${#rss_policy_keys[@]})); then
	printf 'invalid runner RSS policy: all seven values must be configured together\n' >&2
	exit 64
fi
RUNNER_RSS_THRESHOLD_BYTES=${RUNNER_RSS_THRESHOLD_BYTES:-0}
RUNNER_RSS_POLL_INTERVAL_MS=${RUNNER_RSS_POLL_INTERVAL_MS:-60000}
RUNNER_RSS_MIN_UPTIME_MS=${RUNNER_RSS_MIN_UPTIME_MS:-0}
RUNNER_RSS_CONSECUTIVE_SAMPLES=${RUNNER_RSS_CONSECUTIVE_SAMPLES:-1}
RUNNER_RSS_RECYCLE_COOLDOWN_MS=${RUNNER_RSS_RECYCLE_COOLDOWN_MS:-0}
RUNNER_RSS_MAX_RECYCLES=${RUNNER_RSS_MAX_RECYCLES:-0}
RUNNER_RSS_RECYCLE_WINDOW_MS=${RUNNER_RSS_RECYCLE_WINDOW_MS:-86400000}
RUNNER_PROC_ROOT=${RUNNER_PROC_ROOT:-/proc}
# When the local breaker opens, a systemd-managed runner must exit so the
# service is not reported active while its stack children are down. The
# managed unit uses Restart=on-failure plus StartLimit* to own the outer
# restart budget. An explicit `true` remains available for operator-controlled
# one-shot fixtures; `auto` is always service-safe and exits with the distinct
# bounded status below.
#
# One kind of failure is kept out of the breaker on purpose: a start that
# failed because the disk is full (#827). Exiting for it hands the restart to
# systemd, whose start limit then leaves the unit failed until someone runs
# `systemctl reset-failed`, long after the space has come back. The runner
# waits and tries again instead (see schedule_restart). While the disk stays
# full the unit is therefore reported active with no stack children, which is
# what the first paragraph says must not happen; the journal gives the reason
# at every attempt.
RUNNER_CIRCUIT_HOLD=${RUNNER_CIRCUIT_HOLD:-auto}
RUNNER_CIRCUIT_EXIT_STATUS=75
# What a start that failed for lack of disk space exits with: the errno of
# ENOSPC. The transaction module's ownership commands and the backend's own
# start both use it, and nothing else does.
OUT_OF_SPACE_EXIT_STATUS=28
# The shortest wait for space. The restart backoff may be set to 0, and for a
# counted failure the circuit bounds what that costs. Nothing bounds the wait
# for space, so it never goes below this.
OUT_OF_SPACE_MIN_WAIT_MS=1000
RUNNER_PERSISTENT_GUARD=${RUNNER_PERSISTENT_GUARD:-1}
case "$RUNNER_PERSISTENT_GUARD" in 0 | 1) ;; *) printf 'invalid RUNNER_PERSISTENT_GUARD\n' >&2; exit 64 ;; esac
TRANSACTION_MODULE="$(dirname "${BASH_SOURCE[0]}")/hov-router-deployment-transaction.mjs"
TRANSACTION_DIR=${HOV_ROUTER_TRANSACTION_DIR:-$HOME/.config/hov-router/handoff}
deployment_pid=""
pending_deployment=0
pending_rollback=0
handoff_phase=old_reaped
# An overlap handoff leaves the quiesced backend finishing its streams after
# its replacement attached; the reaper stops it once the guard retires them.
retiring_pid=""
retiring_start=""
retiring_generation=""
reaper_pid=""
transaction_enabled=0
if [[ "${HOV_ROUTER_SCHEMA_DIGEST:-}" =~ ^[0-9a-f]{64}$ && -n "${HOV_ROUTER_PIN_PATH:-}" && -f "$TRANSACTION_MODULE" ]]; then transaction_enabled=1; fi
if ((transaction_enabled)); then export HOV_ROUTER_TRANSACTION_DIR="$TRANSACTION_DIR"; fi
if ((transaction_enabled)); then "$NODE_BIN" "$TRANSACTION_MODULE" recover "$TRANSACTION_DIR" >/dev/null || { printf "unfinished backend transaction requires operator recovery\n" >&2; exit 70; }; fi
control_dir=""
control_pid=""
guard_control_secret=""
upstream_generation=1
pending_replacement=0

upstream_pid=""
guard_pid=""
ai_gateway_tunnel_pid=""
watchdog_pid=""
cleanup_ran=0
shutdown_requested=0
fatal_startup=0
child_exit_name=""
child_exit_status=1
child_exit_class="failure"
restart_failure_count=0
restart_window_started_ms=0
stack_started_ms=0
rss_recycle_count=0
rss_recycle_window_started_ms=0
rss_last_recycle_ms=0
# The step of the current stack cycle that failed because the disk is full,
# or empty. Only a step before the stack is ready ever sets it.
start_out_of_space=""
out_of_space_retry_count=0
# An ownership record this runner wrote as "spawning", or was writing, that no
# "running" record has followed, and the backend it was written for.
owner_open=0
owner_open_pid=""
owner_open_start=""
# Set just before the backend for that record is spawned. Until then nothing
# can be running under it, so the record can be closed as unstarted (#859).
owner_spawn_begun=0

log() {
	printf '[%s] %s\n' "$(date -Is)" "$*"
}

validate_bounded_ms() {
	local name="$1" value="$2" min="$3" max="$4"
	if [[ ! "$value" =~ ^(0|[1-9][0-9]{0,9})$ ]] || ((value < min || value > max)); then
		log "invalid ${name}=${value}; expected an integer from ${min} to ${max} milliseconds"
		exit 64
	fi
}

validate_bounded_int() {
	local name="$1" value="$2" min="$3" max="$4"
	if [[ ! "$value" =~ ^(0|[1-9][0-9]{0,9})$ ]] || ((value < min || value > max)); then
		log "invalid ${name}=${value}; expected an integer from ${min} to ${max}"
		exit 64
	fi
}

validate_bounded_ms HOV_ROUTER_SERVER_DRAIN_MS "$HOV_ROUTER_SERVER_DRAIN_MS" 0 2147403647
validate_bounded_ms GUARD_TOTAL_DEADLINE_MS "$GUARD_TOTAL_DEADLINE_MS" 1 2147483647
validate_bounded_ms GUARD_RETRY_ATTEMPT_HEADROOM_MS "$GUARD_RETRY_ATTEMPT_HEADROOM_MS" 1 2147483647
validate_bounded_ms GUARD_MAX_RECOVERY_SLEEP_MS "$GUARD_MAX_RECOVERY_SLEEP_MS" 1 120000
validate_bounded_ms GUARD_EFFECTIVE_MAX_ACTIVE "$GUARD_EFFECTIVE_MAX_ACTIVE" 1 1000000
validate_bounded_ms GUARD_MAX_RECOVERY_WAITS "$GUARD_MAX_RECOVERY_WAITS" 1 1000000
validate_bounded_ms GUARD_SHUTDOWN_GRACE_MS "$GUARD_SHUTDOWN_GRACE_MS" 0 2147483647
validate_bounded_ms GUARD_SHUTDOWN_CUSHION_MS "$GUARD_SHUTDOWN_CUSHION_MS" 0 60000
validate_bounded_ms RUNNER_FAILURE_STOP_BUDGET_MS "$RUNNER_FAILURE_STOP_BUDGET_MS" 1 120000
validate_bounded_ms RUNNER_QUIESCE_PORT_TIMEOUT_MS "$RUNNER_QUIESCE_PORT_TIMEOUT_MS" 100 120000
validate_bounded_ms RUNNER_HEALTH_POLL_INTERVAL_MS "$RUNNER_HEALTH_POLL_INTERVAL_MS" 1 60000
validate_bounded_int RUNNER_HEALTH_MAX_ATTEMPTS "$RUNNER_HEALTH_MAX_ATTEMPTS" 1 1000000
validate_bounded_ms RUNNER_HEALTH_STABILITY_DELAY_MS "$RUNNER_HEALTH_STABILITY_DELAY_MS" 0 60000
validate_bounded_ms RUNNER_RESTART_BACKOFF_BASE_MS "$RUNNER_RESTART_BACKOFF_BASE_MS" 0 120000
validate_bounded_ms RUNNER_RESTART_BACKOFF_MAX_MS "$RUNNER_RESTART_BACKOFF_MAX_MS" 0 600000
validate_bounded_int RUNNER_RESTART_MAX_FAILURES "$RUNNER_RESTART_MAX_FAILURES" 1 100
validate_bounded_ms RUNNER_RESTART_WINDOW_MS "$RUNNER_RESTART_WINDOW_MS" 1 2147483647
validate_bounded_ms RUNNER_RESTART_STABLE_MS "$RUNNER_RESTART_STABLE_MS" 0 2147483647
validate_bounded_ms RUNNER_RSS_POLL_INTERVAL_MS "$RUNNER_RSS_POLL_INTERVAL_MS" 1 2147483647
validate_bounded_ms RUNNER_RSS_MIN_UPTIME_MS "$RUNNER_RSS_MIN_UPTIME_MS" 0 2147483647
validate_bounded_int RUNNER_RSS_CONSECUTIVE_SAMPLES "$RUNNER_RSS_CONSECUTIVE_SAMPLES" 1 1000000
validate_bounded_ms RUNNER_RSS_RECYCLE_COOLDOWN_MS "$RUNNER_RSS_RECYCLE_COOLDOWN_MS" 0 2147483647
validate_bounded_int RUNNER_RSS_MAX_RECYCLES "$RUNNER_RSS_MAX_RECYCLES" 0 1000000
validate_bounded_ms RUNNER_RSS_RECYCLE_WINDOW_MS "$RUNNER_RSS_RECYCLE_WINDOW_MS" 1 2147483647
if [[ ! "$RUNNER_RSS_THRESHOLD_BYTES" =~ ^(0|[1-9][0-9]{0,15})$ ]] || ((RUNNER_RSS_THRESHOLD_BYTES > 9007199254740991)); then
	log "invalid RUNNER_RSS_THRESHOLD_BYTES=${RUNNER_RSS_THRESHOLD_BYTES}; expected 0..9007199254740991"
	exit 64
fi
if ((RUNNER_RSS_THRESHOLD_BYTES > 0 && RUNNER_RSS_MAX_RECYCLES < 1)); then
	log "invalid runner RSS policy: enabled threshold requires at least one recycle"
	exit 64
fi
validate_bounded_int AI_GATEWAY_TUNNEL_READY_ATTEMPTS "$AI_GATEWAY_TUNNEL_READY_ATTEMPTS" 1 10000
validate_bounded_ms AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS "$AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS" 1 60000
validate_bounded_int AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS "$AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS" 1 300
case "$RUNNER_CIRCUIT_HOLD" in
	0 | 1 | auto | AUTO | false | FALSE | true | TRUE | no | NO | yes | YES) ;;
	*)
		log "invalid RUNNER_CIRCUIT_HOLD=${RUNNER_CIRCUIT_HOLD}; expected auto, true, or false"
		exit 64
		;;
esac
if ((GUARD_SHUTDOWN_GRACE_MS < GUARD_TOTAL_DEADLINE_MS)); then
	log "GUARD_SHUTDOWN_GRACE_MS=${GUARD_SHUTDOWN_GRACE_MS} must be at least GUARD_TOTAL_DEADLINE_MS=${GUARD_TOTAL_DEADLINE_MS}"
	exit 64
fi
if ((GUARD_RETRY_ATTEMPT_HEADROOM_MS >= GUARD_TOTAL_DEADLINE_MS)); then
	log "GUARD_RETRY_ATTEMPT_HEADROOM_MS=${GUARD_RETRY_ATTEMPT_HEADROOM_MS} must be less than GUARD_TOTAL_DEADLINE_MS=${GUARD_TOTAL_DEADLINE_MS}"
	exit 64
fi
if ((GUARD_MAX_RECOVERY_SLEEP_MS > GUARD_TOTAL_DEADLINE_MS - GUARD_RETRY_ATTEMPT_HEADROOM_MS)); then
	log "GUARD_MAX_RECOVERY_SLEEP_MS=${GUARD_MAX_RECOVERY_SLEEP_MS} must fit within GUARD_TOTAL_DEADLINE_MS=${GUARD_TOTAL_DEADLINE_MS} after GUARD_RETRY_ATTEMPT_HEADROOM_MS=${GUARD_RETRY_ATTEMPT_HEADROOM_MS}"
	exit 64
fi
if ((RUNNER_RESTART_BACKOFF_MAX_MS < RUNNER_RESTART_BACKOFF_BASE_MS)); then
	log "RUNNER_RESTART_BACKOFF_MAX_MS=${RUNNER_RESTART_BACKOFF_MAX_MS} must be at least RUNNER_RESTART_BACKOFF_BASE_MS=${RUNNER_RESTART_BACKOFF_BASE_MS}"
	exit 64
fi
GUARD_STOP_BUDGET_MS=$((GUARD_SHUTDOWN_GRACE_MS + GUARD_SHUTDOWN_CUSHION_MS))

log "runner stop budgets configured; failure_cleanup_budget_ms=${RUNNER_FAILURE_STOP_BUDGET_MS}; intentional_stop_budget_ms=${GUARD_STOP_BUDGET_MS}"

sleep_ms() {
	local remaining_ms="$1" slice_ms
	while ((remaining_ms > 0)); do
		if ((shutdown_requested)); then
			return 0
		fi
		slice_ms=$((remaining_ms < 100 ? remaining_ms : 100))
		# Short slices let the TERM/INT trap run promptly instead of waiting for
		# one long exponential-backoff sleep to return.
		sleep "$(printf '%d.%03d' "$((slice_ms / 1000))" "$((slice_ms % 1000))")" || true
		remaining_ms=$((remaining_ms - slice_ms))
	done
}

# Milliseconds since the epoch, from bash's own clock. Not `date +%s%3N`:
# uutils date 0.10, the date of Ubuntu 26.04, keeps the first three digits of
# the nanoseconds after dropping their leading zeros, so in the first ~100 ms
# of each second it read as much as 963 ms ahead, and every stop budget and
# restart window timed with it could end up to a second early (#880).
# EPOCHREALTIME's separator follows the locale, so only its digits are kept:
# microseconds, then milliseconds.
epoch_ms() {
	local us="${EPOCHREALTIME//[![:digit:]]/}"
	printf '%s\n' "$((us / 1000))"
}

stop_child() {
	local name="$1" pid="$2" stop_budget_ms="$3"
	if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
		return 0
	fi

	log "stopping ${name} pid=${pid}"
	kill "$pid" 2>/dev/null || true
	local started_ms now_ms elapsed_ms remaining_ms poll_ms
	started_ms="$(epoch_ms)"
	while :; do
		if ! kill -0 "$pid" 2>/dev/null; then
			return 0
		fi
		now_ms="$(epoch_ms)"
		elapsed_ms=$((now_ms - started_ms))
		if ((elapsed_ms >= stop_budget_ms)); then
			break
		fi
		remaining_ms=$((stop_budget_ms - elapsed_ms))
		poll_ms=$((remaining_ms < STOP_POLL_INTERVAL_MS ? remaining_ms : STOP_POLL_INTERVAL_MS))
		sleep "$(printf '%d.%03d' "$((poll_ms / 1000))" "$((poll_ms % 1000))")" || true
	done
	if ! kill -0 "$pid" 2>/dev/null; then
		return 0
	fi

	log "${name} pid=${pid} did not stop after ${stop_budget_ms}ms; sending SIGKILL"
	kill -KILL "$pid" 2>/dev/null || true
	if [[ "$pid" == "${guard_pid:-}" && "${HOV_ROUTER_GUARD_MANAGED_WORKERS:-0}" == "1" ]]; then
		kill -KILL -- "-$pid" 2>/dev/null || true
	fi
}

# Managed ingress has grandchildren. A dead owner cannot reap an unresponsive
# worker; the isolated ingress process group remains our terminal cleanup unit.
stop_guard_descendants() {
	if [[ -n "${guard_pid:-}" && "${HOV_ROUTER_GUARD_MANAGED_WORKERS:-0}" == "1" ]]; then
		kill -KILL -- "-$guard_pid" 2>/dev/null || true
	fi
}

remaining_stop_budget() {
	local deadline_ms="$1" now_ms
	now_ms="$(epoch_ms)"
	if ((now_ms >= deadline_ms)); then
		printf '0\n'
	else
		printf '%s\n' "$((deadline_ms - now_ms))"
	fi
}

deployment_field() {
 "$NODE_BIN" - "$TRANSACTION_DIR/intent.json" "$1" <<'NODE'
const fs=require("node:fs");const [path,key]=process.argv.slice(2);const t=JSON.parse(fs.readFileSync(path));const value=key.split(".").reduce((v,k)=>v?.[k],t);if(value==null)process.exit(1);process.stdout.write(String(value));
NODE
}
transaction_advance() { "$NODE_BIN" "$TRANSACTION_MODULE" advance "$TRANSACTION_DIR" "$@" >/dev/null; }
start_deployment_listener() {
 # What the listener serves reaches it in its environment. It used to go
 # through a file, which was one more write a start could not do without
 # on a full disk (#827).
 local runtime
 mkdir -p "$TRANSACTION_DIR"; chmod 700 "$TRANSACTION_DIR"
 runtime="$(HOV_ROUTER_ACTIVE_PID="$upstream_pid" HOV_ROUTER_ACTIVE_START="$(proc_start_time "$upstream_pid" /proc)" HOV_ROUTER_ACTIVE_GENERATION="$upstream_generation" HOV_ROUTER_ACTIVE_CONTROL="$control_dir" HOV_ROUTER_ACTIVE_BIN="$HOV_ROUTER_BIN" HOV_ROUTER_ACTIVE_RUNNER="${BASH_SOURCE[0]}" HOV_ROUTER_ACTIVE_GUARD="$GUARD_SCRIPT" HOV_ROUTER_RETIRING_PID="$retiring_pid" HOV_ROUTER_RETIRING_START="$retiring_start" "$NODE_BIN" - <<'NODE'
const fs=require("node:fs"),crypto=require("node:crypto"),path=require("node:path");const e=process.env;const hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");const r={generation:Number(e.HOV_ROUTER_ACTIVE_GENERATION),oldPid:Number(e.HOV_ROUTER_ACTIVE_PID),oldStartTime:e.HOV_ROUTER_ACTIVE_START,binary:fs.realpathSync(e.HOV_ROUTER_ACTIVE_BIN),binaryHash:hash(e.HOV_ROUTER_ACTIVE_BIN),backendSourceSha:e.HOV_ROUTER_SOURCE_SHA,schemaDigest:e.HOV_ROUTER_SCHEMA_DIGEST,ingress:{runner:hash(e.HOV_ROUTER_ACTIVE_RUNNER),guard:hash(e.HOV_ROUTER_ACTIVE_GUARD),policy:hash(path.join(path.dirname(e.HOV_ROUTER_ACTIVE_GUARD),"hov-router-guard-policy.mjs")),timing:hash(path.join(path.dirname(e.HOV_ROUTER_ACTIVE_GUARD),"hov-router-managed-timing.mjs")),transaction:hash(path.join(path.dirname(e.HOV_ROUTER_ACTIVE_RUNNER),"hov-router-deployment-transaction.mjs"))},pinPath:e.HOV_ROUTER_PIN_PATH,pinHash:hash(e.HOV_ROUTER_PIN_PATH),controlDir:e.HOV_ROUTER_ACTIVE_CONTROL,...(e.HOV_ROUTER_RETIRING_PID?{retiring:{pid:Number(e.HOV_ROUTER_RETIRING_PID),startTime:e.HOV_ROUTER_RETIRING_START}}:{})};process.stdout.write(JSON.stringify(r));
NODE
 )"
 GUARD_CONTROL_SECRET="$guard_control_secret" HOV_ROUTER_DEPLOYMENT_RUNTIME="$runtime" "$NODE_BIN" "$TRANSACTION_MODULE" serve "$TRANSACTION_DIR" &
 deployment_pid=$!
}
# How long a helper (the deploy listener, the retiring backend's reaper, a
# guard control call) has to stop before it is sent SIGKILL, and how often it
# is checked and told again meanwhile. A helper stops in milliseconds, so the
# poll is short: every stop of the stack waits at least one.
HELPER_STOP_BUDGET_MS=5000
HELPER_STOP_POLL_S=0.05

# Stop an owned helper within HELPER_STOP_BUDGET_MS. One TERM was once not
# enough: a listener sent it a few milliseconds after it was started ran on,
# and the runner waited on it for good (#861). So the TERM is sent again at
# every poll, and SIGKILL follows once the budget is spent.
#
# It never calls `wait`. A TERM that interrupts this shell's own `wait` on the
# helper can leave bash 5.2 with a stale record of a child it already reaped;
# waiting on that pid again blocks until another child exits, and the guard
# never does because it has not been signalled yet. The shell reaps an exited
# child by itself while it waits on the poll's sleep, so `kill -0` stops
# finding it. A failed first kill means the helper is already gone.
stop_owned_helper() {
	local pid="$1" name="$2" started_ms poll
	[[ -n "$pid" ]] || return 0
	kill "$pid" 2>/dev/null || return 0
	started_ms="$(epoch_ms)"
	while :; do
		sleep "$HELPER_STOP_POLL_S" || true
		kill -0 "$pid" 2>/dev/null || return 0
		if (($(epoch_ms) - started_ms >= HELPER_STOP_BUDGET_MS)); then break; fi
		kill "$pid" 2>/dev/null || return 0
	done
	log "${name} pid=${pid} did not stop after ${HELPER_STOP_BUDGET_MS}ms; sending SIGKILL"
	kill -KILL "$pid" 2>/dev/null || return 0
	# A few more polls for it to go, and no more: this wait must end too.
	for poll in 1 2 3 4 5; do
		sleep 0.1 || true
		kill -0 "$pid" 2>/dev/null || return 0
	done
	log "${name} pid=${pid} was still there after SIGKILL; going on without it"
}

stop_stack_children() {
 stop_owned_helper "$deployment_pid" "backend deployment listener"; deployment_pid=""
 stop_owned_helper "$reaper_pid" "retiring backend reaper"; reaper_pid=""
	# A retiring backend serves the guard's retiring generation, so it stops
	# only after the guard drained, alongside the current backend.
	if (($# == 0)); then
		# Intentional TERM/INT keeps the full guard drain grace and the existing
		# short child budgets. It is deliberately not an aggregate deadline.
		log "stopping stack children; cleanup_budget_ms=${GUARD_STOP_BUDGET_MS}; mode=intentional"
		stop_child "hov-router guard" "$guard_pid" "$GUARD_STOP_BUDGET_MS"
		signal_retiring_backend
		stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"
		await_backend_identity "retiring hov-router upstream" "$retiring_pid" "$retiring_start" "$UPSTREAM_STOP_BUDGET_MS"
		stop_child "ai-gateway ssh tunnel" "$ai_gateway_tunnel_pid" 5000
	else
		# Unexpected failures use one aggregate deadline so a stubborn child
		# cannot consume the entire guard grace before the restart circuit runs.
		local total_budget_ms="$1"
		local deadline_ms=$(( $(epoch_ms) + total_budget_ms ))
		local remaining_ms
		log "stopping stack children; cleanup_budget_ms=${total_budget_ms}; mode=failure"
		remaining_ms="$(remaining_stop_budget "$deadline_ms")"
		stop_child "hov-router guard" "$guard_pid" "$remaining_ms"
		signal_retiring_backend
		remaining_ms="$(remaining_stop_budget "$deadline_ms")"
		stop_child "hov-router upstream" "$upstream_pid" "$remaining_ms"
		remaining_ms="$(remaining_stop_budget "$deadline_ms")"
		await_backend_identity "retiring hov-router upstream" "$retiring_pid" "$retiring_start" "$remaining_ms"
		remaining_ms="$(remaining_stop_budget "$deadline_ms")"
		stop_child "ai-gateway ssh tunnel" "$ai_gateway_tunnel_pid" "$remaining_ms"
	fi
	wait "${guard_pid:-0}" 2>/dev/null || true
	stop_guard_descendants
	wait "${upstream_pid:-0}" 2>/dev/null || true
	if [[ -n "$retiring_pid" ]]; then wait "$retiring_pid" 2>/dev/null || true; fi
	retiring_pid=""
	retiring_start=""
	retiring_generation=""
	wait "${ai_gateway_tunnel_pid:-0}" 2>/dev/null || true
	if [[ -n "$watchdog_pid" ]]; then
		stop_owned_helper "$watchdog_pid" "RSS watchdog"
	fi
	guard_pid=""
	upstream_pid=""
	ai_gateway_tunnel_pid=""
	watchdog_pid=""
}

proc_start_time() {
	local line rest
	IFS= read -r line <"${2:-$RUNNER_PROC_ROOT}/$1/stat" || return 1
	rest="${line##*) }"
	set -- $rest
	[[ "${20}" =~ ^[0-9]+$ ]] || return 1
	printf '%s\n' "${20}"
}

# Where the control directory goes. The unit's runtime directory is a tmpfs
# systemd makes for the service, so nothing kept there needs a block on the
# disk the router's state is on (#827). Without one it goes where it always
# has.
control_dir_base() {
	local runtime="${RUNTIME_DIRECTORY:-}"
	runtime="${runtime%%:*}"
	if [[ -n "$runtime" && -d "$runtime" && -w "$runtime" ]]; then
		printf '%s\n' "$runtime"
	else
		printf '%s\n' "${TMPDIR:-/tmp}"
	fi
}

# The length of the credential the deploy listener makes: 32 random bytes in
# base64url.
DEPLOY_CREDENTIAL_BYTES=43

# Make sure the listener's credential file $1 is there at its full length.
# The listener starts once the stack is ready and writes its credential over
# a file of that length in place, which needs no new block. Left to make the
# file itself on a full disk, it would fail and take a serving stack down with
# it (#827).
ensure_deploy_credential() {
	local size
	size="$(stat -c %s -- "$1" 2>/dev/null)" || size=""
	if [[ "$size" == "$DEPLOY_CREDENTIAL_BYTES" ]]; then return 0; fi
	(
		umask 077
		printf '%*s' "$DEPLOY_CREDENTIAL_BYTES" '' >"$1"
	)
}

# True when the filesystem holding $1 has under 1 MiB left for this user, or
# no file left to hand out. Only ever asked about a step that has already
# failed: free space alone never decides anything.
filesystem_out_of_space() {
	local counts
	counts="$(stat -f -c '%a %S %c %d' -- "$1" 2>/dev/null)" || return 1
	set -- $counts
	[[ $# -eq 4 && "$1" =~ ^[0-9]+$ && "$2" =~ ^[0-9]+$ && "$3" =~ ^[0-9]+$ && "$4" =~ ^[0-9]+$ ]] || return 1
	if (($1 * $2 < 1048576)) || (($3 > 0 && $4 == 0)); then return 0; fi
	return 1
}

# True when the ownership record on disk was read and says "spawning". A
# record that is missing, says something else or cannot be read is not known
# to be this runner's unstarted one, so it is left as it is: any doubt about
# who owns the database must hold the next start, not allow it. It only reads,
# so it works on a full disk.
owner_record_spawning() {
	grep -q -F '"phase":"spawning"' -- "$TRANSACTION_DIR/owner.json" 2>/dev/null
}

# Close an ownership record left at "spawning". Call it only once the backend
# the record was written for has been stopped and waited for. Left as it is,
# that record holds every later runner start until a person removes it (#827).
#
# A record no backend was spawned for is closed as unstarted. That covers a
# runner leaving through its EXIT trap before the spawn, which bash 5.2 does
# when it drops a stop's handler (#859), and a "spawning" write that reached
# the disk although its command failed. Once the spawn has begun, a backend
# may be running that the record does not name yet, so with no pid the record
# is left to hold the next start. That is only before the pid is noted, when
# the runner cannot stop that backend either.
close_reaped_owner() {
	((transaction_enabled && owner_open)) || return 0
	if ((!owner_spawn_begun)); then
		close_unstarted_owner
		return 0
	fi
	[[ -n "$owner_open_pid" ]] || return 0
	if "$NODE_BIN" "$TRANSACTION_MODULE" owner-reaped "$TRANSACTION_DIR" "$owner_open_pid" ${owner_open_start:+"$owner_open_start"}; then
		owner_open=0
		log "closed the ownership record of reaped backend pid=${owner_open_pid}"
	else
		log "the ownership record of reaped backend pid=${owner_open_pid} could not be closed; the next runner start may be held"
	fi
}

# Close an ownership record written for a backend that was then not started.
# It takes the form a stopped backend leaves, under this runner's own pid and
# a start time no process has, so it matches nothing. Only for a record this
# runner wrote, or was writing, and started nothing for. When the write never
# reached the disk there is nothing to close, and nothing is written: on a
# full disk that is every wait for space. A record that cannot be read is not
# written over either (owner_record_spawning).
close_unstarted_owner() {
	if ! owner_record_spawning; then
		owner_open=0
		return 0
	fi
	if "$NODE_BIN" "$TRANSACTION_MODULE" owner-reaped "$TRANSACTION_DIR" "$$"; then
		owner_open=0
		log "closed the ownership record of a backend that was not started"
	else
		log "the ownership record of a backend that was not started could not be closed; the next runner start may be held"
	fi
}

# A retiring backend outlives the cycle that started it, so it is stopped by
# identity: a reused pid is not it, and a zombie awaiting this runner's reap
# has already stopped.
proc_identity_running() {
	local start="$2" line rest
	[[ -n "$1" ]] || return 1
	IFS= read -r line 2>/dev/null <"/proc/$1/stat" || return 1
	rest="${line##*) }"
	set -- $rest
	[[ "$1" != Z && "${20}" == "$start" ]]
}

signal_retiring_backend() {
	if proc_identity_running "$retiring_pid" "$retiring_start"; then
		log "stopping retiring hov-router upstream pid=${retiring_pid}"
		kill -TERM "$retiring_pid" 2>/dev/null || true
	fi
}

await_backend_identity() {
	local name="$1" pid="$2" start="$3" stop_budget_ms="$4" started_ms
	started_ms="$(epoch_ms)"
	while proc_identity_running "$pid" "$start"; do
		if (($(epoch_ms) - started_ms >= stop_budget_ms)); then
			log "${name} pid=${pid} did not stop after ${stop_budget_ms}ms; sending SIGKILL"
			kill -KILL "$pid" 2>/dev/null || true
			return 0
		fi
		sleep "$(printf '%d.%03d' "$((STOP_POLL_INTERVAL_MS / 1000))" "$((STOP_POLL_INTERVAL_MS % 1000))")" || true
	done
}

stop_backend_identity() {
	local name="$1" pid="$2" start="$3"
	proc_identity_running "$pid" "$start" || return 0
	log "stopping ${name} pid=${pid}"
	kill -TERM "$pid" 2>/dev/null || true
	await_backend_identity "$@"
}

# Total committed anonymous memory for a pid: VmRSS + VmSwap, in bytes.
#
# VmRSS alone is not a containment signal. When the host comes under memory
# pressure the kernel evicts the leaking process's pages to swap, which
# *lowers* its VmRSS -- so an RSS-only threshold goes blind exactly when
# containment is needed. Observed 2026-09-09 in production: the upstream held
# 0.69 GiB VmRSS against 10.66 GiB VmSwap -- 2.8x the 4 GiB threshold -- while
# the watchdog sampled 17% of it, reset its streak every poll, and never fired.
# Refs #277.
#
# VmSwap is absent on kernels built without swap support; treat a missing field
# as zero rather than failing the sample, so swapless hosts keep the previous
# RSS-only behavior instead of silently losing containment altogether.
#
# Prints "<total_bytes> <rss_bytes> <swap_bytes>" so the caller can log the
# breakdown that made this failure invisible in the first place.
proc_mem_bytes() {
	local key kib unit extra rss="" swap=0
	while read -r key kib unit extra; do
		case "$key" in
		VmRSS: | VmSwap:)
			[[ "$kib" =~ ^[0-9]+$ && "$unit" == "kB" && -z "${extra:-}" ]] || return 1
			((kib <= 8796093022207)) || return 1
			if [[ "$key" == "VmRSS:" ]]; then rss="$kib"; else swap="$kib"; fi
			;;
		esac
	done <"$RUNNER_PROC_ROOT/$1/status"
	[[ -n "$rss" ]] || return 1
	((rss + swap <= 8796093022207)) || return 1
	printf '%s %s %s\n' "$(((rss + swap) * 1024))" "$((rss * 1024))" "$((swap * 1024))"
	return 0
}

wait_watchdog_interval() {
	local interval_ms="$1" sleep_pid status
	sleep "$(printf '%d.%03d' "$((interval_ms / 1000))" "$((interval_ms % 1000))")" &
	sleep_pid=$!
	trap 'kill "$sleep_pid" 2>/dev/null || true; exit 0' TERM INT
	trap 'kill "$sleep_pid" 2>/dev/null || true' EXIT
	set +e
	wait "$sleep_pid"
	status=$?
	set -e
	trap 'exit 0' TERM INT
	trap - EXIT
	return "$status"
}

rss_watchdog() {
	local pid="$1" identity="$2" generation_started_ms="$3" streak=0 now sample mem rss swap current_identity
	trap 'exit 0' TERM INT
	while :; do
		wait_watchdog_interval "$RUNNER_RSS_POLL_INTERVAL_MS" || return 0
		current_identity="$(proc_start_time "$pid" 2>/dev/null)" || continue
		[[ "$current_identity" == "$identity" ]] || continue
		kill -0 "$pid" 2>/dev/null || continue
		now="$(epoch_ms)"
		((now - generation_started_ms >= RUNNER_RSS_MIN_UPTIME_MS)) || continue
		((rss_last_recycle_ms == 0 || now - rss_last_recycle_ms >= RUNNER_RSS_RECYCLE_COOLDOWN_MS)) || continue
		sample="$(proc_mem_bytes "$pid" 2>/dev/null)" || continue
		read -r mem rss swap <<<"$sample" || true
		# Re-check the start-time identity after the memory read: the two reads
		# are not atomic, so a PID that was replaced in between would otherwise be
		# charged with another process's memory. Discard the sample instead.
		current_identity="$(proc_start_time "$pid" 2>/dev/null)" || continue
		[[ "$current_identity" == "$identity" ]] || continue
		if ((mem >= RUNNER_RSS_THRESHOLD_BYTES)); then
			((streak += 1))
		else
			streak=0
		fi
		if ((streak >= RUNNER_RSS_CONSECUTIVE_SAMPLES)); then
			if ((rss_recycle_count >= RUNNER_RSS_MAX_RECYCLES && rss_recycle_window_started_ms > 0 && now - rss_recycle_window_started_ms < RUNNER_RSS_RECYCLE_WINDOW_MS)); then
				log "RSS recycle suppressed; cap exhausted; recycles=${rss_recycle_count}; window_ms=${RUNNER_RSS_RECYCLE_WINDOW_MS}"
				streak=0
				continue
			fi
			log "RSS recycle trigger; upstream_pid=${pid}; mem_bytes=${mem}; rss_bytes=${rss}; swap_bytes=${swap}; threshold_bytes=${RUNNER_RSS_THRESHOLD_BYTES}; samples=${streak}"
			return 66
		fi
	done
}

stop_guard_for_memory_recycle() {
	local pid="$1" stop_budget_ms="$2" started_ms now_ms elapsed_ms remaining_ms poll_ms status enforcer_pid
	log "stopping hov-router guard pid=${pid} for memory recycle; stop_budget_ms=${stop_budget_ms}"
	kill "$pid" 2>/dev/null || true
	(
		started_ms="$(epoch_ms)"
		while kill -0 "$pid" 2>/dev/null; do
			now_ms="$(epoch_ms)"
			elapsed_ms=$((now_ms - started_ms))
			if ((elapsed_ms >= stop_budget_ms)); then
				log "hov-router guard pid=${pid} did not stop after ${stop_budget_ms}ms during memory recycle; sending SIGKILL"
				kill -KILL "$pid" 2>/dev/null || true
				exit 0
			fi
			remaining_ms=$((stop_budget_ms - elapsed_ms))
			poll_ms=$((remaining_ms < STOP_POLL_INTERVAL_MS ? remaining_ms : STOP_POLL_INTERVAL_MS))
			sleep "$(printf '%d.%03d' "$((poll_ms / 1000))" "$((poll_ms % 1000))")" || true
		done
	) &
	enforcer_pid=$!
	set +e
	wait "$pid"
	status=$?
	stop_guard_descendants
	kill "$enforcer_pid" 2>/dev/null
	wait "$enforcer_pid" 2>/dev/null
	set -e
	return "$status"
}

stop_stack_for_memory_recycle() {
	local guard_status=1
	log "memory recycle drain starting; ordering=guard,upstream,tunnel; grace_ms=${GUARD_SHUTDOWN_GRACE_MS}"
	if [[ -n "$guard_pid" ]] && kill -0 "$guard_pid" 2>/dev/null; then
		if stop_guard_for_memory_recycle "$guard_pid" "$GUARD_STOP_BUDGET_MS"; then
			guard_status=0
		else
			guard_status=$?
		fi
	fi
	case "$guard_status" in
		0) log "memory recycle guard drain outcome=natural status=0" ;;
		70) log "memory recycle guard drain outcome=forced status=70" ;;
		*) log "memory recycle failed: unknown guard drain status=${guard_status}"; return 1 ;;
	esac
	guard_pid=""
	stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"
	stop_child "ai-gateway ssh tunnel" "$ai_gateway_tunnel_pid" 5000
	stop_owned_helper "$watchdog_pid" "RSS watchdog"
	wait "${upstream_pid:-0}" 2>/dev/null || true
	wait "${ai_gateway_tunnel_pid:-0}" 2>/dev/null || true
	upstream_pid=""; ai_gateway_tunnel_pid=""; watchdog_pid=""
}

cleanup() {
	if ((cleanup_ran)); then
		return 0
	fi
	cleanup_ran=1
	trap - EXIT TERM INT
	stop_owned_helper "$control_pid" "guard control call"; control_pid=""
	log "stopping hov-router stack"
	stop_stack_children
	close_reaped_owner
	if [[ -n "$control_dir" ]]; then rm -f -- "$control_dir/control.sock" "$control_dir/deploy.sock" "$control_dir/deploy-credential"; rmdir -- "$control_dir" 2>/dev/null || true; fi
}

terminate() {
	shutdown_requested=1
	log "shutdown requested; stopping stack without restart"
	cleanup
	exit 143
}

trap cleanup EXIT
trap terminate TERM INT

# Between "spawning" and the backend's identity the ownership record names
# nothing that can be checked, and a record left like that holds every later
# runner start until a person removes it: a restart of the unit at the wrong
# moment took it down for good. So a stop that lands while a backend is being
# started is kept until the record says what was started, which takes a few
# hundred milliseconds (#827). release_shutdown must follow on every path.
shutdown_held=0
hold_shutdown() {
	shutdown_held=0
	trap 'shutdown_held=1' TERM INT
}
release_shutdown() {
	trap terminate TERM INT
	if ((shutdown_held)); then
		shutdown_held=0
		terminate
	fi
}

require_file() {
	if [[ ! -x "$1" ]]; then
		log "required executable missing: $1"
		exit 127
	fi
}

wait_for_url() {
	local name="$1" url="$2" pid="$3"
	for _ in $(seq 1 "$RUNNER_HEALTH_MAX_ATTEMPTS"); do
		if ! kill -0 "$pid" 2>/dev/null; then
			set +e
			wait "$pid" 2>/dev/null
			child_exit_status=$?
			set -e
			case "$name" in
				hov-router-guard) child_exit_name="hov-router guard" ;;
				hov-router) child_exit_name="hov-router upstream" ;;
				*) child_exit_name="$name" ;;
			esac
			classify_child_exit
			log "$name exited before ready; status=${child_exit_status}; class=${child_exit_class}"
			return 1
		fi
		if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
			sleep_ms "$RUNNER_HEALTH_STABILITY_DELAY_MS"
			if kill -0 "$pid" 2>/dev/null; then
				log "$name ready at $url"
				return 0
			fi
			set +e
			wait "$pid" 2>/dev/null
			child_exit_status=$?
			set -e
			case "$name" in
				hov-router-guard) child_exit_name="hov-router guard" ;;
				hov-router) child_exit_name="hov-router upstream" ;;
				*) child_exit_name="$name" ;;
			esac
			classify_child_exit
			log "$name exited after health check succeeded; status=${child_exit_status}; class=${child_exit_class}"
			return 1
		fi
		sleep_ms "$RUNNER_HEALTH_POLL_INTERVAL_MS"
	done
	log "$name did not become ready at $url"
	return 1
}

ai_gateway_tunnel_ready() {
	local http_status
	if ! http_status=$(curl -sS --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${AI_GATEWAY_LOCAL_PORT}/health" 2>/dev/null); then
		return 1
	fi
	case "$http_status" in
		2[0-9][0-9] | 401) return 0 ;;
		*) return 1 ;;
	esac
}

start_ai_gateway_tunnel() {
	case "$AI_GATEWAY_TUNNEL_ENABLED" in
		1 | true | TRUE | yes | YES) ;;
		*)
			log "ai-gateway tunnel disabled"
			return 0
			;;
	esac

	if ai_gateway_tunnel_ready; then
		log "ai-gateway tunnel already ready at 127.0.0.1:${AI_GATEWAY_LOCAL_PORT}"
		return 0
	fi
	if ! command -v "$AI_GATEWAY_SSH_BIN" >/dev/null 2>&1; then
		log "${AI_GATEWAY_SSH_BIN} not found; cannot start ai-gateway tunnel"
		return 1
	fi

	log "starting ai-gateway tunnel 127.0.0.1:${AI_GATEWAY_LOCAL_PORT} -> ${AI_GATEWAY_SSH_HOST}:${AI_GATEWAY_REMOTE_HOST}:${AI_GATEWAY_REMOTE_PORT}"
	"$AI_GATEWAY_SSH_BIN" -N -T \
		-o BatchMode=yes \
		-o ExitOnForwardFailure=yes \
		-o ConnectTimeout="${AI_GATEWAY_SSH_CONNECT_TIMEOUT_SECONDS}" \
		-o ServerAliveInterval=30 \
		-o ServerAliveCountMax=3 \
		-o ControlMaster=no \
		-o ControlPath=none \
		-L "127.0.0.1:${AI_GATEWAY_LOCAL_PORT}:${AI_GATEWAY_REMOTE_HOST}:${AI_GATEWAY_REMOTE_PORT}" \
		-- "$AI_GATEWAY_SSH_HOST" &
	ai_gateway_tunnel_pid=$!

	for _ in $(seq 1 "$AI_GATEWAY_TUNNEL_READY_ATTEMPTS"); do
		if ! kill -0 "$ai_gateway_tunnel_pid" 2>/dev/null; then
			set +e
			wait "$ai_gateway_tunnel_pid" 2>/dev/null
			child_exit_status=$?
			set -e
			child_exit_name="ai-gateway ssh tunnel"
			classify_child_exit
			log "ai-gateway tunnel exited before ready; status=${child_exit_status}; class=${child_exit_class}"
			ai_gateway_tunnel_pid=""
			return 1
		fi
		if ai_gateway_tunnel_ready; then
			log "ai-gateway tunnel ready at 127.0.0.1:${AI_GATEWAY_LOCAL_PORT}"
			return 0
		fi
		sleep_ms "$AI_GATEWAY_TUNNEL_POLL_INTERVAL_MS"
	done
	log "ai-gateway tunnel did not become ready at 127.0.0.1:${AI_GATEWAY_LOCAL_PORT}"
	stop_child "ai-gateway ssh tunnel" "$ai_gateway_tunnel_pid" 1000
	wait "$ai_gateway_tunnel_pid" 2>/dev/null || true
	ai_gateway_tunnel_pid=""
	return 1
}

require_file "$HOV_ROUTER_BIN"
require_file "$NODE_BIN"
require_file "$GUARD_SCRIPT"

generate_guard_correlation_secret() {
	# One full-stack invocation owns one correlation credential. Keep it in this
	# runner's shell memory and pass it independently to each child environment;
	# never export it globally, persist it, or place it in argv. Generate a new
	# value for every supervised stack cycle so a child-only restart cannot retain
	# stale correlation authority.
	local secret
	secret="$(
		LC_ALL=C head -c 32 /dev/urandom \
			| base64 \
			| tr '+/' '-_' \
			| tr -d '=\n'
	)"
	if [[ ! "$secret" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
		log "failed to generate guard correlation credential"
		return 1
	fi
	guard_correlation_secret="$secret"
}

# The socket directory is private and per runner lifetime; credentials never
# enter argv, logs, or persistent files. The client is an owned child so TERM
# interrupts a pending drain instead of waiting for a long synchronous command.
guard_control() {
	local command="$1" target_generation="$2" candidate_pid="${3:-0}" candidate_start="${4:-0}" status
	GUARD_CONTROL_SECRET="$guard_control_secret" HOV_ROUTER_GUARD_CORRELATION_SECRET="$guard_correlation_secret" HOV_ROUTER_MANAGED_CANDIDATE_NONCE="${HOV_ROUTER_MANAGED_CANDIDATE_NONCE:-}" HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID="${HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID:-}" HOV_ROUTER_DEPLOYMENT_ROLLBACK="${HOV_ROUTER_DEPLOYMENT_ROLLBACK:-0}" HOV_ROUTER_DEPLOYMENT_INTENT_PATH="$TRANSACTION_DIR/intent.json" \
		"$NODE_BIN" - "$control_dir/control.sock" "$command" "$target_generation" "$candidate_pid" "$candidate_start" "$GUARD_STOP_BUDGET_MS" <<'NODE' &
const net = require("node:net");
const [path, command, generation, pid, startTime, budget] = process.argv.slice(2);
const socket = net.createConnection(path);
let output = "", settled = false;
const fail = () => { if (settled) return; settled = true; socket.destroy(); process.exitCode = 1; };
socket.setTimeout(Number(budget) + 3000, fail);
socket.on("error", fail);
socket.on("connect", () => socket.write(JSON.stringify({ command, generation: Number(generation), pid: Number(pid), startTime, secret: process.env.GUARD_CONTROL_SECRET, correlationSecret: process.env.HOV_ROUTER_GUARD_CORRELATION_SECRET, candidateNonce: process.env.HOV_ROUTER_MANAGED_CANDIDATE_NONCE, transactionId: process.env.HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID || undefined, rollback: process.env.HOV_ROUTER_DEPLOYMENT_ROLLBACK === "1", manifest: command === "prepare" ? (()=>{const t=JSON.parse(require("node:fs").readFileSync(process.env.HOV_ROUTER_DEPLOYMENT_INTENT_PATH));return {...t.manifest,intentPath:process.env.HOV_ROUTER_DEPLOYMENT_INTENT_PATH,pinPath:t.previous.pinPath};})() : undefined }) + "\n"));
socket.on("data", chunk => { output += chunk.toString(); if (output.length > 4096) fail(); });
socket.on("end", () => {
 if (settled) return;
 try { const result = JSON.parse(output); if (!result.ok) { fail(); return; } settled = true; if (result.outcome) process.stdout.write(`guard recycle outcome=${result.outcome}\n`); }
 catch { fail(); }
});
NODE
	control_pid=$!
	if wait "$control_pid"; then status=0; else status=$?; fi
	control_pid=""
	return "$status"
}

# Only a backend that advertises the quiesce protocol handles SIGUSR2; Bun
# terminates on an unhandled one.
backend_quiesce_capable() {
	"$NODE_BIN" - "$UPSTREAM_PORT" "$upstream_pid" 2>/dev/null <<'NODE'
const [port, pid] = process.argv.slice(2);
fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
	.then((r) => r.json())
	.then((h) => process.exit(h?.handoff?.protocol === "quiesce-v1" && h.handoff.pid === Number(pid) ? 0 : 1))
	.catch(() => process.exit(1));
NODE
}

# Overlap handoff: the guard fences new admission, the old backend releases
# its listener and keeps streaming, and the replacement boots on the same port.
# A backend still listening at the timeout is drained and reaped instead.
quiesce_backend_for_deployment() {
	local old_start deadline_ms
	log "backend handoff mode=overlap; old_pid=${upstream_pid}"
	transaction_advance prepared quiescing || return 1
	guard_control fence "$upstream_generation" || return 1
	old_start="$(deployment_field previous.oldStartTime)" || return 1
	[[ "$(proc_start_time "$upstream_pid" /proc)" == "$old_start" ]] || return 1
	kill -USR2 "$upstream_pid" 2>/dev/null || true
	deadline_ms=$(($(epoch_ms) + RUNNER_QUIESCE_PORT_TIMEOUT_MS))
	until transaction_advance quiescing old_quiesced "{\"backendPort\":${UPSTREAM_PORT}}" 2>/dev/null; do
		if (($(epoch_ms) >= deadline_ms)); then
			log "backend still listens on ${UPSTREAM_PORT} after ${RUNNER_QUIESCE_PORT_TIMEOUT_MS}ms; falling back to drain"
			guard_control retire "$upstream_generation" || return 1
			stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"
			wait "$upstream_pid" 2>/dev/null || true
			transaction_advance quiescing old_reaped || return 1
			handoff_phase=old_reaped
			return 0
		fi
		sleep_ms 50
	done
	retiring_pid=$upstream_pid
	retiring_start=$old_start
	retiring_generation=$upstream_generation
	handoff_phase=old_quiesced
	log "backend quiesced; port ${UPSTREAM_PORT} released; retiring_pid=${retiring_pid}"
}

# Background: the guard retires the old generation (its requests finish, or
# are aborted at the guard grace), then the quiesced backend is stopped.
reap_retiring_backend() {
	trap 'kill "$control_pid" 2>/dev/null; exit 143' TERM
	if ! guard_control retire "$retiring_generation"; then
		log "guard retire unavailable; generation=${retiring_generation}; stopping retiring backend under its own drain"
	fi
	stop_backend_identity "retiring hov-router upstream" "$retiring_pid" "$retiring_start" "$UPSTREAM_STOP_BUDGET_MS"
}

start_retiring_reaper() {
	if [[ -z "$retiring_pid" || -n "$reaper_pid" ]]; then return 0; fi
	reap_retiring_backend &
	reaper_pid=$!
	log "retiring backend reaper started; retiring_pid=${retiring_pid}; generation=${retiring_generation}"
}

finish_retiring_reaper() {
	# A reaper that died early leaves its backend to this bounded stop.
	stop_backend_identity "retiring hov-router upstream" "$retiring_pid" "$retiring_start" "$UPSTREAM_STOP_BUDGET_MS"
	wait "$retiring_pid" 2>/dev/null || true
	log "retiring backend reaped; pid=${retiring_pid}; generation=${retiring_generation}; reaper_status=$1"
	retiring_pid=""
	retiring_start=""
	retiring_generation=""
	reaper_pid=""
}

# The transaction refuses to quiesce or drain while the previous handoff's
# backend is still retiring.
await_retiring_backend() {
	local status=0
	[[ -n "$retiring_pid" ]] || return 0
	start_retiring_reaper
	log "backend deployment waiting for the previous handoff's retiring backend; pid=${retiring_pid}"
	wait "$reaper_pid" || status=$?
	finish_retiring_reaper "$status"
}

begin_backend_deployment() {
 deployment_pid=""
 await_retiring_backend
 export HOV_ROUTER_DEPLOYMENT_ROLLBACK=0
 export HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID="$(deployment_field manifest.transactionId)"
 export HOV_ROUTER_MANAGED_CANDIDATE_NONCE="$(deployment_field manifest.candidateNonce)"
 guard_control prepare "$upstream_generation" || return 1
 if backend_quiesce_capable; then
  quiesce_backend_for_deployment || return 1
 else
  log "backend handoff mode=drain; old_pid=${upstream_pid}"
  transaction_advance prepared draining || return 1
  guard_control begin "$upstream_generation" || return 1
  [[ "$(proc_start_time "$upstream_pid" /proc)" == "$(deployment_field previous.oldStartTime)" ]] || return 1
  stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"
  wait "$upstream_pid" 2>/dev/null || true
  transaction_advance draining old_reaped || return 1
  handoff_phase=old_reaped
 fi
 upstream_pid=""
 if [[ -n "$watchdog_pid" ]]; then stop_owned_helper "$watchdog_pid" "RSS watchdog"; watchdog_pid=""; fi
 HOV_ROUTER_BIN="$(deployment_field manifest.candidateBinary)"
 export HOV_ROUTER_SOURCE_SHA="$(deployment_field manifest.candidateSourceSha)" HOV_ROUTER_GIT_SHA="$(deployment_field manifest.candidateSourceSha)"
 ((upstream_generation+=1));pending_replacement=1;pending_deployment=1
}
verify_and_commit_backend_deployment() {
 local start="$(proc_start_time "$upstream_pid" /proc)" waited=0
 guard_control verify "$upstream_generation" "$upstream_pid" "$start" || return 1
 transaction_advance candidate_started candidate_verified || return 1
 while ((waited<600 && !shutdown_requested)); do
  if "$NODE_BIN" - "$TRANSACTION_DIR" <<'NODE'
const fs=require("node:fs"),crypto=require("node:crypto");try{const d=process.argv[2],t=JSON.parse(fs.readFileSync(d+"/intent.json")),r=JSON.parse(fs.readFileSync(d+"/commit.json")),hash=crypto.createHash("sha256").update(fs.readFileSync(t.previous.pinPath)).digest("hex");if(r.transactionId!==t.manifest.transactionId||r.pinHash!==t.manifest.candidatePinHash||hash!==r.pinHash)process.exit(1);}catch{process.exit(1);}
NODE
  then transaction_advance candidate_verified committed; return 0; fi
  sleep_ms 100;((waited+=1))
 done
 return 1
}
recycle_upstream_with_persistent_guard() {
	log "memory recycle drain starting; ordering=guard-barrier,upstream; grace_ms=${GUARD_SHUTDOWN_GRACE_MS}; guard_listener=retained"
	guard_control begin "$upstream_generation" || return 1
	# The guard has fenced all old dispatches. Reap the sole DB owner before
	# allowing a replacement to bind the same upstream port.
	stop_child "hov-router upstream" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"
	wait "$upstream_pid" 2>/dev/null || true
	upstream_pid=""
	stop_owned_helper "$watchdog_pid" "RSS watchdog"
	watchdog_pid=""
	((upstream_generation += 1))
	pending_replacement=1
}

tunnel_is_required() {
	case "$AI_GATEWAY_TUNNEL_REQUIRED" in
		1 | true | TRUE | yes | YES) return 0 ;;
		*) return 1 ;;
	esac
}

classify_child_exit() {
	if ((shutdown_requested)); then
		child_exit_class="intentional"
	elif ((child_exit_status == 0)); then
		child_exit_class="clean"
	elif ((child_exit_status >= 128)); then
		child_exit_class="signal"
	else
		child_exit_class="failure"
	fi
}

child_name_for_pid() {
	local pid="$1"
	if [[ "$pid" == "$upstream_pid" ]]; then
		printf 'hov-router upstream'
	elif [[ "$pid" == "$guard_pid" ]]; then
		printf 'hov-router guard'
	elif [[ -n "$ai_gateway_tunnel_pid" && "$pid" == "$ai_gateway_tunnel_pid" ]]; then
		printf 'ai-gateway ssh tunnel'
	else
		printf 'unknown stack child'
	fi
}

# Record that a backend is about to be started, start it, and record which
# process it is. Called with stops held (hold_shutdown), so that the
# ownership record is never left between the two.
start_recorded_upstream() {
	local owner_status
	if ((transaction_enabled)); then
		# Open before the write: a runner that leaves while it is being made,
		# or a write that reached the disk and then failed, still has a
		# record to close (#859).
		owner_open=1
		owner_open_pid=""
		owner_open_start=""
		owner_spawn_begun=0
		owner_status=0
		"$NODE_BIN" "$TRANSACTION_MODULE" owner-spawning "$TRANSACTION_DIR" || owner_status=$?
		if ((owner_status != 0)); then
			if ((owner_status == OUT_OF_SPACE_EXIT_STATUS)); then start_out_of_space="the ownership record"; fi
			return 1
		fi
	fi
	if ((shutdown_held)); then
		# The stop came first. Nothing has been started, so the record
		# written above stands for no backend and can be closed.
		if ((transaction_enabled)); then close_unstarted_owner; fi
		return 1
	fi
	log "starting hov-router upstream on 127.0.0.1:${UPSTREAM_PORT}"
	# From here a backend may exist before the record names it.
	owner_spawn_begun=1
	HOME="$HOME" \
		USER="$USER" \
		HOV_ROUTER_HOST=127.0.0.1 \
		PORT="$UPSTREAM_PORT" \
		STORE_PAYLOADS=false \
		LOG_LEVEL="${LOG_LEVEL:-warn}" \
		HOV_ROUTER_RATE_LIMIT_BACKOFF_MAX_MS=120000 \
		HOV_ROUTER_GUARD_CORRELATION_SECRET="$guard_correlation_secret" \
		HOV_ROUTER_DEBUG_ANTHROPIC_BOUNDARY="${HOV_ROUTER_DEBUG_ANTHROPIC_BOUNDARY:-1}" \
		HOV_ROUTER_DEBUG_CODEX_STREAM="${HOV_ROUTER_DEBUG_CODEX_STREAM:-1}" \
		"$HOV_ROUTER_BIN" --serve --port "$UPSTREAM_PORT" &
	# The record's pid is noted in the same command as the backend's, which
	# narrows the moment at which cleanup could stop this backend while the
	# record's close does not know which one it was (#859).
	upstream_pid=$! owner_open_pid=$!
	if ((transaction_enabled)); then
		local candidate_start
		if ! candidate_start="$(proc_start_time "$upstream_pid" /proc)"; then
			if ((pending_deployment)); then transaction_advance "$handoff_phase" held '{"reason":"candidate_start_identity_unavailable"}' || true; fi
			log "backend start held: candidate_start_identity_unavailable"
			return 1
		fi
		owner_open_start="$candidate_start"
		owner_status=0
		"$NODE_BIN" "$TRANSACTION_MODULE" owner-started "$TRANSACTION_DIR" "$upstream_pid" "$candidate_start" || owner_status=$?
		if ((owner_status != 0)); then
			if ((owner_status == OUT_OF_SPACE_EXIT_STATUS)); then start_out_of_space="the ownership record"; fi
			return 1
		fi
		owner_open=0
		if ((pending_deployment)); then transaction_advance "$handoff_phase" candidate_started "{\"candidatePid\":$upstream_pid,\"candidateStartTime\":\"$candidate_start\"}" || return 1; fi
	fi
}

run_stack_once() {
	local control_base
	if ((transaction_enabled)) && [[ -z "$guard_pid" ]]; then
		local recovery worker_identity
		recovery="$("$NODE_BIN" "$TRANSACTION_MODULE" recover "$TRANSACTION_DIR")" || { log "cold startup held by transaction reconciliation"; fatal_startup=1; return 1; }
		worker_identity="$("$NODE_BIN" -e 'const r=JSON.parse(process.argv[1]);if(r.worker)process.stdout.write(r.worker.path+"\n"+r.worker.sourceSha)' "$recovery")" || return 1
		if [[ -n "$worker_identity" ]]; then
			HOV_ROUTER_WORKER_PATH="${worker_identity%%$'\n'*}"
			HOV_ROUTER_WORKER_SOURCE_SHA="${worker_identity#*$'\n'}"
			export HOV_ROUTER_WORKER_PATH HOV_ROUTER_WORKER_SOURCE_SHA
		fi
	fi
	fatal_startup=0
	child_exit_name=""
	child_exit_status=1
	child_exit_class="failure"
	stack_started_ms=0
	start_out_of_space=""

	if ! generate_guard_correlation_secret; then
		fatal_startup=1
		return 1
	fi

	if [[ -z "$guard_pid" ]] && ! start_ai_gateway_tunnel; then
		if tunnel_is_required; then
			# Preserve the operator-facing startup boundary while handing the
			# failure to the bounded supervisor instead of spinning a fatal loop.
			log "ai-gateway tunnel is required; exiting stack cycle"
			child_exit_name="ai-gateway ssh tunnel"
			child_exit_status=1
			child_exit_class="failure"
			return 1
		fi
		log "ai-gateway tunnel unavailable; continuing without last-resort fallback"
		# Optional startup failure is a degraded-but-usable path; do not let its
		# diagnostic identity mask a later upstream or guard failure in this cycle.
		child_exit_name=""
		child_exit_status=1
		child_exit_class="failure"
	fi

	if [[ -z "$guard_pid" && "$RUNNER_PERSISTENT_GUARD" == "1" ]]; then
		# The directory is made once and kept until this runner stops. A new
		# one for every cycle needed a free block at exactly the moment a full
		# disk had brought the stack down, and removing the old one first gave
		# that block to whatever else was writing (#827). Its sockets are
		# removed here; the listener writes its credential over the old one.
		if [[ -n "$control_dir" && ! -d "$control_dir" ]]; then control_dir=""; fi
		if [[ -n "$control_dir" ]]; then
			rm -f -- "$control_dir/control.sock" "$control_dir/deploy.sock"
		else
			control_base="$(control_dir_base)"
			if ! control_dir="$(mktemp -d "$control_base/hov-router-control.XXXXXX")"; then
				control_dir=""
				log "control directory could not be made under ${control_base}; nothing was started"
				if filesystem_out_of_space "$control_base"; then start_out_of_space="the control directory"; fi
				return 1
			fi
			chmod 700 "$control_dir"
		fi
		guard_control_secret="$(LC_ALL=C head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
		[[ "$guard_control_secret" =~ ^[A-Za-z0-9_-]{43}$ ]] || return 1
		upstream_generation=1
		pending_replacement=0
	fi
	# Every cycle, not only for a new directory: a kept directory can have
	# lost the file. A directory this fails in is kept, so the next try has
	# one thing less to find room for.
	if ((transaction_enabled)) && [[ -n "$control_dir" ]] && ! ensure_deploy_credential "$control_dir/deploy-credential"; then
		log "deploy credential file could not be made in ${control_dir}; no backend was started"
		if filesystem_out_of_space "$control_dir"; then start_out_of_space="the control directory"; fi
		return 1
	fi

	HOV_ROUTER_MANAGED_INGRESS_NONCE=${HOV_ROUTER_MANAGED_INGRESS_NONCE:-$(LC_ALL=C head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}
	if ((pending_deployment || pending_rollback)); then HOV_ROUTER_MANAGED_CANDIDATE_NONCE="$(deployment_field manifest.candidateNonce)"; else HOV_ROUTER_MANAGED_CANDIDATE_NONCE=$(LC_ALL=C head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'); fi
	export HOV_ROUTER_MANAGED_TIMING="${HOV_ROUTER_MANAGED_TIMING:-0}" HOV_ROUTER_MANAGED_INGRESS_NONCE HOV_ROUTER_MANAGED_CANDIDATE_NONCE
	export HOV_ROUTER_MANAGED_GENERATION="$upstream_generation"
	# A stop that lands in here is kept until the ownership record says what
	# was started: see hold_shutdown.
	local start_status=0
	hold_shutdown
	start_recorded_upstream || start_status=$?
	release_shutdown
	((start_status == 0)) || return 1
	if ! wait_for_url hov-router "http://127.0.0.1:${UPSTREAM_PORT}/health" "$upstream_pid"; then
		if [[ -z "$child_exit_name" ]]; then
			child_exit_name="hov-router upstream"
			child_exit_status=1
			child_exit_class="failure"
		fi
		# The backend leaves this status when its start found no space,
		# and for nothing else.
		if [[ "$child_exit_name" == "hov-router upstream" ]] && ((child_exit_status == OUT_OF_SPACE_EXIT_STATUS)); then
			start_out_of_space="the backend's start"
		fi
		return 1
	fi

	if [[ -n "$guard_pid" ]]; then
		if ((pending_deployment)) && ! verify_and_commit_backend_deployment; then log "candidate failed before committed handoff"; return 1; fi
		if ! guard_control attach "$upstream_generation" "$upstream_pid" "$(proc_start_time "$upstream_pid" /proc)"; then
			log "replacement generation verification failed; admission remains fenced"
			return 1
		fi
		pending_replacement=0
		if ((pending_deployment)); then transaction_advance committed attached; pending_deployment=0; unset HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID; fi
		if ((pending_rollback)); then pending_rollback=0; unset HOV_ROUTER_DEPLOYMENT_TRANSACTION_ID HOV_ROUTER_DEPLOYMENT_ROLLBACK; fi
		start_retiring_reaper
	else
	log "starting hov-router guard on 127.0.0.1:${GUARD_PORT} -> 127.0.0.1:${UPSTREAM_PORT}; failure_cleanup_budget_ms=${RUNNER_FAILURE_STOP_BUDGET_MS}; intentional_stop_budget_ms=${GUARD_STOP_BUDGET_MS}"
	local -a ingress_launcher=("$NODE_BIN" "$GUARD_SCRIPT")
	if [[ "${HOV_ROUTER_GUARD_MANAGED_WORKERS:-0}" == "1" ]]; then
		ingress_launcher=(setsid "$NODE_BIN" "$(dirname "$GUARD_SCRIPT")/hov-router-guard-owner.mjs")
	fi
	HOME="$HOME" \
		USER="$USER" \
		GUARD_HOST=127.0.0.1 \
		GUARD_PORT="$GUARD_PORT" \
		HOV_ROUTER_UPSTREAM="http://127.0.0.1:${UPSTREAM_PORT}" \
		GUARD_UPSTREAM_PID="${upstream_pid}" \
		GUARD_CONTROL_SOCKET="${control_dir:+$control_dir/control.sock}" \
		GUARD_CONTROL_SECRET="$guard_control_secret" \
		HOV_ROUTER_GUARD_CORRELATION_SECRET="$guard_correlation_secret" \
		GUARD_MAX_ACTIVE="$GUARD_EFFECTIVE_MAX_ACTIVE" \
		GUARD_MAX_QUEUE="${HOV_ROUTER_GUARD_MAX_QUEUE:-${GUARD_MAX_QUEUE:-500}}" \
		GUARD_MAX_RECOVERY_WAITS="$GUARD_MAX_RECOVERY_WAITS" \
		GUARD_TOTAL_DEADLINE_MS="$GUARD_TOTAL_DEADLINE_MS" \
		GUARD_RETRY_ATTEMPT_HEADROOM_MS="$GUARD_RETRY_ATTEMPT_HEADROOM_MS" \
		GUARD_MAX_RECOVERY_SLEEP_MS="$GUARD_MAX_RECOVERY_SLEEP_MS" \
		GUARD_MAX_ATTEMPTS=3 \
		GUARD_RETRY_JITTER_MS=2000 \
		GUARD_MAX_INSPECTION_BYTES=65536 \
		GUARD_SHUTDOWN_GRACE_MS="$GUARD_SHUTDOWN_GRACE_MS" \
		"${ingress_launcher[@]}" &
	guard_pid=$!
	if ! wait_for_url hov-router-guard "http://127.0.0.1:${GUARD_PORT}/_guard/health" "$guard_pid"; then
		if [[ -z "$child_exit_name" ]]; then
			child_exit_name="hov-router guard"
			child_exit_status=1
			child_exit_class="failure"
		fi
		return 1
	fi

	fi
	stack_started_ms="$(epoch_ms)"
	out_of_space_retry_count=0
	local upstream_identity=""
	if ((RUNNER_RSS_THRESHOLD_BYTES > 0)); then
		# Pin the watchdog's start-time identity before announcing readiness, so
		# nothing that acts on "ready" can race the baseline it is compared to.
		upstream_identity="$(proc_start_time "$upstream_pid")" || { log "cannot capture upstream proc start-time identity"; fatal_startup=1; return 1; }
	fi
	log "hov-router stack ready; upstream_pid=${upstream_pid} guard_pid=${guard_pid}"
	local -a child_pids=("$upstream_pid" "$guard_pid")
	if ((transaction_enabled)); then start_deployment_listener; child_pids+=("$deployment_pid"); fi
	# Use Bash's PID-reporting form for deterministic child classification and
	# include a required or optional tunnel when one is owned by this cycle.
	# Once a tunnel process is owned by this runner, supervise it regardless of
	# whether the tunnel was required. Optional startup may continue without a
	# tunnel, but a later death of a successfully-started optional tunnel must
	# restart the coherent stack rather than silently leaving stale topology.
	if [[ -n "$ai_gateway_tunnel_pid" ]]; then
		child_pids+=("$ai_gateway_tunnel_pid")
	fi
	if ((RUNNER_RSS_THRESHOLD_BYTES > 0)); then
		rss_watchdog "$upstream_pid" "$upstream_identity" "$stack_started_ms" &
		watchdog_pid=$!
		child_pids+=("$watchdog_pid")
	fi
	local exited_pid=""
	local -a waited_pids
	while :; do
		waited_pids=("${child_pids[@]}")
		if [[ -n "$reaper_pid" ]]; then waited_pids+=("$reaper_pid"); fi
		set +e
		wait -n -p exited_pid "${waited_pids[@]}"
		child_exit_status=$?
		set -e
		if [[ -z "$reaper_pid" || "$exited_pid" != "$reaper_pid" ]]; then break; fi
		# The previous handoff's backend is retired; the stack keeps running.
		finish_retiring_reaper "$child_exit_status"
	done
	if [[ -n "$deployment_pid" && "$exited_pid" == "$deployment_pid" && "$child_exit_status" == "67" ]]; then
		child_exit_name="backend deployment"; child_exit_class="deployment"
	elif [[ -n "$watchdog_pid" && "$exited_pid" == "$watchdog_pid" && "$child_exit_status" == "66" ]]; then
		child_exit_name="RSS watchdog"
		child_exit_class="memory-recycle"
	else
	child_exit_name="$(child_name_for_pid "$exited_pid")"
	classify_child_exit
	fi
	log "hov-router stack child exited; child=${child_exit_name}; status=${child_exit_status}; class=${child_exit_class}"
	if [[ "$child_exit_class" == "intentional" ]]; then
		return 0
	fi
	return 1
}

circuit_hold_enabled() {
	case "$RUNNER_CIRCUIT_HOLD" in
		1 | true | TRUE | yes | YES) [[ -z "${INVOCATION_ID:-}" ]] ;;
		0 | false | FALSE | no | NO) return 1 ;;
		auto | AUTO) return 1 ;;
		*) return 1 ;; # validation above makes this unreachable
	esac
}

circuit_open_exit_status() {
	case "$RUNNER_CIRCUIT_HOLD" in
		auto | AUTO) printf '%s\n' "$RUNNER_CIRCUIT_EXIT_STATUS" ;;
		1 | true | TRUE | yes | YES)
			if [[ -n "${INVOCATION_ID:-}" ]]; then
				printf '%s\n' "$RUNNER_CIRCUIT_EXIT_STATUS"
			else
				printf '1\n'
			fi
			;;
		*) printf '1\n' ;;
	esac
}

wait_for_operator() {
	# Explicit operator hold is intentionally opt-in. Production `auto` mode
	# exits through the service supervisor instead of leaving an active unit with
	# no stack children.
	while (( !shutdown_requested )); do
		sleep_ms 1000
	done
}

# Backoff before restart attempt $1, counted from 1: the base, doubled for
# each attempt after the first, never above the cap.
restart_backoff_ms() {
	local delay=$RUNNER_RESTART_BACKOFF_BASE_MS exponent=$(($1 - 1))
	while ((exponent > 0)); do
		if ((delay == 0)); then
			break
		fi
		if ((delay >= RUNNER_RESTART_BACKOFF_MAX_MS || delay > RUNNER_RESTART_BACKOFF_MAX_MS / 2)); then
			delay=$RUNNER_RESTART_BACKOFF_MAX_MS
			break
		fi
		delay=$((delay * 2))
		exponent=$((exponent - 1))
	done
	if ((delay > RUNNER_RESTART_BACKOFF_MAX_MS)); then
		delay=$RUNNER_RESTART_BACKOFF_MAX_MS
	fi
	printf '%s\n' "$delay"
}

schedule_restart() {
	local now delay
	# A start that failed because the disk is full is waited out, not counted
	# (#827). The evidence is the failed step's own: a status only an
	# out-of-space start leaves, or a directory that could not be made on a
	# filesystem with nothing left. It never applies once the stack was ready
	# in this cycle, or while a deployment or its rollback is under way; those
	# keep the bounded circuit below.
	if [[ -n "$start_out_of_space" ]] && ((stack_started_ms == 0 && !pending_deployment && !pending_rollback)); then
		((out_of_space_retry_count += 1))
		delay="$(restart_backoff_ms "$out_of_space_retry_count")"
		if ((delay == 0)); then
			delay=$OUT_OF_SPACE_MIN_WAIT_MS
		fi
		log "start failed for lack of disk space; waiting for space instead of opening the restart circuit; step=${start_out_of_space}; attempt=${out_of_space_retry_count}; backoff_ms=${delay}"
		sleep_ms "$delay"
		return 0
	fi
	now="$(epoch_ms)"
	if ((restart_window_started_ms == 0)); then
		restart_window_started_ms=$now
	elif ((now - restart_window_started_ms > RUNNER_RESTART_WINDOW_MS)); then
		restart_window_started_ms=$now
		restart_failure_count=0
	elif ((RUNNER_RESTART_STABLE_MS > 0 && stack_started_ms > 0 && now - stack_started_ms >= RUNNER_RESTART_STABLE_MS)); then
		restart_window_started_ms=$now
		restart_failure_count=0
	fi

	((restart_failure_count += 1))
	if ((restart_failure_count >= RUNNER_RESTART_MAX_FAILURES)); then
		if circuit_hold_enabled; then
			log "restart circuit open; supervisor paused until operator restart; child=${child_exit_name}; failures=${restart_failure_count}; cap=${RUNNER_RESTART_MAX_FAILURES}"
			wait_for_operator
			return 0
		fi
		local circuit_status
		circuit_status="$(circuit_open_exit_status)"
		log "restart circuit open; exiting for service supervisor; status=${circuit_status}; child=${child_exit_name}; failures=${restart_failure_count}; cap=${RUNNER_RESTART_MAX_FAILURES}"
		return "$circuit_status"
	fi

	delay="$(restart_backoff_ms "$restart_failure_count")"
	log "restarting stack via supervisor; child=${child_exit_name}; class=${child_exit_class}; failure_count=${restart_failure_count}; backoff_ms=${delay}"
	sleep_ms "$delay"
}

while :; do
	if run_stack_once; then
		stop_stack_children
		# The only successful run_stack_once result is an intentional runner
		# shutdown. A child exiting zero is returned as a supervised failure below
		# so it cannot bypass the bounded restart circuit.
		exit 143
	fi

	if [[ "$child_exit_class" == "deployment" ]]; then
		if begin_backend_deployment; then continue; fi
		log "backend deployment failed; dispatch held for operator recovery"; wait_for_operator; exit 70
	fi
	if ((pending_deployment)); then
		stop_child "failed candidate" "$upstream_pid" "$UPSTREAM_STOP_BUDGET_MS"; wait "${upstream_pid:-0}" 2>/dev/null || true; upstream_pid=""
		phase="$(deployment_field phase)"
		if transaction_advance "$phase" rolled_back; then
			HOV_ROUTER_BIN="$(deployment_field previous.binary)"; export HOV_ROUTER_SOURCE_SHA="$(deployment_field previous.backendSourceSha)" HOV_ROUTER_GIT_SHA="$(deployment_field previous.backendSourceSha)" HOV_ROUTER_DEPLOYMENT_ROLLBACK=1
			pending_deployment=0;pending_rollback=1;continue
		fi
		log "backend deployment recovery held; pin or ownership ambiguity"; wait_for_operator; exit 70
	fi
	if [[ "$child_exit_class" == "memory-recycle" ]]; then
		if ((transaction_enabled)); then
			# Serialize mutable lifecycle intent: after the daemon is reaped it
			# cannot accept a stale-generation manifest during an RSS handoff.
			stop_child "backend deployment listener" "$deployment_pid" 5000
			wait "${deployment_pid:-0}" 2>/dev/null || true
			deployment_pid=""
			if [[ -f "$TRANSACTION_DIR/intent.json" && "$(deployment_field manifest.kind 2>/dev/null || true)" == "worker" ]]; then
				if ! GUARD_CONTROL_SECRET="$guard_control_secret" "$NODE_BIN" "$TRANSACTION_MODULE" worker-reconcile "$TRANSACTION_DIR"; then
					log "RSS recycle held by unresolved worker transaction"; wait_for_operator; exit 70
				fi
			fi
			if [[ -f "$TRANSACTION_DIR/intent.json" && "$(deployment_field phase)" == "prepared" ]]; then
				if [[ "$(deployment_field manifest.expectedGeneration)" == "$upstream_generation" ]] && begin_backend_deployment; then
					log "prepared deployment superseded RSS recycle after listener retirement"
					continue
				fi
				log "RSS recycle held by incompatible prepared transaction"; wait_for_operator; exit 70
			fi
		fi
		now_ms="$(epoch_ms)"
		if ((rss_recycle_window_started_ms == 0 || now_ms - rss_recycle_window_started_ms >= RUNNER_RSS_RECYCLE_WINDOW_MS)); then
			rss_recycle_window_started_ms=$now_ms; rss_recycle_count=0
		fi
		if { [[ "$RUNNER_PERSISTENT_GUARD" == "1" ]] && recycle_upstream_with_persistent_guard; } || { [[ "$RUNNER_PERSISTENT_GUARD" == "0" ]] && stop_stack_for_memory_recycle; }; then
			((rss_recycle_count += 1)); rss_last_recycle_ms=$now_ms
			log "restarting stack after memory recycle; recycle_count=${rss_recycle_count}; no_failure_backoff=true"
			continue
		fi
	fi
	if [[ "$child_exit_name" == "hov-router upstream" ]] && ((child_exit_status == RETIRED_NAME_EXIT_STATUS)); then
		# The backend found a retired name. A restart reads the same names, so
		# stop for the operator instead of spending the restart circuit.
		log "hov-router upstream refused a retired name; exiting for the operator; status=${RETIRED_NAME_EXIT_STATUS}"
		stop_stack_children "$RUNNER_FAILURE_STOP_BUDGET_MS"
		close_reaped_owner
		exit "$RETIRED_NAME_EXIT_STATUS"
	fi
	if ((pending_replacement)) && [[ -n "$guard_pid" ]] && kill -0 "$guard_pid" 2>/dev/null; then
		stop_child "failed replacement upstream" "$upstream_pid" "$RUNNER_FAILURE_STOP_BUDGET_MS"
		wait "${upstream_pid:-0}" 2>/dev/null || true
		upstream_pid=""
		close_reaped_owner
		log "replacement failed; guard remains available with bounded admission"
		if schedule_restart; then continue; else replacement_status=$?; fi
		# Exhausting the existing circuit is terminal; ordinary cleanup/systemd
		# owns recovery. Never leave an active unit with no viable upstream.
		stop_stack_children "$RUNNER_FAILURE_STOP_BUDGET_MS"
		exit "$replacement_status"
	fi
	stop_stack_children "$RUNNER_FAILURE_STOP_BUDGET_MS"
	close_reaped_owner
	if ((shutdown_requested)); then
		exit 143
	fi
	if ((fatal_startup)); then
		exit "$child_exit_status"
	fi
	if schedule_restart; then
		:
	else
		schedule_status=$?
		exit "$schedule_status"
	fi
	if ((shutdown_requested)); then
		exit 143
	fi
done
