#!/usr/bin/env bash

# Helpers for deploy-hov-router.sh. File rendering and validation stay deterministic;
# the one pre-restart activation helper isolates its sudo/systemd mutation so the
# exact reload, effective-policy check, and no-restart rollback can be mocked.

# A deploy runs from the detached snapshot of refs/remotes/origin/main that the
# invoked script created (step 0 of deploy-hov-router.sh). Accept only that commit:
# detached, at the SHA the bootstrap named, which must still be the freshly
# fetched origin/main tip.
validate_main_deploy_source() {
	if [[ "$#" -ne 4 ]]; then
		echo "validate_main_deploy_source requires: checkout-ref HEAD-SHA origin-main-SHA bootstrap-SHA" >&2
		return 2
	fi

	local checkout_ref="$1" head_sha="$2" origin_main_sha="$3" bootstrap_sha="$4"
	if [[ ! "$head_sha" =~ ^[0-9a-f]{40}$ || ! "$origin_main_sha" =~ ^[0-9a-f]{40}$ || ! "$bootstrap_sha" =~ ^[0-9a-f]{40}$ ]]; then
		echo "validate_main_deploy_source requires full lowercase Git SHAs" >&2
		return 2
	fi

	if [[ -n "$checkout_ref" ]]; then
		echo "refusing to deploy: the deploy snapshot is on $checkout_ref; it must be a detached snapshot of refs/remotes/origin/main" >&2
		return 1
	fi
	if [[ "$head_sha" != "$bootstrap_sha" ]]; then
		echo "refusing to deploy: the deploy snapshot is at ${head_sha:0:12}, not at the bootstrap-named ${bootstrap_sha:0:12}" >&2
		return 1
	fi
	if [[ "$bootstrap_sha" != "$origin_main_sha" ]]; then
		echo "refusing to deploy: refs/remotes/origin/main moved from ${bootstrap_sha:0:12} to ${origin_main_sha:0:12} after this deploy started; run it again" >&2
		return 1
	fi

	echo "OK: ${head_sha:0:12} is a detached snapshot of refs/remotes/origin/main."
}

# Digest of the migration sources. The runner records the digest its backend was
# started with, and refuses a backend-only handoff to a different one: two builds
# would share a database only one of them knows. judge_schema decides when that
# is safe.
deploy_schema_digest() {
	if [[ "$#" -ne 1 || ! -d "$1" ]]; then
		echo "deploy_schema_digest requires: source-root" >&2
		return 2
	fi
	node - "$1" <<'NODE'
const fs=require("node:fs"),crypto=require("node:crypto"),root=process.argv[2],h=crypto.createHash("sha256");for(const p of ["packages/database/src/migrations.ts"]){let b;try{b=fs.readFileSync(root+"/"+p);}catch(error){process.stderr.write("schema digest input "+p+" is unreadable in "+root+" ("+(error?.code??"error")+")\n");process.exit(1);}h.update(p+"\0"+b.length+"\0");h.update(b);}process.stdout.write(h.digest("hex"));
NODE
}

# Whether the running build can share its database with source-root's. Prints the
# schema digest the deploy carries; then, when a running build is recorded,
# `shared` or `replaced` and why. A database the upgrade only adds to is shared,
# and keeps the running digest. A test that could not run counts as replaced.
# It judges every deploy, not only one that edits migrations.ts: the statements
# in there are partly built from other files and packages.
judge_schema() {
	if [[ "$#" -ne 2 || ! -d "$1" ]]; then
		echo "judge_schema requires: source-root runtime" >&2
		return 2
	fi
	local target note status=0
	local -a live=()
	target="$(deploy_schema_digest "$1")" || return "$?"
	readarray -t live < <(node - "$2" 2>/dev/null <<'NODE'
const r=JSON.parse(require("node:fs").readFileSync(process.argv[2],"utf8"));
if(/^[0-9a-f]{64}$/.test(r.schemaDigest)&&/^[0-9a-f]{40}$/.test(r.backendSourceSha)&&Number.isSafeInteger(r.oldPid))
  for(const value of [r.schemaDigest,r.backendSourceSha,r.oldPid])console.log(value);
NODE
	)
	if [[ "${#live[@]}" -ne 3 ]]; then
		printf '%s\n' "$target"
		return 0
	fi
	note="$(bun "$1/scripts/hov-router-schema-check.ts" "$1" "${live[1]}" "${live[2]}")" || status=$?
	if ((status == 0)); then
		printf '%s\nshared\n%s\n' "${live[0]}" "$note"
	else
		printf '%s\nreplaced\n%s\n' "$target" "${note:-could not test the upgrade}"
	fi
}

create_verified_source_snapshot() {
	if [[ "$#" -ne 3 ]]; then
		echo "create_verified_source_snapshot requires: repository snapshot-path HEAD-SHA" >&2
		return 2
	fi

	local repository="$1" snapshot_path="$2" head_sha="$3"
	local snapshot_head snapshot_ref
	if [[ ! -d "$repository" || ! "$head_sha" =~ ^[0-9a-f]{40}$ ]]; then
		echo "create_verified_source_snapshot requires a Git repository and full lowercase HEAD SHA" >&2
		return 2
	fi
	if [[ -e "$snapshot_path" ]]; then
		echo "refusing to create verified source snapshot over existing path $snapshot_path" >&2
		return 2
	fi

	git -C "$repository" worktree add --detach --quiet "$snapshot_path" "$head_sha" \
		|| return 1
	snapshot_head="$(git -C "$snapshot_path" rev-parse HEAD 2>/dev/null || true)"
	snapshot_ref="$(git -C "$snapshot_path" symbolic-ref -q HEAD 2>/dev/null || true)"
	if [[ "$snapshot_head" != "$head_sha" || -n "$snapshot_ref" ]]; then
		echo "verified source snapshot did not resolve to detached $head_sha" >&2
		git -C "$repository" worktree remove --force "$snapshot_path" 2>/dev/null || true
		return 1
	fi
}

remove_verified_source_snapshot() {
	if [[ "$#" -ne 2 ]]; then
		echo "remove_verified_source_snapshot requires: repository snapshot-path" >&2
		return 2
	fi

	local repository="$1" snapshot_path="$2" registered_path
	if [[ ! -d "$repository" || -z "$snapshot_path" ]]; then
		echo "remove_verified_source_snapshot requires a Git repository and snapshot path" >&2
		return 2
	fi
	registered_path="$(
		git -C "$repository" worktree list --porcelain 2>/dev/null \
			| awk -v target="$snapshot_path" '$0 == "worktree " target { print target; exit }'
	)"
	if [[ -z "$registered_path" ]]; then
		if [[ -e "$snapshot_path" ]]; then
			echo "refusing to remove unregistered source snapshot path $snapshot_path" >&2
			return 1
		fi
		return 0
	fi

	git -C "$repository" worktree remove --force "$registered_path"
}

# The deploy lock is an flock on a file that every deploy truncates as it opens
# it, so a losing deploy cannot read anything stored there. The deploy that wins
# the lock records itself in a file beside it instead: its pid, start time, the
# SHA it ships and the checkout it was started from. The record is read only
# when flock refuses, so one a crashed deploy left behind does no harm, and the
# next deploy to take the lock replaces it.
write_deploy_lock_holder() {
	if [[ "$#" -ne 4 ]]; then
		echo "write_deploy_lock_holder requires: record-path sha caller-ref caller-dir" >&2
		return 2
	fi
	local record="$1" sha="$2" caller_ref="${3//$'\n'/ }" caller_dir="${4//$'\n'/ }" started tmp
	started="$(date -u +%Y-%m-%dT%H:%M:%SZ)" || return 1
	tmp="$(mktemp "${record}.XXXXXX")" || return 1
	if ! printf 'pid=%s\nstarted=%s\nsha=%s\ncaller=%s\ncaller_dir=%s\nsession=%s\n' \
		"$$" "$started" "$sha" "$caller_ref" "$caller_dir" "${CLAUDE_CODE_SESSION_ID:--}" >"$tmp" \
		|| ! mv -f "$tmp" "$record"; then
		rm -f "$tmp"
		return 1
	fi
}

# Print the deployed backend's route-profile line from its /health JSON, and warn
# on stderr when a profiles file was not loaded or has no fallback copy (#960).
# Since #971 the lanes live in the database (source=database, with the stored
# revision) and are edited live through /api/route-profiles, with no deploy.
# A profiles file is read only until the first start imports it; after that it
# shows as ignored=file. Never fails the deploy.
report_route_profiles() {
	local report
	report="$(node - "$1" <<'NODE'
const p = JSON.parse(process.argv[2]).routeProfiles;
if (!p) { console.log("not reported by this build"); process.exit(0); }
const parts = [`source=${p.source}`, `status=${p.status}`, `count=${p.count}`];
if (p.sha256) parts.push(`sha256=${p.sha256}`);
if (p.fallbackReady !== undefined) parts.push(`fallback=${p.fallbackReady ? "ready" : "MISSING"}`);
if (p.revision !== undefined) parts.push(`revision=${p.revision}`);
if (p.ignored) parts.push(`ignored=${p.ignored}`);
console.log(parts.join(" "));
NODE
)" || report="unreadable"
	echo "route profiles: $report"
	if [[ "$report" == *"status=last_good"* ]]; then
		echo "WARNING: the route profiles file was NOT loaded; the backend serves its last good copy. The reason is in the backend log (journalctl -u hov-router.service). Fix the file and deploy again." >&2
	elif [[ "$report" == *"fallback=MISSING"* ]]; then
		echo "WARNING: the backend could not save a last-good copy of the route profiles, so a later broken edit has nothing to fall back to. See the backend log." >&2
	fi
	return 0
}

describe_deploy_lock_holder() {
	if [[ "$#" -ne 1 ]]; then
		echo "describe_deploy_lock_holder requires: record-path" >&2
		return 2
	fi
	local record="$1" pid
	if [[ ! -s "$record" ]]; then
		echo "  no holder record at $record (the holder may not have written it yet)"
		return 0
	fi
	sed 's/^/  /' "$record"
	pid="$(sed -n 's/^pid=//p' "$record" | head -n 1)"
	if [[ "$pid" =~ ^[0-9]+$ ]] && ! kill -0 "$pid" 2>/dev/null; then
		echo "  pid $pid is not running, so this record is from an earlier deploy and the holder has not written its own yet"
	fi
}

# Release 8.0.0 renamed the unit 7.x used, ccflare-stack.service, to
# hov-router.service. A host still on the old unit moves once with
# scripts/hov-router-cutover.sh. A deploy over it would fail on a pin that does
# not exist yet, or start a second router beside the one still serving. Prints
# the reason and succeeds when the host is in that state. The state argument is
# `systemctl is-active` output, or empty where systemd is not consulted.
legacy_unit_host_reason() {
	if [[ "$#" -ne 3 ]]; then
		echo "legacy_unit_host_reason requires: legacy-unit-file pin legacy-unit-state" >&2
		return 2
	fi
	local legacy_unit_file="$1" pin="$2" legacy_state="$3"
	case "$legacy_state" in
		active | activating | reloading | refreshing | deactivating)
			printf '%s is %s' "${legacy_unit_file##*/}" "$legacy_state"
			return 0
			;;
	esac
	if [[ -e "$legacy_unit_file" && ! -e "$pin" ]]; then
		printf '%s is installed and %s does not exist yet' "${legacy_unit_file##*/}" "$pin"
		return 0
	fi
	return 1
}

validate_deploy_owned_systemd_pin() {
	if [[ "$#" -ne 1 || ! -f "$1" ]]; then
		echo "validate_deploy_owned_systemd_pin requires an existing systemd drop-in" >&2
		return 2
	fi

	local input="$1"
	local managed_begin="# BEGIN hov-router managed deployment"
	local managed_end="# END hov-router managed deployment"
	awk \
		-v input="$input" \
		-v begin="$managed_begin" \
		-v end="$managed_end" '
		function guidance() {
			print "Migrate operator policy to a later drop-in such as /etc/systemd/system/hov-router.service.d/90-operator-policy.conf, then leave 50-pinned-build.conf deploy-owned." > "/dev/stderr"
		}
		function fail(message) {
			print message > "/dev/stderr"
			guidance()
			failed = 1
			exit 1
		}
		$0 == begin {
			if (managed || blocks > 0) {
				fail("refusing to deploy: " input " has invalid managed marker structure at line " NR ".")
			}
			managed = 1
			blocks += 1
			next
		}
		$0 == end {
			if (!managed) {
				fail("refusing to deploy: " input " has invalid managed marker structure at line " NR ".")
			}
			managed = 0
			next
		}
		!managed && $0 !~ /^[[:space:]]*([#;].*)?$/ {
			fail("refusing to deploy: " input " contains unmanaged systemd configuration outside \047" begin "\047 and \047" end "\047 (line " NR ": " $0 ").")
		}
		END {
			if (!failed && managed) {
				fail("refusing to deploy: " input " has invalid managed marker structure: missing \047" end "\047.")
			}
		}
	' "$input"
}

preserve_unmanaged_systemd_environment() {
	if [[ "$#" -ne 1 || ! -f "$1" ]]; then
		echo "preserve_unmanaged_systemd_environment requires an existing systemd drop-in" >&2
		return 2
	fi

	# Preserve unowned assignments from mixed Environment= directives one token at
	# a time. Keeping their original token spelling retains systemd's quoting and
	# embedded-space semantics while replacing only the explicit deployment keys.
	node - "$1" <<'NODE'
const fs = require("node:fs");
const input = process.argv[2];
const managedBegin = "# BEGIN hov-router managed deployment";
const managedEnd = "# END hov-router managed deployment";
const deployOwned = new Set([
  "HOV_ROUTER_BIN",
  "HOV_ROUTER_DISTRIBUTION",
  "HOV_ROUTER_PRODUCER",
  "HOV_ROUTER_ARTIFACT_MODE",
  "HOV_ROUTER_GIT_SHA",
  "HOV_ROUTER_GIT_REF",
  "HOV_ROUTER_SOURCE_SHA", "HOV_ROUTER_SCHEMA_DIGEST", "HOV_ROUTER_PIN_PATH", "HOV_ROUTER_MANAGED_TIMING", "GUARD_ACCEPTED_CAP_MS",
  "HOV_ROUTER_GUARD_MANAGED_WORKERS", "HOV_ROUTER_WORKER_PATH", "HOV_ROUTER_WORKER_SOURCE_SHA",
  "HOV_ROUTER_SOURCE_REF",
  "HOV_ROUTER_UPDATE_CHANNEL",
  "HOV_ROUTER_VERSION",
  "HOV_ROUTER_BUILD_DATE",
  "HOV_ROUTER_CHECKOUT_SHA",
  "HOV_ROUTER_EVENT_SHA",
  "HOV_ROUTER_TAG_SHA",
  "HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES",
  "HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE",
  "GUARD_SCRIPT",
  "GUARD_SOURCE_ID",
  "GUARD_POLICY_ID",
  "GUARD_SHA256",
  "GUARD_POLICY_SHA256",
  "GUARD_MAX_REQUEST_BODY_BYTES",
  "GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES",
  "GUARD_TOTAL_DEADLINE_MS",
  "GUARD_RETRY_ATTEMPT_HEADROOM_MS",
  "GUARD_MAX_RECOVERY_SLEEP_MS",
  "GUARD_MAX_RECOVERY_WAITS",
  "GUARD_SHUTDOWN_GRACE_MS",
  "RUNNER_SHA256",
  "RUNNER_FAILURE_STOP_BUDGET_MS",
  "RUNNER_RSS_THRESHOLD_BYTES",
  "RUNNER_RSS_POLL_INTERVAL_MS",
  "RUNNER_RSS_MIN_UPTIME_MS",
  "RUNNER_RSS_CONSECUTIVE_SAMPLES",
  "RUNNER_RSS_RECYCLE_COOLDOWN_MS",
  "RUNNER_RSS_MAX_RECYCLES",
  "RUNNER_RSS_RECYCLE_WINDOW_MS",
]);

const decodeEscape = (input, index) => {
  const escape = input[index + 1];
  if (escape === undefined) throw new Error("invalid escape: trailing backslash");
  const singleCharacterEscapes = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    '"': '"',
    "'": "'",
    s: " ",
  };
  if (Object.hasOwn(singleCharacterEscapes, escape)) {
    return { next: index + 2, value: singleCharacterEscapes[escape] };
  }
  if (/^[0-7]$/.test(escape)) {
    const encoded = input.slice(index + 1, index + 4);
    if (!/^[0-7]{3}$/.test(encoded)) {
      throw new Error("invalid escape: octal escape requires three digits");
    }
    return { next: index + 4, value: String.fromCodePoint(Number.parseInt(encoded, 8)) };
  }

  const fixedWidthEscape = (width, label) => {
    const encoded = input.slice(index + 2, index + 2 + width);
    if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(encoded)) {
      throw new Error(`invalid escape: \\${label} requires ${width} hexadecimal digits`);
    }
    const codePoint = Number.parseInt(encoded, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      throw new Error(`invalid escape: \\${label}${encoded} is not a Unicode scalar value`);
    }
    return { next: index + 2 + width, value: String.fromCodePoint(codePoint) };
  };
  if (escape === "x") return fixedWidthEscape(2, "x");
  if (escape === "u") return fixedWidthEscape(4, "u");
  if (escape === "U") return fixedWidthEscape(8, "U");
  throw new Error(`invalid escape: \\${escape}`);
};

const splitWords = (input) => {
  const words = [];
  let value = "";
  let rawStart = -1;
  let quote = null;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (rawStart === -1 && /\s/.test(char)) continue;
    if (rawStart === -1) rawStart = index;
    if (char === "\\") {
      const decoded = decodeEscape(input, index);
      value += decoded.value;
      index = decoded.next - 1;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      else value += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      words.push({ raw: input.slice(rawStart, index), value });
      rawStart = -1;
      value = "";
    } else {
      value += char;
    }
  }
  if (quote !== null) throw new Error("unterminated quote");
  if (rawStart !== -1) words.push({ raw: input.slice(rawStart), value });
  return words;
};

let text;
try {
  text = fs.readFileSync(input, "utf8");
  const logicalLines = [];
  let continued = "";
  for (const physical of text.split(/\r?\n/)) {
    if (continued.length > 0 && /^[\t ]*[#;]/.test(physical)) continue;
    const current = continued + physical;
    let slashCount = 0;
    for (let index = current.length - 1; index >= 0 && current[index] === "\\"; index -= 1) {
      slashCount += 1;
    }
    if (slashCount % 2 === 1) {
      continued = current.slice(0, -1) + " ";
      continue;
    }
    logicalLines.push(current);
    continued = "";
  }
  if (continued.length > 0) logicalLines.push(continued);

  let insideManagedBlock = false;
  let section = "";
  // systemd accumulates Environment= assignments in order within [Service]. An
  // empty directive clears the accumulated list and a repeated name replaces its
  // earlier value. Keep the final raw token and its directive to retain both
  // quoting and mixed-directive rendering.
  const effective = new Map();
  const preservedDirectives = [];
  for (const line of logicalLines) {
    if (line === managedBegin) {
      insideManagedBlock = true;
      section = "";
      continue;
    }
    if (line === managedEnd) {
      insideManagedBlock = false;
      section = "";
      continue;
    }
    if (!insideManagedBlock) continue;
    const trimmed = line.trim();
    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      section = sectionMatch[1];
      continue;
    }
    if (section !== "Service") continue;
    const assignment = line.match(/^\s*Environment\s*=(.*)$/);
    if (!assignment) continue;
    const tokens = splitWords(assignment[1]);
    if (
      assignment[1].trim().length === 0 ||
      (tokens.length === 1 && tokens[0].value === "")
    ) {
      effective.clear();
      continue;
    }
    const directive = [];
    for (const token of tokens) {
      const equals = token.value.indexOf("=");
      if (equals <= 0) continue;
      const name = token.value.slice(0, equals);
      if (deployOwned.has(name)) continue;
      const preserved = { name, raw: token.raw };
      directive.push(preserved);
      effective.set(name, preserved);
    }
    if (directive.length > 0) preservedDirectives.push(directive);
  }
  for (const directive of preservedDirectives) {
    const finalTokens = directive
      .filter((token) => effective.get(token.name) === token)
      .map((token) => token.raw);
    if (finalTokens.length > 0) {
      process.stdout.write(`Environment=${finalTokens.join(" ")}\n`);
    }
  }
} catch (error) {
  console.error("invalid systemd Environment directive: " + error.message);
  process.exit(2);
}
NODE
}

render_systemd_pin() {
	if [[ "$#" -ne 8 && "$#" -ne 10 ]]; then
		echo "render_systemd_pin requires: input output binary runner guard source-id policy-id guard-policy-script" >&2
		return 2
	fi

	local input="$1" output="$2" binary="$3" runner="$4"
	local guard_script="$5" source_id="$6" policy_id="$7" guard_policy_script="$8"
	local backend_source_id="${9:-$6}" schema_digest="${10:-}" accepted_cap_ms
	accepted_cap_ms="$(configured_systemd_environment_value "$input" GUARD_ACCEPTED_CAP_MS 2>/dev/null || printf 1470000)"
	if [[ ! "$accepted_cap_ms" =~ ^[1-9][0-9]{0,6}$ ]] || ((accepted_cap_ms > 1470000)); then echo "invalid accepted request cap" >&2; return 2; fi
	local deadline_ms=600000 retry_attempt_headroom_ms=30000 max_recovery_sleep_ms=120000 shutdown_grace_ms=600000 max_recovery_waits=12
	local kill_mode=mixed stop_timeout=720s
	local restart=on-failure restart_sec=5s restart_prevent_exit_status="143 78"
	local start_limit_interval=300s start_limit_burst=5
	local runtime_directory=hov-router runtime_directory_mode=0700
	local managed_begin="# BEGIN hov-router managed deployment"
	local managed_end="# END hov-router managed deployment"

	# This drop-in is a deploy-owned identity document. Operator policy belongs
	# in a later drop-in, where systemd can merge it explicitly without leaving
	# stale artifact identity or ExecStart lines beside this managed block.
	validate_deploy_owned_systemd_pin "$input" || return "$?"

	# Digests are computed at render time from the staged files (guard,
	# policy, runner) so the pin itself records the identity of what it
	# points at, alongside the existing GUARD_SOURCE_ID. This requires those
	# three paths to already be real, existing files when this function runs
	# — true in the real deploy flow, where they are staged before the pin is
	# rendered.
	local guard_sha256 guard_policy_sha256 runner_sha256 preserved_environment_lines
	guard_sha256="$(sha256_file "$guard_script")" || return 2
	guard_policy_sha256="$(sha256_file "$guard_policy_script")" || return 2
	runner_sha256="$(sha256_file "$runner")" || return 2

	# Preserve unrelated service environment entries. The renderer owns its
	# explicit HOV_ROUTER_/GUARD_/RUNNER_ identity and policy keys, but a mixed
	# Environment= directive must retain each unowned assignment.
	preserved_environment_lines="$(preserve_unmanaged_systemd_environment "$input")" \
		|| return "$?"

	{
		printf '%s\n' "$managed_begin"
		printf '%s\n' "[Unit]"
		printf 'StartLimitIntervalSec=%s\n' "$start_limit_interval"
		printf 'StartLimitBurst=%s\n' "$start_limit_burst"
		printf '%s\n' "[Service]"
		if [[ -n "$preserved_environment_lines" ]]; then
			printf '%s\n' "$preserved_environment_lines"
		fi
		printf 'Environment=%s\n' "HOV_ROUTER_BIN=$binary"
		if [[ -n "$schema_digest" ]]; then
			printf 'Environment=%s\n' "HOV_ROUTER_SCHEMA_DIGEST=$schema_digest"
			printf '%s\n' "Environment=HOV_ROUTER_PIN_PATH=/etc/systemd/system/hov-router.service.d/50-pinned-build.conf"
		fi
		printf 'Environment=%s\n' "GUARD_ACCEPTED_CAP_MS=$accepted_cap_ms"
		printf '%s\n' "Environment=HOV_ROUTER_MANAGED_TIMING=1"
		printf '%s\n' "Environment=HOV_ROUTER_GUARD_MANAGED_WORKERS=1"
		printf 'Environment=%s\n' "HOV_ROUTER_WORKER_PATH=$(dirname "$guard_script")/hov-router-guard-worker.mjs"
		printf 'Environment=%s\n' "HOV_ROUTER_WORKER_SOURCE_SHA=$source_id"
		# A production source deployment is an exact, non-actionable identity.
		# Keep redundant fields adjacent so stale or conflicting pins fail closed.
		printf '%s\n' "Environment=HOV_ROUTER_DISTRIBUTION=v1:startupbros-managed-source"
		printf '%s\n' "Environment=HOV_ROUTER_PRODUCER=startupbros"
		printf '%s\n' "Environment=HOV_ROUTER_ARTIFACT_MODE=managed-source"
		printf 'Environment=%s\n' "HOV_ROUTER_GIT_SHA=$backend_source_id"
		printf '%s\n' "Environment=HOV_ROUTER_GIT_REF=refs/heads/main"
		printf 'Environment=%s\n' "HOV_ROUTER_SOURCE_SHA=$backend_source_id"
		printf '%s\n' "Environment=HOV_ROUTER_SOURCE_REF=refs/heads/main"
		printf 'Environment=%s\n' "GUARD_SCRIPT=$guard_script"
		printf 'Environment=%s\n' "GUARD_SOURCE_ID=$source_id"
		printf 'Environment=%s\n' "GUARD_POLICY_ID=$policy_id"
		printf 'Environment=%s\n' "GUARD_SHA256=$guard_sha256"
		printf 'Environment=%s\n' "GUARD_POLICY_SHA256=$guard_policy_sha256"
		printf 'Environment=%s\n' "RUNNER_SHA256=$runner_sha256"
		printf '%s\n' "Environment=GUARD_MAX_REQUEST_BODY_BYTES=33554432"
		printf '%s\n' "Environment=GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=268435456"
		# This is the Bun process's weighted-work admission policy. It is
		# deliberately independent of the Node guard's encoded-buffer policy.
		# The worst-case single reservation is capped at 8x the 32 MiB request
		# ceiling (256 MiB), so this 1 GiB pin admits four concurrent
		# worst-case requests rather than only ever admitting one.
		printf '%s\n' "Environment=HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=1073741824"
		printf '%s\n' "Environment=HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=500"
		printf 'Environment=%s\n' "GUARD_TOTAL_DEADLINE_MS=$deadline_ms"
		printf 'Environment=%s\n' "GUARD_RETRY_ATTEMPT_HEADROOM_MS=$retry_attempt_headroom_ms"
		printf 'Environment=%s\n' "GUARD_MAX_RECOVERY_SLEEP_MS=$max_recovery_sleep_ms"
		printf 'Environment=%s\n' "GUARD_MAX_RECOVERY_WAITS=$max_recovery_waits"
		printf 'Environment=%s\n' "GUARD_SHUTDOWN_GRACE_MS=$shutdown_grace_ms"
		printf '%s\n' "Environment=RUNNER_FAILURE_STOP_BUDGET_MS=30000"
		printf '%s\n' "Environment=RUNNER_RSS_THRESHOLD_BYTES=4294967296"
		printf '%s\n' "Environment=RUNNER_RSS_POLL_INTERVAL_MS=60000"
		printf '%s\n' "Environment=RUNNER_RSS_MIN_UPTIME_MS=1800000"
		printf '%s\n' "Environment=RUNNER_RSS_CONSECUTIVE_SAMPLES=5"
		printf '%s\n' "Environment=RUNNER_RSS_RECYCLE_COOLDOWN_MS=3600000"
		printf '%s\n' "Environment=RUNNER_RSS_MAX_RECYCLES=8"
		printf '%s\n' "Environment=RUNNER_RSS_RECYCLE_WINDOW_MS=86400000"
		printf 'KillMode=%s\n' "$kill_mode"
		printf 'TimeoutStopSec=%s\n' "$stop_timeout"
		printf 'Restart=%s\n' "$restart"
		printf 'RestartSec=%s\n' "$restart_sec"
		printf 'RestartPreventExitStatus=%s\n' "$restart_prevent_exit_status"
		# The runner keeps its control directory here: two sockets and the
		# deploy credential. /run is not on the disk, so a runner started
		# while the disk is full can still make them (#827). systemd makes the
		# directory for the unit's user before each start, names it in
		# RUNTIME_DIRECTORY and removes it at each stop. A runner that is not
		# given one uses TMPDIR, as every runner did before.
		printf 'RuntimeDirectory=%s\n' "$runtime_directory"
		printf 'RuntimeDirectoryMode=%s\n' "$runtime_directory_mode"
		# Two descriptors: the guard's public and Tailscale listeners, which it
		# hands over with systemd-notify. systemd keeps them while the unit
		# restarts, so new connections wait for the next guard instead of being
		# refused (#1101), and drops them on a stop or when a pin without these
		# lines is loaded. The sender is not the main process, hence all. The
		# Tailscale socket's path is in the runtime directory, so that stays too.
		printf '%s\n' "RuntimeDirectoryPreserve=restart"
		printf '%s\n' "NotifyAccess=all"
		printf '%s\n' "FileDescriptorStoreMax=2"
		printf '%s\n' "ExecStart="
		printf 'ExecStart=%s\n' "$runner"
		printf '%s\n' "$managed_end"
	} >"$output"
}

# Point a rendered pin at a worker built from another commit than its guard.
set_pin_worker() {
	node - "$1" "$2" "$3" <<'NODE'
const fs=require("node:fs"),[p,worker,source]=process.argv.slice(2);let t=fs.readFileSync(p,"utf8");t=t.replace(/^Environment=HOV_ROUTER_WORKER_PATH=.*$/m,"Environment=HOV_ROUTER_WORKER_PATH="+worker).replace(/^Environment=HOV_ROUTER_WORKER_SOURCE_SHA=.*$/m,"Environment=HOV_ROUTER_WORKER_SOURCE_SHA="+source);fs.writeFileSync(p,t);
NODE
}

# Whether this copy of the deploy scripts still writes the unit that is
# installed: render it again from the values the pin names and compare bytes. An
# edit to the scripts then changes nothing the running guard or runner was given.
renders_installed_pin() {
	if [[ "$#" -ne 2 || ! -f "$1" ]]; then
		echo "renders_installed_pin requires: pin policy-id" >&2
		return 2
	fi
	local rendered status=1
	local -a now=()
	readarray -t now < <(node - "$1" 2>/dev/null <<'NODE'
const text=require("node:fs").readFileSync(process.argv[2],"utf8");
const one=(pattern)=>{const found=[...text.matchAll(pattern)];if(found.length!==1)throw Error("ambiguous pin");return found[0][1];};
const env=(key)=>one(new RegExp("^Environment="+key+"=(.+)$","gm"));
console.log([env("HOV_ROUTER_BIN"),one(/^ExecStart=(.+)$/gm),env("GUARD_SCRIPT"),env("GUARD_SOURCE_ID"),env("HOV_ROUTER_SOURCE_SHA"),env("HOV_ROUTER_SCHEMA_DIGEST"),env("HOV_ROUTER_WORKER_PATH"),env("HOV_ROUTER_WORKER_SOURCE_SHA")].join("\n"));
NODE
	)
	[[ "${#now[@]}" -eq 8 ]] || return 1
	rendered="$(mktemp)" || return 1
	if render_systemd_pin "$1" "$rendered" "${now[0]}" "${now[1]}" "${now[2]}" "${now[3]}" "$2" \
		"$(dirname "${now[2]}")/hov-router-guard-policy.mjs" "${now[4]}" "${now[5]}" 2>/dev/null \
		&& set_pin_worker "$rendered" "${now[6]}" "${now[7]}" \
		&& cmp -s "$rendered" "$1"; then
		status=0
	fi
	rm -f "$rendered"
	return "$status"
}

replace_systemd_pin_if_snapshot_current() {
	if [[ "$#" -ne 4 || ! -f "$1" || ! -f "$2" || ! -f "$3" ]]; then
		echo "replace_systemd_pin_if_snapshot_current requires: pin backup rendered staged" >&2
		return 2
	fi

	local pin="$1" backup="$2" rendered="$3" staged="$4"
	if ! sudo cp --preserve=all "$backup" "$staged" \
		|| ! sudo tee "$staged" <"$rendered" >/dev/null; then
		echo "ERROR: failed to stage the rendered systemd pin" >&2
		sudo rm -f "$staged" 2>/dev/null || true
		return 1
	fi

	# The deploy lock serializes deployers, not operators. Treat the backup as
	# a compare-and-swap snapshot: if the live file changed while artifacts
	# were being rendered/staged, preserve that edit instead of overwriting it.
	# Keep this comparison directly adjacent to the atomic rename so there is
	# no intervening deployment work in the check/use window.
	if ! sudo cmp -s "$pin" "$backup"; then
		echo "ERROR: $pin changed after the deployment snapshot was captured; preserving the concurrent operator edit" >&2
		sudo rm -f "$staged" 2>/dev/null || true
		return 1
	fi
	# Arm rollback before the rename: if the shell is interrupted while mv is
	# in flight, the exit trap must treat the live pin as potentially replaced.
	PIN_ROLLBACK_ARMED=1
	if ! sudo mv -f "$staged" "$pin"; then
		echo "ERROR: failed to atomically install the rendered systemd pin" >&2
		sudo rm -f "$staged" 2>/dev/null || true
		return 1
	fi
}

_configured_systemd_value() {
	if [[ "$#" -ne 3 || ! -f "$1" ]]; then
		return 2
	fi
	node - "$1" "$2" "$3" <<'NODE'
const fs = require("node:fs");
const [file, kind, key] = process.argv.slice(2);
if (!["environment", "directive"].includes(kind)) process.exit(2);
if (kind === "environment" && !/^[A-Z_][A-Z0-9_]*$/.test(key)) process.exit(2);
if (kind === "directive" && !/^[A-Za-z][A-Za-z0-9]*$/.test(key)) process.exit(2);

let text;
try {
	text = fs.readFileSync(file, "utf8");
} catch {
	process.exit(2);
}

const logicalLines = [];
let continued = "";
for (const physical of text.split(/\r?\n/)) {
	if (continued.length > 0 && /^[\t ]*[#;]/.test(physical)) continue;
	const current = continued + physical;
	let slashCount = 0;
	for (let i = current.length - 1; i >= 0 && current[i] === "\\"; i -= 1) {
		slashCount += 1;
	}
	if (slashCount % 2 === 1) {
		continued = current.slice(0, -1) + " ";
		continue;
	}
	logicalLines.push(current);
	continued = "";
}
if (continued.length > 0) logicalLines.push(continued);

const decodeEscape = (input, index) => {
	const escape = input[index + 1];
	if (escape === undefined) throw new Error("invalid escape: trailing backslash");
	const singleCharacterEscapes = {
		a: "\x07",
		b: "\b",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "\t",
		v: "\v",
		"\\": "\\",
		'"': '"',
		"'": "'",
		s: " ",
	};
	if (Object.hasOwn(singleCharacterEscapes, escape)) {
		return { next: index + 2, value: singleCharacterEscapes[escape] };
	}
	if (/^[0-7]$/.test(escape)) {
		const encoded = input.slice(index + 1, index + 4);
		if (!/^[0-7]{3}$/.test(encoded)) {
			throw new Error("invalid escape: octal escape requires three digits");
		}
		return { next: index + 4, value: String.fromCodePoint(Number.parseInt(encoded, 8)) };
	}

	const fixedWidthEscape = (width, label) => {
		const encoded = input.slice(index + 2, index + 2 + width);
		if (!new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(encoded)) {
			throw new Error(`invalid escape: \\${label} requires ${width} hexadecimal digits`);
		}
		const codePoint = Number.parseInt(encoded, 16);
		if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
			throw new Error(`invalid escape: \\${label}${encoded} is not a Unicode scalar value`);
		}
		return { next: index + 2 + width, value: String.fromCodePoint(codePoint) };
	};
	if (escape === "x") return fixedWidthEscape(2, "x");
	if (escape === "u") return fixedWidthEscape(4, "u");
	if (escape === "U") return fixedWidthEscape(8, "U");
	throw new Error(`invalid escape: \\${escape}`);
};

const splitWords = (input) => {
	const words = [];
	let word = "";
	let quote = null;
	let started = false;
	for (let i = 0; i < input.length; i += 1) {
		const char = input[i];
		if (char === "\\") {
			const decoded = decodeEscape(input, i);
			word += decoded.value;
			i = decoded.next - 1;
			started = true;
			continue;
		}
		if (quote !== null) {
			if (char === quote) quote = null;
			else word += char;
			started = true;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
		} else if (/\s/.test(char)) {
			if (started) {
				words.push(word);
				word = "";
				started = false;
			}
		} else {
			word += char;
			started = true;
		}
	}
	if (quote !== null) throw new Error("unterminated quote");
	if (started) words.push(word);
	return words;
};

let section = "";
const environment = new Map();
let directiveFound = false;
let directiveValue = "";
try {
	for (const line of logicalLines) {
		const trimmed = line.trim();
		if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) {
			continue;
		}
		const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
		if (sectionMatch) {
			section = sectionMatch[1];
			continue;
		}
		if (section !== "Service") continue;
		const assignment = line.match(/^\s*([A-Za-z][A-Za-z0-9]*)\s*=(.*)$/);
		if (!assignment) continue;
		const [, name, raw] = assignment;
		if (kind === "environment" && name === "Environment") {
			const items = splitWords(raw);
			if (raw.trim().length === 0 || (items.length === 1 && items[0] === "")) {
				environment.clear();
				continue;
			}
			for (const item of items) {
				const equals = item.indexOf("=");
				if (equals <= 0) continue;
				const name = item.slice(0, equals);
				if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
				environment.set(name, item.slice(equals + 1));
			}
		} else if (kind === "directive" && name === key) {
			directiveValue = splitWords(raw).join(" ");
			directiveFound = true;
		}
	}
} catch (error) {
	console.error("invalid systemd drop-in syntax: " + error.message);
	process.exit(2);
}

if (kind === "environment") {
	if (!environment.has(key)) process.exit(1);
	process.stdout.write(environment.get(key) + "\n");
} else {
	if (!directiveFound) process.exit(1);
	process.stdout.write(directiveValue + "\n");
}
NODE
}

configured_systemd_environment_value() {
	if [[ "$#" -ne 2 ]]; then
		echo "configured_systemd_environment_value requires: existing-pin ENV_NAME" >&2
		return 2
	fi
	_configured_systemd_value "$1" environment "$2"
}

configured_systemd_directive_value() {
	if [[ "$#" -ne 2 ]]; then
		echo "configured_systemd_directive_value requires: existing-pin DirectiveName" >&2
		return 2
	fi
	_configured_systemd_value "$1" directive "$2"
}

systemd_duration_to_microseconds() {
	if [[ "$#" -ne 1 || -z "$1" ]]; then
		return 1
	fi
	local parsed usec
	parsed="$(LC_ALL=C systemd-analyze timespan -- "$1" 2>/dev/null)" || return 1
	usec="$(printf '%s\n' "$parsed" | awk 'NR == 2 { print $2 }')"
	if [[ ! "$usec" =~ ^[0-9]{1,16}$ ]]; then
		return 1
	fi
	printf '%s\n' "$usec"
}

systemd_duration_to_milliseconds() {
	local usec
	usec="$(systemd_duration_to_microseconds "$1")" || return 1
	printf '%s\n' "$((usec / 1000))"
}

validate_guard_timing_values() {
	if [[ "$#" -ne 6 ]]; then
		echo "validate_guard_timing_values requires: deadline headroom recovery-silence grace recovery-waits label" >&2
		return 2
	fi
	local deadline_ms="$1" retry_attempt_headroom_ms="$2" max_recovery_sleep_ms="$3"
	local shutdown_grace_ms="$4" max_recovery_waits="$5" label="$6" value
	for value in "$deadline_ms" "$shutdown_grace_ms"; do
		if [[ ! "$value" =~ ^[1-9][0-9]{0,9}$ ]] \
			|| ((value < 600000 || value > 2147483647)); then
			echo "unsafe ${label}guard timing value ${value}; expected 600000..2147483647ms" >&2
			return 1
		fi
	done
	if [[ ! "$retry_attempt_headroom_ms" =~ ^[1-9][0-9]{0,9}$ ]] \
		|| ((retry_attempt_headroom_ms >= deadline_ms)); then
		echo "unsafe ${label}retry-attempt headroom ${retry_attempt_headroom_ms}ms" >&2
		return 1
	fi
	if [[ ! "$max_recovery_sleep_ms" =~ ^[1-9][0-9]{0,9}$ ]] \
		|| ((max_recovery_sleep_ms > 120000)) \
		|| ((max_recovery_sleep_ms > deadline_ms - retry_attempt_headroom_ms)); then
		echo "unsafe ${label}max recovery silence ${max_recovery_sleep_ms}ms; expected 1..120000ms within deadline headroom" >&2
		return 1
	fi
	if [[ ! "$max_recovery_waits" =~ ^[1-9][0-9]{0,6}$ ]] \
		|| ((max_recovery_waits > 1000000)); then
		echo "unsafe ${label}max recovery waits ${max_recovery_waits}; expected 1..1000000" >&2
		return 1
	fi
	if ((shutdown_grace_ms < deadline_ms)); then
		echo "unsafe ${label}shutdown grace ${shutdown_grace_ms}ms; expected at least deadline ${deadline_ms}ms" >&2
		return 1
	fi
}

validate_guard_body_policy_values() {
	if [[ "$#" -ne 3 ]]; then
		echo "validate_guard_body_policy_values requires: request-limit aggregate-limit label" >&2
		return 2
	fi
	local request_limit="$1" aggregate_limit="$2" label="$3"
	if [[ ! "$request_limit" =~ ^[0-9]{1,9}$ ]] \
		|| ((request_limit < 1024 || request_limit > 33554432)); then
		echo "unsafe ${label}GUARD_MAX_REQUEST_BODY_BYTES=${request_limit}; expected integer 1024..33554432" >&2
		return 1
	fi
	if [[ ! "$aggregate_limit" =~ ^[0-9]{1,9}$ ]] \
		|| ((aggregate_limit > 268435456)); then
		echo "unsafe ${label}GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=${aggregate_limit}; expected integer at most 268435456" >&2
		return 1
	fi
	if ((aggregate_limit < 2 * request_limit)); then
		echo "unsafe ${label}GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES=${aggregate_limit}; expected at least twice GUARD_MAX_REQUEST_BODY_BYTES=${request_limit}" >&2
		return 1
	fi
}

validate_bun_body_admission_policy_values() {
	if [[ "$#" -ne 3 ]]; then
		echo "validate_bun_body_admission_policy_values requires: budget queue label" >&2
		return 2
	fi
	local budget="$1" queue="$2" label="$3"
	if [[ ! "$budget" =~ ^[0-9]{1,10}$ ]] \
		|| ((budget < 268435456 || budget > 1073741824)); then
		echo "unsafe ${label}HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES=${budget}; expected integer 268435456..1073741824" >&2
		return 1
	fi
	if [[ ! "$queue" =~ ^[0-9]{1,4}$ ]] || ((queue > 5000)); then
		echo "unsafe ${label}HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE=${queue}; expected integer 0..5000" >&2
		return 1
	fi
}

emit_deployment_timing() {
	if [[ "$#" -ne 10 ]]; then return 2; fi
	printf 'guard_total_deadline_ms=%s\n' "$1"
	printf 'guard_retry_attempt_headroom_ms=%s\n' "$2"
	printf 'guard_max_recovery_sleep_ms=%s\n' "$3"
	printf 'guard_shutdown_grace_ms=%s\n' "$4"
	printf 'guard_max_recovery_waits=%s\n' "$5"
	printf 'stop_timeout_ms=%s\n' "$6"
	printf 'guard_max_request_body_bytes=%s\n' "$7"
	printf 'guard_max_buffered_request_body_bytes=%s\n' "$8"
	printf 'body_admission_budget_bytes=%s\n' "$9"
	printf 'body_admission_queue_limit=%s\n' "${10}"
}

deployment_timing_value() {
	if [[ "$#" -ne 2 || ! "$2" =~ ^[a-z_]+$ ]]; then return 2; fi
	printf '%s\n' "$1" | awk -F= -v key="$2" '
		$1 == key { value = substr($0, length(key) + 2); count += 1 }
		END { if (count != 1 || value == "") exit 1; print value }
	'
}

validate_production_rss_policy_values() {
	if [[ "$#" -ne 8 ]]; then return 2; fi
	local label="$8"
	local -a values=("$1" "$2" "$3" "$4" "$5" "$6" "$7")
	local -a expected=(4294967296 60000 1800000 5 3600000 8 86400000)
	local index
	for index in "${!values[@]}"; do
		if [[ "${values[$index]}" != "${expected[$index]}" ]]; then
			echo "unsafe ${label}runner RSS recycle policy; expected exact managed production tuple" >&2
			return 1
		fi
	done
}

validate_deployment_timing() {
	if [[ "$#" -ne 1 || ! -f "$1" ]]; then
		echo "validate_deployment_timing requires one existing systemd pin" >&2
		return 2
	fi

	local pin="$1" deadline_ms retry_attempt_headroom_ms max_recovery_sleep_ms shutdown_grace_ms max_recovery_waits max_request_body_bytes max_buffered_request_body_bytes body_admission_budget_bytes body_admission_queue_limit kill_mode stop_timeout
	local rss_threshold rss_poll rss_min_uptime rss_samples rss_cooldown rss_max_recycles rss_window
	local stop_timeout_usec stop_timeout_ms minimum_stop_timeout_usec
	body_admission_budget_bytes="$(
		configured_systemd_environment_value "$pin" HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES
	)" || {
		echo "systemd pin is missing HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES" >&2
		return 1
	}
	body_admission_queue_limit="$(
		configured_systemd_environment_value "$pin" HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE
	)" || {
		echo "systemd pin is missing HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE" >&2
		return 1
	}
	validate_bun_body_admission_policy_values \
		"$body_admission_budget_bytes" \
		"$body_admission_queue_limit" \
		"" || return 1
	max_request_body_bytes="$(
		configured_systemd_environment_value "$pin" GUARD_MAX_REQUEST_BODY_BYTES
	)" || {
		echo "systemd pin is missing GUARD_MAX_REQUEST_BODY_BYTES" >&2
		return 1
	}
	max_buffered_request_body_bytes="$(
		configured_systemd_environment_value "$pin" GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES
	)" || {
		echo "systemd pin is missing GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES" >&2
		return 1
	}
	validate_guard_body_policy_values \
		"$max_request_body_bytes" \
		"$max_buffered_request_body_bytes" \
		"" || return 1
	for rss_entry in \
		"rss_threshold:RUNNER_RSS_THRESHOLD_BYTES" \
		"rss_poll:RUNNER_RSS_POLL_INTERVAL_MS" \
		"rss_min_uptime:RUNNER_RSS_MIN_UPTIME_MS" \
		"rss_samples:RUNNER_RSS_CONSECUTIVE_SAMPLES" \
		"rss_cooldown:RUNNER_RSS_RECYCLE_COOLDOWN_MS" \
		"rss_max_recycles:RUNNER_RSS_MAX_RECYCLES" \
		"rss_window:RUNNER_RSS_RECYCLE_WINDOW_MS"; do
		local_name="${rss_entry%%:*}"; env_name="${rss_entry#*:}"
		value="$(configured_systemd_environment_value "$pin" "$env_name")" || { echo "systemd pin is missing $env_name" >&2; return 1; }
		printf -v "$local_name" '%s' "$value"
	done
	validate_production_rss_policy_values "$rss_threshold" "$rss_poll" "$rss_min_uptime" "$rss_samples" "$rss_cooldown" "$rss_max_recycles" "$rss_window" "" || return 1
	deadline_ms="$(
		configured_systemd_environment_value "$pin" GUARD_TOTAL_DEADLINE_MS
	)" || {
		echo "systemd pin is missing GUARD_TOTAL_DEADLINE_MS" >&2
		return 1
	}
	retry_attempt_headroom_ms="$(
		configured_systemd_environment_value "$pin" GUARD_RETRY_ATTEMPT_HEADROOM_MS
	)" || {
		echo "systemd pin is missing GUARD_RETRY_ATTEMPT_HEADROOM_MS" >&2
		return 1
	}
	max_recovery_sleep_ms="$(
		configured_systemd_environment_value "$pin" GUARD_MAX_RECOVERY_SLEEP_MS
	)" || {
		echo "systemd pin is missing GUARD_MAX_RECOVERY_SLEEP_MS" >&2
		return 1
	}
	max_recovery_waits="$(
		configured_systemd_environment_value "$pin" GUARD_MAX_RECOVERY_WAITS
	)" || {
		echo "systemd pin is missing GUARD_MAX_RECOVERY_WAITS" >&2
		return 1
	}
	shutdown_grace_ms="$(
		configured_systemd_environment_value "$pin" GUARD_SHUTDOWN_GRACE_MS
	)" || {
		echo "systemd pin is missing GUARD_SHUTDOWN_GRACE_MS" >&2
		return 1
	}
	kill_mode="$(configured_systemd_directive_value "$pin" KillMode)" || {
		echo "systemd pin is missing KillMode" >&2
		return 1
	}
	stop_timeout="$(configured_systemd_directive_value "$pin" TimeoutStopSec)" || {
		echo "systemd pin is missing TimeoutStopSec" >&2
		return 1
	}

	validate_guard_timing_values \
		"$deadline_ms" \
		"$retry_attempt_headroom_ms" \
		"$max_recovery_sleep_ms" \
		"$shutdown_grace_ms" \
		"$max_recovery_waits" \
		"" || return 1
	if [[ "$kill_mode" != "mixed" ]]; then
		echo "unsafe KillMode=${kill_mode}; expected mixed" >&2
		return 1
	fi
	stop_timeout_usec="$(systemd_duration_to_microseconds "$stop_timeout")" || {
		echo "unsupported TimeoutStopSec=${stop_timeout}" >&2
		return 1
	}
	local app_drain_ms cushion_ms stop_reserve_ms accepted_cap_ms
 app_drain_ms="$(configured_systemd_environment_value "$pin" HOV_ROUTER_SERVER_DRAIN_MS 2>/dev/null || printf 60000)"
 cushion_ms="$(configured_systemd_environment_value "$pin" GUARD_SHUTDOWN_CUSHION_MS 2>/dev/null || printf 5000)"
 accepted_cap_ms="$(configured_systemd_environment_value "$pin" GUARD_ACCEPTED_CAP_MS 2>/dev/null || printf 1470000)"
 if [[ ! "$app_drain_ms" =~ ^(0|[1-9][0-9]{0,9})$ || ! "$cushion_ms" =~ ^(0|[1-9][0-9]{0,4})$ || ! "$accepted_cap_ms" =~ ^[1-9][0-9]{0,6}$ ]] || ((app_drain_ms > 2147403647 || cushion_ms > 60000 || accepted_cap_ms > 1470000)); then echo "invalid retirement or accepted timing policy" >&2; return 1; fi
 stop_reserve_ms=$((app_drain_ms + 20000 + cushion_ms + 5000))
 ((stop_reserve_ms < 120000)) && stop_reserve_ms=120000
 minimum_stop_timeout_usec=$(((shutdown_grace_ms + stop_reserve_ms) * 1000))
	if ((stop_timeout_usec < minimum_stop_timeout_usec)); then
		echo "unsafe TimeoutStopSec=${stop_timeout}; expected at least ${minimum_stop_timeout_usec}us" >&2
		return 1
	fi
	stop_timeout_ms=$((stop_timeout_usec / 1000))

	emit_deployment_timing \
		"$deadline_ms" \
		"$retry_attempt_headroom_ms" \
		"$max_recovery_sleep_ms" \
		"$shutdown_grace_ms" \
		"$max_recovery_waits" \
		"$stop_timeout_ms" \
		"$max_request_body_bytes" \
		"$max_buffered_request_body_bytes" \
		"$body_admission_budget_bytes" \
		"$body_admission_queue_limit"
}

systemd_environment_text_value() {
	if [[ "$#" -ne 2 || ! "$2" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
		return 2
	fi
	_systemd_environment_lookup "$1" "$2"
}

# Keep the single-key interface for deploy callers. For a batch, emit only
# requested assignments, NUL-delimited so quoted spaces and newlines survive.
_systemd_environment_lookup() {
	node - "$@" <<'NODE'
const [input, ...keys] = process.argv.slice(2);
const words = [];
let word = "";
let quote = null;
let started = false;
for (let i = 0; i < input.length; i += 1) {
	const char = input[i];
	if (quote !== null) {
		if (char === quote) {
			quote = null;
		} else if (char === "\\" && quote === '"' && i + 1 < input.length) {
			word += input[++i];
		} else {
			word += char;
		}
		started = true;
	} else if (char === "'" || char === '"') {
		quote = char;
		started = true;
	} else if (/\s/.test(char)) {
		if (started) {
			words.push(word);
			word = "";
			started = false;
		}
	} else if (char === "\\" && i + 1 < input.length) {
		word += input[++i];
		started = true;
	} else {
		word += char;
		started = true;
	}
}
if (quote !== null) process.exit(2);
if (started) words.push(word);
const values = new Map();
for (const item of words) {
	const equals = item.indexOf("=");
	values.set(item.slice(0, equals), item.slice(equals + 1));
}
if (keys.length === 1) {
	if (!values.has(keys[0])) process.exit(1);
	process.stdout.write(values.get(keys[0]));
} else {
	for (const key of keys) {
		if (values.has(key)) process.stdout.write(`${key}=${values.get(key)}\0`);
	}
}
NODE
}

validate_effective_systemd_policy() {
	if [[ "$#" -ne 1 ]]; then
		echo "validate_effective_systemd_policy requires: service" >&2
		return 2
	fi
	local service="$1"
	local kill_mode stop_timeout restart restart_sec restart_prevent_exit_status
	local start_limit_interval start_limit_burst effective_environment effective_deadline_ms
	local effective_retry_attempt_headroom_ms effective_max_recovery_sleep_ms effective_shutdown_grace_ms effective_max_recovery_waits effective_failure_stop_budget_ms
	local effective_max_request_body_bytes effective_max_buffered_request_body_bytes effective_body_admission_budget_bytes effective_body_admission_queue_limit
	local stop_timeout_usec restart_sec_usec start_limit_interval_usec stop_timeout_ms
	local minimum_stop_timeout_usec
	local minimum_start_limit_interval_usec=300000000 minimum_restart_sec_usec=5000000
	local rss_threshold rss_poll rss_min_uptime rss_samples rss_cooldown rss_max_recycles rss_window rss_present=0

	kill_mode="$(systemctl show "$service" --property=KillMode --value)" || return 1
	stop_timeout="$(systemctl show "$service" --property=TimeoutStopUSec --value)" || return 1
	restart="$(systemctl show "$service" --property=Restart --value)" || return 1
	restart_sec="$(systemctl show "$service" --property=RestartUSec --value)" || return 1
	restart_prevent_exit_status="$(systemctl show "$service" --property=RestartPreventExitStatus --value)" || return 1
	start_limit_interval="$(systemctl show "$service" --property=StartLimitIntervalUSec --value)" || return 1
	start_limit_burst="$(systemctl show "$service" --property=StartLimitBurst --value)" || return 1

	effective_environment="$(systemctl show "$service" --property=Environment --value)" || return 1
	local -A policy=()
	local field rss_entry local_name env_name
	while IFS= read -r -d '' field; do
		policy[${field%%=*}]="${field#*=}"
	done < <(_systemd_environment_lookup "$effective_environment" \
		RUNNER_RSS_THRESHOLD_BYTES RUNNER_RSS_POLL_INTERVAL_MS RUNNER_RSS_MIN_UPTIME_MS \
		RUNNER_RSS_CONSECUTIVE_SAMPLES RUNNER_RSS_RECYCLE_COOLDOWN_MS RUNNER_RSS_MAX_RECYCLES RUNNER_RSS_RECYCLE_WINDOW_MS \
		HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE \
		GUARD_MAX_REQUEST_BODY_BYTES GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES GUARD_TOTAL_DEADLINE_MS \
		GUARD_RETRY_ATTEMPT_HEADROOM_MS GUARD_MAX_RECOVERY_SLEEP_MS GUARD_MAX_RECOVERY_WAITS \
		GUARD_SHUTDOWN_GRACE_MS RUNNER_FAILURE_STOP_BUDGET_MS HOV_ROUTER_SERVER_DRAIN_MS \
		GUARD_SHUTDOWN_CUSHION_MS GUARD_ACCEPTED_CAP_MS)
	# Reject partial output if the parser failed, even after the last required key.
	wait "$!" || { echo "could not parse effective systemd environment" >&2; return 1; }
	for rss_entry in \
		"rss_threshold:RUNNER_RSS_THRESHOLD_BYTES" \
		"rss_poll:RUNNER_RSS_POLL_INTERVAL_MS" \
		"rss_min_uptime:RUNNER_RSS_MIN_UPTIME_MS" \
		"rss_samples:RUNNER_RSS_CONSECUTIVE_SAMPLES" \
		"rss_cooldown:RUNNER_RSS_RECYCLE_COOLDOWN_MS" \
		"rss_max_recycles:RUNNER_RSS_MAX_RECYCLES" \
		"rss_window:RUNNER_RSS_RECYCLE_WINDOW_MS"; do
		local_name="${rss_entry%%:*}"; env_name="${rss_entry#*:}"
		if [[ ${policy[$env_name]+set} ]]; then
			printf -v "$local_name" '%s' "${policy[$env_name]}"; ((rss_present += 1))
		fi
	done
	if ((rss_present != 7)); then
		echo "effective systemd environment has a partial runner RSS recycle tuple" >&2
		return 1
	else
		validate_production_rss_policy_values "$rss_threshold" "$rss_poll" "$rss_min_uptime" "$rss_samples" "$rss_cooldown" "$rss_max_recycles" "$rss_window" "effective " || return 1
	fi
	effective_body_admission_budget_bytes="${policy[HOV_ROUTER_MAX_BUFFERED_REQUEST_BODY_BYTES]-}"
	effective_body_admission_queue_limit="${policy[HOV_ROUTER_MAX_BODY_ADMISSION_QUEUE]-}"
	if [[ -z "$effective_body_admission_budget_bytes" || -z "$effective_body_admission_queue_limit" ]]; then
		echo "effective systemd environment is missing a HOV_ROUTER body-admission setting" >&2
		return 1
	else
		validate_bun_body_admission_policy_values \
			"$effective_body_admission_budget_bytes" \
			"$effective_body_admission_queue_limit" \
			"effective " || return 1
	fi
	effective_max_request_body_bytes="${policy[GUARD_MAX_REQUEST_BODY_BYTES]-}"
	effective_max_buffered_request_body_bytes="${policy[GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES]-}"
	if [[ -z "$effective_max_request_body_bytes" ]]; then
		echo "effective systemd environment is missing GUARD_MAX_REQUEST_BODY_BYTES" >&2
		return 1
	elif [[ -z "$effective_max_buffered_request_body_bytes" ]]; then
		echo "effective systemd environment is missing GUARD_MAX_BUFFERED_REQUEST_BODY_BYTES" >&2
		return 1
	else
		validate_guard_body_policy_values \
			"$effective_max_request_body_bytes" \
			"$effective_max_buffered_request_body_bytes" \
			"effective " || return 1
	fi
	for env_name in GUARD_TOTAL_DEADLINE_MS GUARD_RETRY_ATTEMPT_HEADROOM_MS \
		GUARD_MAX_RECOVERY_SLEEP_MS GUARD_MAX_RECOVERY_WAITS GUARD_SHUTDOWN_GRACE_MS RUNNER_FAILURE_STOP_BUDGET_MS; do
		if [[ ! ${policy[$env_name]+set} ]]; then
			echo "effective systemd environment is missing $env_name" >&2
			return 1
		fi
	done
	effective_deadline_ms="${policy[GUARD_TOTAL_DEADLINE_MS]}"
	effective_retry_attempt_headroom_ms="${policy[GUARD_RETRY_ATTEMPT_HEADROOM_MS]}"
	effective_max_recovery_sleep_ms="${policy[GUARD_MAX_RECOVERY_SLEEP_MS]}"
	effective_max_recovery_waits="${policy[GUARD_MAX_RECOVERY_WAITS]}"
	effective_shutdown_grace_ms="${policy[GUARD_SHUTDOWN_GRACE_MS]}"
	effective_failure_stop_budget_ms="${policy[RUNNER_FAILURE_STOP_BUDGET_MS]}"
	if [[ ! "$effective_failure_stop_budget_ms" =~ ^[1-9][0-9]{0,5}$ ]] \
		|| ((effective_failure_stop_budget_ms > 120000)); then
		echo "unsafe effective RUNNER_FAILURE_STOP_BUDGET_MS=${effective_failure_stop_budget_ms}; expected 1..120000ms" >&2
		return 1
	fi

	if [[ "$kill_mode" != "mixed" ]]; then
		echo "effective KillMode=${kill_mode}; expected mixed" >&2
		return 1
	fi
	if [[ "$restart" != "on-failure" ]]; then
		echo "effective Restart=${restart}; expected on-failure" >&2
		return 1
	fi
	restart_sec_usec="$(systemd_duration_to_microseconds "$restart_sec")" || {
		echo "unsupported effective RestartUSec=${restart_sec}" >&2
		return 1
	}
	if ((restart_sec_usec < minimum_restart_sec_usec)); then
		echo "unsafe effective RestartUSec=${restart_sec}; expected at least ${minimum_restart_sec_usec}us" >&2
		return 1
	fi
	# 143 is an intentional stop; 78 is a retired name the runner or backend
	# refused, which a restart would only repeat.
	if [[ ! " $restart_prevent_exit_status " == *" 143 "* || ! " $restart_prevent_exit_status " == *" 78 "* ]]; then
		echo "effective RestartPreventExitStatus=${restart_prevent_exit_status}; expected statuses 143 and 78" >&2
		return 1
	fi
	start_limit_interval_usec="$(systemd_duration_to_microseconds "$start_limit_interval")" || {
		echo "unsupported effective StartLimitIntervalUSec=${start_limit_interval}" >&2
		return 1
	}
	if ((start_limit_interval_usec < minimum_start_limit_interval_usec)); then
		echo "unsafe effective StartLimitIntervalUSec=${start_limit_interval}; expected at least ${minimum_start_limit_interval_usec}us" >&2
		return 1
	fi
	if [[ ! "$start_limit_burst" =~ ^[1-9][0-9]*$ ]] || ((start_limit_burst > 5)); then
		echo "unsafe effective StartLimitBurst=${start_limit_burst}; expected 1..5" >&2
		return 1
	fi

	validate_guard_timing_values \
		"$effective_deadline_ms" \
		"$effective_retry_attempt_headroom_ms" \
		"$effective_max_recovery_sleep_ms" \
		"$effective_shutdown_grace_ms" \
		"$effective_max_recovery_waits" \
		"effective " || return 1
	stop_timeout_usec="$(systemd_duration_to_microseconds "$stop_timeout")" || {
		echo "unsupported effective TimeoutStopUSec=${stop_timeout}" >&2
		return 1
	}
	local app_drain_ms cushion_ms stop_reserve_ms accepted_cap_ms
	app_drain_ms="${policy[HOV_ROUTER_SERVER_DRAIN_MS]-60000}"
	cushion_ms="${policy[GUARD_SHUTDOWN_CUSHION_MS]-5000}"
	accepted_cap_ms="${policy[GUARD_ACCEPTED_CAP_MS]-1470000}"
 if [[ ! "$app_drain_ms" =~ ^(0|[1-9][0-9]{0,9})$ || ! "$cushion_ms" =~ ^(0|[1-9][0-9]{0,4})$ || ! "$accepted_cap_ms" =~ ^[1-9][0-9]{0,6}$ ]] || ((app_drain_ms > 2147403647 || cushion_ms > 60000 || accepted_cap_ms > 1470000)); then echo "invalid effective retirement or accepted timing policy" >&2; return 1; fi
 stop_reserve_ms=$((app_drain_ms + 20000 + cushion_ms + 5000))
 ((stop_reserve_ms < 120000)) && stop_reserve_ms=120000
 minimum_stop_timeout_usec=$(((effective_shutdown_grace_ms + stop_reserve_ms) * 1000))
	if ((stop_timeout_usec < minimum_stop_timeout_usec)); then
		echo "effective TimeoutStopUSec=${stop_timeout}; expected at least ${minimum_stop_timeout_usec}us" >&2
		return 1
	fi
	stop_timeout_ms=$((stop_timeout_usec / 1000))
	emit_deployment_timing \
		"$effective_deadline_ms" \
		"$effective_retry_attempt_headroom_ms" \
		"$effective_max_recovery_sleep_ms" \
		"$effective_shutdown_grace_ms" \
		"$effective_max_recovery_waits" \
		"$stop_timeout_ms" \
		"$effective_max_request_body_bytes" \
		"$effective_max_buffered_request_body_bytes" \
		"$effective_body_admission_budget_bytes" \
		"$effective_body_admission_queue_limit"
	printf 'runner_failure_stop_budget_ms=%s\n' "$effective_failure_stop_budget_ms"
}

reload_validate_or_restore_systemd_policy() {
	if [[ "$#" -lt 3 || "$#" -gt 4 || ! -f "$1" || ! -f "$2" ]]; then
		echo "reload_validate_or_restore_systemd_policy requires: pin backup service [pair-restore-function]" >&2
		return 2
	fi
	local pin="$1" backup="$2" service="$3" pair_restore="${4:-}"
	local rollback_stage="${pin}.pre-restart-rollback-$$"
	if [[ -n "$pair_restore" ]] && ! declare -F "$pair_restore" >/dev/null; then
		echo "bootstrap pair restoration function is unavailable" >&2
		return 2
	fi

	if sudo systemctl daemon-reload \
		&& validate_effective_systemd_policy "$service"; then
		return 0
	fi

	echo "ERROR: effective systemd policy is unsafe; restoring the prior pin before restart" >&2
	# Full bootstraps must use the same ownership-checked receipt/pin restore
	# as the exit trap, before any raw pin copy can erase an operator's edit.
	if [[ -n "$pair_restore" ]]; then
		if ! "$pair_restore"; then
			echo "HARD FAILURE: pre-restart bootstrap pair restoration failed" >&2
			return 70
		fi
	elif ! sudo cp --preserve=all "$backup" "$rollback_stage" \
		|| ! sudo mv -f "$rollback_stage" "$pin"; then
		echo "HARD FAILURE: pre-restart systemd pin restoration failed" >&2
		sudo rm -f "$rollback_stage" 2>/dev/null || true
		return 70
	fi
	if ! sudo systemctl daemon-reload; then
		echo "HARD FAILURE: pre-restart systemd pin restoration failed" >&2
		sudo rm -f "$rollback_stage" 2>/dev/null || true
		return 70
	fi
	if ! validate_effective_systemd_policy "$service" >/dev/null; then
		echo "HARD FAILURE: operator drop-ins still produce an unsafe effective systemd policy after restoring the prior deploy pin" >&2
		echo "Correct the later operator drop-ins (for example /etc/systemd/system/hov-router.service.d/90-operator-policy.conf) before restarting the service." >&2
		return 70
	fi
	return 1
}

# Preserve the exact compiled abbreviation of a retained backend only after
# checking its full source, disk artifact and live process ownership proofs.
retained_backend_build_identity() {
	node --input-type=module - "$@" <<'NODE'
import fs from "node:fs";
import {pathToFileURL} from "node:url";
const [modulePath,path,proxyText,guardText]=process.argv.slice(2);
const {fileHash,processExists}=await import(pathToFileURL(modulePath));
const r=JSON.parse(fs.readFileSync(path)),p=JSON.parse(proxyText),g=JSON.parse(guardText);
if (!/^[0-9a-f]{40}$/.test(r.backendSourceSha) ||
    !/^[0-9a-f]{4,40}$/.test(p.git_sha) || !r.backendSourceSha.startsWith(p.git_sha) ||
    fileHash(r.binary)!==r.binaryHash || fileHash(r.pinPath)!==r.pinHash ||
    !processExists(r.oldPid,r.oldStartTime) ||
    fileHash(`/proc/${r.oldPid}/exe`)!==r.binaryHash ||
    g.runtime?.process?.upstreamPid!==r.oldPid ||
    g.runtime?.artifacts?.binary?.path!==r.binary ||
    g.runtime?.artifacts?.binary?.sha256!==r.binaryHash)
    throw Error("retained backend build identity unproven");
process.stdout.write(p.git_sha);
NODE
}

validate_deploy_health() {
	if [[ "$#" -ne 3 ]]; then
		echo "validate_deploy_health requires: proxy-json guard-json expected-json" >&2
		return 2
	fi

	node - "$1" "$2" "$3" <<'NODE'
const [proxyText, guardText, expectedText] = process.argv.slice(2);

let proxy;
let guard;
let expected;
try {
	proxy = JSON.parse(proxyText);
	guard = JSON.parse(guardText);
	expected = JSON.parse(expectedText);
} catch (error) {
	console.error(`deployment health response was not valid JSON: ${error.message}`);
	process.exit(1);
}

const mismatches = [];
const compare = (label, actual, wanted) => {
	if (actual !== wanted) {
		mismatches.push(`${label}=${JSON.stringify(actual)} expected ${JSON.stringify(wanted)}`);
	}
};
compare("proxy git_sha", proxy?.git_sha, expected?.proxyGitSha);
compare(
	"Bun body-admission budgetBytes",
	proxy?.runtime?.bodyAdmission?.budgetBytes,
	expected?.bodyAdmission?.budgetBytes,
);
compare(
	"Bun body-admission queueLimit",
	proxy?.runtime?.bodyAdmission?.queueLimit,
	expected?.bodyAdmission?.queueLimit,
);
compare("guard sourceId", guard?.sourceId, expected?.sourceId);
compare("guard policyId", guard?.policyId, expected?.policyId);
compare("runner pid", guard?.runtime?.process?.runnerPid, expected?.runnerPid);
for (const name of ["binary", "runner", "guard", "policy"]) {
	compare(
		`${name} path`,
		guard?.runtime?.artifacts?.[name]?.path,
		expected?.artifacts?.[name]?.path,
	);
	compare(
		`${name} sha256`,
		guard?.runtime?.artifacts?.[name]?.sha256,
		expected?.artifacts?.[name]?.sha256,
	);
}
for (const name of [
	"totalDeadlineMs",
	"retryAttemptHeadroomMs",
	"maxRecoverySleepMs",
	"maxRecoveryWaits",
	"shutdownGraceMs",
	"maxAttempts",
	"jitterMs",
	"maxInspectionBytes",
	"maxRequestBodyBytes",
	"maxBufferedRequestBodyBytes",
]) {
	compare(
		`limit ${name}`,
		guard?.runtime?.limits?.[name],
		expected?.limits?.[name],
	);
}
for (const name of ["maxRequestBodyBytes", "maxBufferedRequestBodyBytes"]) {
	compare(
		`root limit ${name}`,
		guard?.[name],
		expected?.limits?.[name],
	);
}

const validateBodyPolicy = (label, requestLimit, aggregateLimit) => {
	if (!Number.isSafeInteger(requestLimit) || requestLimit < 1024 || requestLimit > 33554432) {
		mismatches.push(`${label} maxRequestBodyBytes=${JSON.stringify(requestLimit)} outside hard range 1024..33554432`);
	}
	if (!Number.isSafeInteger(aggregateLimit) || aggregateLimit > 268435456 || aggregateLimit < 2 * requestLimit) {
		mismatches.push(`${label} maxBufferedRequestBodyBytes=${JSON.stringify(aggregateLimit)} outside hard range 2*request..268435456`);
	}
};
validateBodyPolicy("root actual", guard?.maxRequestBodyBytes, guard?.maxBufferedRequestBodyBytes);
validateBodyPolicy("runtime actual", guard?.runtime?.limits?.maxRequestBodyBytes, guard?.runtime?.limits?.maxBufferedRequestBodyBytes);
validateBodyPolicy("expected", expected?.limits?.maxRequestBodyBytes, expected?.limits?.maxBufferedRequestBodyBytes);

for (const [label, value] of [
	["actual", guard?.runtime?.limits?.maxRecoverySleepMs],
	["expected", expected?.limits?.maxRecoverySleepMs],
]) {
	if (!Number.isSafeInteger(value) || value < 1 || value > 120000) {
		mismatches.push(`${label} maxRecoverySleepMs=${JSON.stringify(value)} outside hard range 1..120000`);
	}
}

for (const [label, value] of [
	["actual", guard?.runtime?.limits?.maxRecoveryWaits],
	["expected", expected?.limits?.maxRecoveryWaits],
]) {
	if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) {
		mismatches.push(`${label} maxRecoveryWaits=${JSON.stringify(value)} outside hard range 1..1000000`);
	}
}

if (mismatches.length > 0) {
	console.error(`deployment identity mismatch: ${mismatches.join("; ")}`);
	process.exit(1);
}
NODE
}

validate_rollback_health() {
	if [[ "$#" -ne 4 ]]; then
		echo "validate_rollback_health requires: prior-proxy prior-guard current-proxy current-guard" >&2
		return 2
	fi

	node - "$1" "$2" "$3" "$4" <<'NODE'
const texts = process.argv.slice(2);
let priorProxy;
let priorGuard;
let currentProxy;
let currentGuard;
try {
	[priorProxy, priorGuard, currentProxy, currentGuard] = texts.map(JSON.parse);
} catch (error) {
	console.error(`rollback identity proof is not valid JSON: ${error.message}`);
	process.exit(70);
}

const bodyPolicyProof = (guard) => {
	const root = guard ?? {};
	const limits = root.runtime?.limits ?? {};
	const rootRequest = root.maxRequestBodyBytes;
	const rootAggregate = root.maxBufferedRequestBodyBytes;
	const runtimeRequest = limits.maxRequestBodyBytes;
	const runtimeAggregate = limits.maxBufferedRequestBodyBytes;
	const values = [rootRequest, rootAggregate, runtimeRequest, runtimeAggregate];
	if (
		!values.every(Number.isSafeInteger) ||
		rootRequest < 1024 ||
		rootRequest > 33554432 ||
		rootAggregate > 268435456 ||
		rootAggregate < 2 * rootRequest ||
		runtimeRequest !== rootRequest ||
		runtimeAggregate !== rootAggregate
	) {
		return { error: "current-format guard body policy is incomplete or unsafe" };
	}
	return {
		value: {
			maxRequestBodyBytes: rootRequest,
			maxBufferedRequestBodyBytes: rootAggregate,
		},
	};
};
const stableGuardIdentity = (guard) => {
	const bodyPolicy = bodyPolicyProof(guard);
	return {
		sourceId: guard?.sourceId,
		policyId: guard?.policyId,
		artifacts: Object.fromEntries(
			["binary", "runner", "guard", "policy"].map((name) => [
				name,
				{
					path: guard?.runtime?.artifacts?.[name]?.path,
					sha256: guard?.runtime?.artifacts?.[name]?.sha256,
				},
			]),
		),
		limits: guard?.runtime?.limits,
		bodyPolicy: bodyPolicy.value,
		bodyPolicyError: bodyPolicy.error,
	};
};
const prior = stableGuardIdentity(priorGuard);
const current = stableGuardIdentity(currentGuard);
const limitNames = [
	"totalDeadlineMs",
	"maxAttempts",
	"jitterMs",
	"maxInspectionBytes",
];
const complete =
	typeof priorProxy?.git_sha === "string" &&
	typeof prior.sourceId === "string" &&
	typeof prior.policyId === "string" &&
	prior.limits &&
	!prior.bodyPolicyError &&
	!current.bodyPolicyError &&
	limitNames.every((name) => Number.isFinite(prior.limits[name])) &&
	Object.values(prior.artifacts).every(
		(value) => typeof value.path === "string" && typeof value.sha256 === "string",
	);
if (!complete) {
	console.error("prior deployment identity is incomplete; rollback cannot be proven");
	process.exit(70);
}
if (
	currentProxy?.git_sha !== priorProxy.git_sha ||
	JSON.stringify(current) !== JSON.stringify(prior)
) {
	console.error("restored deployment identity does not match the captured prior identity");
	process.exit(70);
}
NODE
}

sha256_file() {
	if [[ "$#" -ne 1 || ! -f "$1" ]]; then
		echo "sha256_file requires one existing file" >&2
		return 2
	fi
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

# Refuse an executable whose Bun runtime differs from .bun-version. It checks
# both `bun` on PATH and a `bun build --compile` binary, whose embedded runtime
# answers as the bun CLI only under BUN_BE_BUN=1 (plain `bun` ignores the
# variable). bun.lock kept the npm `bun` package, which every `bun run` script
# resolves first, at 1.3.11 through each .bun-version bump, so prod shipped a
# runtime CI never tested (#489, #491).
#
# A bare executable name is looked up on the caller's PATH, so its refusal
# also names the Bun to put there. The script never picks a Bun itself: a
# deploy that chose its own runtime would make this gate a selector.
validate_bun_runtime_version() {
	if [[ "$#" -ne 3 ]]; then
		echo "validate_bun_runtime_version requires: label executable bun-version-file" >&2
		return 2
	fi
	local label="$1" executable="$2" version_file="$3" expected="" actual=""
	if [[ -r "$version_file" ]]; then
		expected="$(tr -d '[:space:]' <"$version_file")"
	fi
	if [[ ! "$expected" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
		echo "refusing to deploy: $version_file does not hold one exact Bun version" >&2
		return 1
	fi
	actual="$(BUN_BE_BUN=1 "$executable" --version 2>/dev/null)" || actual=""
	if [[ "$actual" != "$expected" ]]; then
		echo "refusing to deploy: $label runs Bun '${actual:-unknown}', but .bun-version pins $expected" >&2
		if [[ "$executable" != */* ]]; then
			echo "Put Bun $expected first on PATH and run the deploy again, for example: mise exec bun@$expected -- scripts/deploy-hov-router.sh" >&2
		fi
		return 1
	fi
	echo "OK: $label runs Bun $actual, matching .bun-version."
}

immutable_binary_name() {
 if [[ "$#" -ne 3 || ! "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$ || ! "$2" =~ ^[0-9a-f]{7,40}$ || ! "$3" =~ ^[0-9a-f]{64}$ ]]; then
  echo "immutable_binary_name requires: version source-id sha256" >&2
  return 2
 fi
 printf 'hov-router-v%s-%s-%s\n' "$1" "$2" "$3"
}

# The Antigravity adapter (docs/antigravity-adapter.md) is a user unit that runs
# the build the Router's pin named when it started, so a deploy leaves it on the
# old build. Its code is packages/agy-adapter plus the Claude Code request
# classifiers it imports from packages/core.
AGY_ADAPTER_UNIT=hov-router-agy-adapter.service
AGY_ADAPTER_SOURCE_PATHS=(packages/agy-adapter packages/core)

# The binary the running adapter executes, or nothing when it is not running.
agy_adapter_running_exe() {
 local pid
 [[ "$(systemctl --user is-active "$AGY_ADAPTER_UNIT" 2>/dev/null)" == active ]] || return 0
 pid="$(systemctl --user show "$AGY_ADAPTER_UNIT" --property MainPID --value 2>/dev/null)" || return 0
 [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
 readlink "/proc/$pid/exe" 2>/dev/null || true
}

# What a deploy of TARGET means for the adapter running EXE. Prints one line:
#   not-running | current | restart <sha> | unchanged <sha> | unknown <reason>
# restart: the adapter's source changed between the build it runs (<sha>) and TARGET.
agy_adapter_follow_verdict() {
 local exe="$1" target="$2" repo="$3" name old status=0
 [[ -n "$exe" ]] || { echo "not-running"; return 0; }
 # Step 8 prunes binaries older than the pin backup's; a process still running
 # one shows its path with this suffix.
 exe="${exe% (deleted)}"
 name="${exe##*/}"
 if [[ ! "$name" =~ ^hov-router-v.+-([0-9a-f]{7,40})-[0-9a-f]{64}$ ]]; then
  echo "unknown it runs $exe, which is not a deployed build"
  return 0
 fi
 old="${BASH_REMATCH[1]}"
 if [[ "$target" == "$old"* ]]; then echo "current"; return 0; fi
 if ! git -C "$repo" cat-file -e "$old^{commit}" 2>/dev/null; then
  echo "unknown its build $old is not in $repo"
  return 0
 fi
 git -C "$repo" diff --quiet "$old" "$target" -- "${AGY_ADAPTER_SOURCE_PATHS[@]}" || status=$?
 case "$status" in
  0) echo "unchanged $old" ;;
  1) echo "restart $old" ;;
  *) echo "unknown git could not compare $old with $target" ;;
 esac
}

# MODE plan prints what a deploy of TARGET would do to the adapter; MODE apply
# restarts it when its source changed. --no-block returns at once: the adapter
# drains running turns for up to 10 minutes, and conversations resume after it.
follow_agy_adapter() {
 local mode="$1" target="$2" repo="$3" verdict
 verdict="$(agy_adapter_follow_verdict "$(agy_adapter_running_exe)" "$target" "$repo")"
 case "$verdict" in
  not-running) echo "agy adapter: not running" ;;
  current) echo "agy adapter: already on this build" ;;
  "unchanged "*) echo "agy adapter: stays on ${verdict#unchanged } (its source is unchanged since)" ;;
  "restart "*)
   if [[ "$mode" == plan ]]; then
    echo "agy adapter: restart (on ${verdict#restart }; its source changed since)"
   elif systemctl --user restart --no-block "$AGY_ADAPTER_UNIT"; then
    echo "agy adapter: restarting (was ${verdict#restart }); running turns drain for up to 10 minutes"
   else
    echo "agy adapter: restart FAILED; run: systemctl --user restart --no-block $AGY_ADAPTER_UNIT" >&2
   fi
   ;;
  *) echo "agy adapter: ${verdict#unknown }; check it by hand (docs/antigravity-adapter.md)" ;;
 esac
}

verify_process_start_identity() {
	if [[ "$#" -lt 2 || "$#" -gt 3 ]]; then
		echo "verify_process_start_identity requires: pid expected-runner [proc-root]" >&2
		return 2
	fi
	local pid="$1" expected="$2" proc_root="${3:-/proc}"
	[[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 && -r "$proc_root/$pid/cmdline" ]] || return 1
	local expected_real candidate candidate_real
	expected_real="$(readlink -f "$expected")" || return 1
	while IFS= read -r -d '' candidate; do
		candidate_real="$(readlink -f "$candidate" 2>/dev/null || true)"
		if [[ -n "$candidate_real" && "$candidate_real" == "$expected_real" ]]; then
			return 0
		fi
	done <"$proc_root/$pid/cmdline"
	return 1
}

# Milliseconds since the epoch from bash's own clock (see epoch_ms in
# run-hov-router.sh for why not `date +%s%3N`).
deploy_epoch_ms() {
	local us="${EPOCHREALTIME//[![:digit:]]/}"
	printf '%s\n' "$((us / 1000))"
}

# The start time of a live process, in clock ticks since boot (field 22 of
# /proc/<pid>/stat), so a reused PID never passes for the process it named.
# A zombie or dead process has none: it has already stopped serving.
process_start_ticks() {
	if [[ "$#" -lt 1 || "$#" -gt 2 ]]; then
		echo "process_start_ticks requires: pid [proc-root]" >&2
		return 2
	fi
	local line rest
	[[ "$1" =~ ^[0-9]+$ ]] || return 1
	IFS= read -r line 2>/dev/null <"${2:-/proc}/$1/stat" || return 1
	rest="${line##*) }"
	# shellcheck disable=SC2086 # stat fields after the comm are space-separated words
	set -- $rest
	[[ "${1:-}" != "Z" && "${1:-}" != "X" ]] || return 1
	[[ "${20:-}" =~ ^[0-9]+$ ]] || return 1
	printf '%s\n' "${20}"
}

# Connections a process of this user holds on a local port, or "an unknown
# number of". One that waits in the queue of a listener systemd holds belongs to
# no process yet; the next guard takes it.
count_held_connections() {
	local port="$1" lines
	if [[ "$port" =~ ^[0-9]+$ ]] && lines="$(ss -Htnp state established "( sport = :$port )" 2>/dev/null)"; then
		grep -c 'users:' <<<"$lines" || true
	else
		printf 'an unknown number of\n'
	fi
}

# Whether a process of this user listens on a local TCP port: 0 when it does, 1
# when it does not, 2 when that is unknown (not a port number, or no working
# ss). The port alone does not tell: systemd can keep the listener open after
# the guard has closed its own copy. Not listening is a normal answer, so call
# this only where a nonzero status cannot trip errexit.
process_listening() {
	local pid="$1" port="$2" lines
	[[ "$pid" =~ ^[0-9]+$ && "$port" =~ ^[0-9]+$ ]] || return 2
	lines="$(ss -Hltnp "( sport = :$port )" 2>/dev/null)" || return 2
	[[ "$lines" == *"pid=$pid,"* ]]
}

# Run a full-restart command, giving the guard that is running now at most
# grace_ms to drain once it stops listening, then cutting it (#1101).
#
# `systemctl restart` stops the unit before it starts it. The guard's terminal
# shutdown closes its listener first, then waits up to GUARD_SHUTDOWN_GRACE_MS
# (600 s) for open streams. Until the new guard listens, every new connection
# waits in the queue of the listener systemd holds, or is refused when systemd
# holds none (a guard from before #1101, or systemd before 254). Claude Code
# retries a refused connection for about 9 minutes and then ends the turn; the
# 600 s drain on 2026-12-01 ended 7 turns that way. A stream cut mid-response
# also ends its turn ("Connection lost mid-response"), so the grace is as long
# as the retry budget allows with room to spare, not as short as possible.
#
# The clock starts when the guard itself stops listening, which is when the
# waiting starts and is after the runner has asked the guard to stop, so even
# a zero grace never kills a guard the runner still expects to be serving.
# Once grace_ms has passed, the guard is SIGKILLed if its PID, start time and
# script still match. Only that one process is signalled, after the
# connections still open on its port are counted and logged. The runner sees
# its guard exit and goes on to stop the backend and tunnel with their own
# budgets. Host stops, operator restarts and memory recycles keep the full
# grace: only a deploy that runs through here cuts.
#
# A guard that cannot be verified (no health, a legacy layout, a mismatched
# identity, or a port that is not listening or cannot be checked) is never
# signalled, and the restart keeps the full grace; so does a guard whose port
# can no longer be checked once the restart has begun.
# Returns the restart command's exit status.
restart_with_stop_grace() {
	if [[ "$#" -lt 6 ]]; then
		echo "restart_with_stop_grace requires: guard-pid guard-script guard-port grace-ms proc-root command..." >&2
		return 2
	fi
	local guard_pid="$1" guard_script="$2" guard_port="$3" grace_ms="$4" proc_root="$5"
	shift 5
	if [[ ! "$grace_ms" =~ ^[0-9]+$ ]]; then
		echo "restart_with_stop_grace: grace must be whole milliseconds, not '$grace_ms'" >&2
		return 2
	fi
	local guard_start=""
	if verify_process_start_identity "$guard_pid" "$guard_script" "$proc_root" 2>/dev/null \
		&& process_listening "$guard_pid" "$guard_port"; then
		guard_start="$(process_start_ticks "$guard_pid" "$proc_root")" || guard_start=""
	fi
	if [[ -z "$guard_start" ]]; then
		echo "==> No verified, listening guard to time; this restart keeps the guard's full shutdown grace."
		"$@"
		return
	fi

	echo "==> The old guard (pid $guard_pid) gets ${grace_ms}ms to drain once it stops listening on port $guard_port, then it is cut."
	local restart_pid restart_status=0 drain_started_ms="" listening open
	# A subshell this user owns, not the command itself: `kill -0` cannot
	# probe a root-owned sudo. The trailing exit keeps bash from exec'ing the
	# command in place of the subshell.
	(
		"$@" </dev/null
		exit "$?"
	) &
	restart_pid=$!
	while kill -0 "$restart_pid" 2>/dev/null; do
		[[ "$(process_start_ticks "$guard_pid" "$proc_root" 2>/dev/null)" == "$guard_start" ]] || break
		if [[ -z "$drain_started_ms" ]]; then
			listening=0
			process_listening "$guard_pid" "$guard_port" || listening=$?
			if ((listening == 1)); then
				drain_started_ms="$(deploy_epoch_ms)"
				echo "==> The old guard (pid $guard_pid) stopped listening and is draining."
			elif ((listening == 2)); then
				echo "WARNING: port $guard_port can no longer be checked; the old guard keeps its full drain." >&2
				break
			fi
		fi
		if [[ -n "$drain_started_ms" ]] && (($(deploy_epoch_ms) - drain_started_ms >= grace_ms)); then
			if verify_process_start_identity "$guard_pid" "$guard_script" "$proc_root" 2>/dev/null \
				&& [[ "$(process_start_ticks "$guard_pid" "$proc_root" 2>/dev/null)" == "$guard_start" ]]; then
				open="$(count_held_connections "$guard_port")"
				echo "==> The old guard (pid $guard_pid) was still draining ${grace_ms}ms after it stopped listening; cutting it with $open connection(s) open."
				kill -KILL "$guard_pid" 2>/dev/null \
					|| echo "WARNING: could not signal the old guard (pid $guard_pid); its drain keeps the full grace." >&2
			fi
			break
		fi
		sleep 0.2
	done
	wait "$restart_pid" || restart_status=$?
	return "$restart_status"
}

# Restart the service under the pin a rollback has restored and loaded. A unit
# that was waiting to restart itself has no process left to stop, so systemd
# keeps its runtime directory, and in it the Tailscale socket of the guard that
# failed. A guard from before #1101 refuses to start while that socket is there.
# Its pin does not ask for the directory to be kept, so it is removed first.
restart_restored_service() {
	if [[ "$#" -ne 1 ]]; then
		echo "restart_restored_service requires: pin" >&2
		return 2
	fi
	if ! sudo grep -qx 'RuntimeDirectoryPreserve=restart' "$1"; then
		sudo systemctl stop hov-router.service
		sudo systemctl clean --what=runtime hov-router.service \
			|| echo "==> systemd had no runtime directory to remove." >&2
	fi
	sudo systemctl restart hov-router.service
}

artifact_module_set_matches() {
 [[ "$#" -ge 2 && -d "$1" && ! -L "$1" ]] || return 1
 local dir="$1" entry count
 shift
 count="$(find "$dir" -mindepth 1 -maxdepth 1 | wc -l)" || return 1
 [[ "$count" -eq "$#" ]] || return 1
 for entry in "$@"; do
  [[ "$entry" =~ ^[A-Za-z0-9._-]+$ && -f "$dir/$entry" && ! -L "$dir/$entry" ]] || return 1
 done
}

artifact_prune_candidates() {
	if [[ "$#" -lt 2 ]]; then
		echo "artifact_prune_candidates requires: root keep-count [protected-dir ...]" >&2
		return 2
	fi
	local root="$1" keep_count="$2"
	shift 2
	[[ "$keep_count" =~ ^[0-9]+$ ]] || return 2
	local rank=0 timestamp path base protected
	while IFS=$'\t' read -r timestamp path; do
		[[ -n "$timestamp" && -n "$path" ]] || continue
		base="$(basename "$path")"
		[[ "$base" =~ ^[0-9a-f]{7,40}$ ]] || continue
		rank=$((rank + 1))
		((rank <= keep_count)) && continue
		for protected in "$@"; do
			[[ -n "$protected" && "$path" == "$protected" ]] && continue 2
		done
		printf '%s\n' "$path"
	done < <(
		find "$root" -mindepth 1 -maxdepth 1 -type d -printf '%T@\t%p\n' 2>/dev/null \
			| sort -t $'\t' -k1,1nr
	)
}

guard_prune_candidates() {
	if [[ "$#" -ne 4 ]]; then
		echo "guard_prune_candidates requires: guards-root deployed-dir pinned-dir keep-count" >&2
		return 2
	fi

	artifact_prune_candidates "$1" "$4" "$2" "$3"
}

# Backend-only deployment uses the running runner's authenticated control. It
# requires identical ingress/protocol bytes and unchanged migration code. Any
# mismatch deliberately takes the ordinary full-stack bootstrap path.
#
# This is the only copy of that decision: the deploy calls it in sudo mode, and
# `deploy-hov-router.sh --check` calls it in user mode against the target's source
# files. Prints the first field that rules out backend-only, then returns
#   0  backend-only is possible
#   1  a full restart is required
#   2  unknown: something needed for the decision could not be read
# The deploy treats 1 and 2 alike, as a full restart.
backend_handoff_eligible() {
	if [[ "$#" -ne 8 || ( "$1" != sudo && "$1" != user ) ]]; then
		printf 'backend_handoff_eligible requires: sudo|user runtime runner guard policy timing transaction schema'
		return 2
	fi
	local privilege="$1" runtime="$2" status=0
	shift
	# Evaluated as the invoking user in both modes, as the deploy always has.
	if [[ ! -f "$runtime" ]]; then
		if [[ -e "$runtime" ]]; then
			printf '%s is not a regular file' "$runtime"
			return 2
		fi
		if [[ -e "$(dirname "$runtime")" && ! -x "$(dirname "$runtime")" ]]; then
			printf 'cannot search %s' "$(dirname "$runtime")"
			return 2
		fi
		printf 'no %s, so no running backend-handoff runtime is recorded' "$runtime"
		return 1
	fi
	local -a node_command=(node)
	if [[ "$privilege" == sudo ]]; then
		node_command=(sudo node)
	fi
	"${node_command[@]}" - "$@" <<'NODE' || status=$?
const fs=require("node:fs"),crypto=require("node:crypto");const [file,runner,guard,policy,timing,transaction,schema]=process.argv.slice(2);const FULL=10,UNKNOWN=11;
const stop=(code,reason)=>{process.stdout.write(reason);process.exit(code);};
const read=(path,label,missing)=>{try{return fs.readFileSync(path);}catch(error){if(error?.code==="ENOENT"||error?.code==="ENOTDIR")stop(missing,label+" is missing");stop(UNKNOWN,"cannot read "+label+" ("+(error?.code??"error")+")");}};
const hash=(path,label,missing)=>crypto.createHash("sha256").update(read(path,label,missing)).digest("hex");
const short=value=>typeof value==="string"?value.slice(0,12):String(value);
let r;try{r=JSON.parse(read(file,"runtime.json",FULL));}catch{stop(FULL,"runtime.json is not valid JSON");}
try{
if(r.schemaDigest!==schema)stop(FULL,"schema digest changed (running "+short(r.schemaDigest)+", target "+short(schema)+")");
for(const [key,path] of [["runner",runner],["guard",guard],["policy",policy],["timing",timing],["transaction",transaction]])if(r.ingress[key]!==hash(path,"target "+key,UNKNOWN))stop(FULL,key+" bytes differ from the running ingress");
if(typeof r.pinPath!=="string")stop(FULL,"runtime.json has no pinPath");
if(r.pinHash!==hash(r.pinPath,"systemd pin "+r.pinPath,FULL))stop(FULL,"systemd pin changed since the running generation started");
try{fs.statSync(r.controlDir+"/deploy.sock");}catch(error){if(error?.code==="ENOENT"||error?.code==="ENOTDIR")stop(FULL,"control socket "+r.controlDir+"/deploy.sock is missing");stop(UNKNOWN,"cannot inspect control socket ("+(error?.code??"error")+")");}
for(const key of ["oldPid","generation"])if(!Number.isSafeInteger(r[key]))stop(FULL,"runtime.json "+key+" is not an integer");
}catch{stop(FULL,"runtime.json is malformed");}
process.exit(0);
NODE
	case "$status" in
		0) return 0 ;;
		10) return 1 ;;
		11) return 2 ;;
		*)
			printf 'eligibility check exited %s' "$status"
			return 2
			;;
	esac
}
# The client exits 0 only once the listener confirms the handoff. The listener
# hands off only after the client acknowledges its prepared reply, and rewinds a
# prepared transaction nobody acknowledged. Exit 70 means the confirmation was
# lost or never sent, so wait up to $7 seconds (default 60) for this transaction
# to move past prepared, which only the runner's handoff does, before reporting
# failure. The runner rolls back if no deploy commits the handoff.
request_backend_handoff() {
 local dir="$1" module="$2" binary="$3" source="$4" rendered="$5" schema="$6" reply_wait="${7:-60}" command
 local status=0 waited=0 recorded
 command="$(sudo mktemp)" || return $?
 sudo node - "$dir/runtime.json" "$binary" "$source" "$rendered" "$schema" "$command" <<'NODE' || status=$?
const fs=require("node:fs"),crypto=require("node:crypto");const [file,binary,source,pin,schema,out]=process.argv.slice(2),r=JSON.parse(fs.readFileSync(file)),hash=p=>crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");const manifest={transactionId:crypto.randomUUID(),expectedGeneration:r.generation,oldPid:r.oldPid,oldStartTime:r.oldStartTime,previousPinHash:r.pinHash,candidatePinHash:hash(pin),candidateBinary:fs.realpathSync(binary),candidateHash:hash(binary),candidateSourceSha:source,candidateNonce:crypto.randomBytes(16).toString("hex"),schemaDigest:schema,ingress:r.ingress};fs.writeFileSync(out,JSON.stringify({command:"prepare",manifest}),{mode:0o600});
NODE
 if ((status == 0)); then
  sudo node "$module" client "$dir" "$command" || status=$?
 fi
 while ((status == 70 && waited < reply_wait)); do
  recorded=0
  sudo node - "$command" "$dir/intent.json" <<'NODE' || recorded=$?
const fs=require("node:fs");try{const id=JSON.parse(fs.readFileSync(process.argv[2])).manifest.transactionId,t=JSON.parse(fs.readFileSync(process.argv[3]));if(t.manifest?.transactionId!==id||t.phase==="prepared")process.exit(1);process.exit(["held","rolled_back"].includes(t.phase)?2:0);}catch{process.exit(1);}
NODE
  if ((recorded == 0)); then
   echo "backend transaction handoff started although the client got no confirmation; continuing" >&2
   status=0
  elif ((recorded == 2)); then
   break
  else
   sleep 1;((waited+=1))
  fi
 done
 sudo rm -f -- "$command";return "$status"
}
await_backend_handoff_phase() {
 local dir="$1" expected="$2" budget="${3:-800}" elapsed=0 phase_status
 while ((elapsed<budget)); do
  phase_status=0
  sudo node - "$dir/intent.json" "$expected" <<'NODE' || phase_status=$?
const fs=require("node:fs");try{const t=JSON.parse(fs.readFileSync(process.argv[2]));if(t.phase===process.argv[3])process.exit(0);process.exit(["held","rolled_back"].includes(t.phase)?2:1);}catch{process.exit(1);}
NODE
  ((phase_status == 0)) && return 0
  ((phase_status == 2)) && return 1
  sleep 1;((elapsed+=1))
 done
 return 1
}
commit_backend_handoff() {
 local dir="$1" module="$2"
 sudo node --input-type=module - "$dir" "$module" <<'NODE'
import fs from "node:fs";import {pathToFileURL} from "node:url";const [dir,path]=process.argv.slice(2),{durableWrite,fileHash}=await import(pathToFileURL(path));const t=JSON.parse(fs.readFileSync(dir+"/intent.json"));if(t.phase!=="candidate_verified"||fileHash(t.previous.pinPath)!==t.manifest.candidatePinHash)throw new Error("pin or transaction mismatch");durableWrite(dir+"/commit.json",{transactionId:t.manifest.transactionId,pinHash:t.manifest.candidatePinHash});
NODE
}
