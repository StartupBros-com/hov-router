#!/bin/sh
# Starts `hov-router agy-adapter` for the adapter's user service (docs/antigravity-adapter.md#setup).
#
# A service that names one deployed build stops starting once a later deploy deletes that build, so this resolves the
# binary at each start, from the first of these that names one:
#   1. HOV_ROUTER_AGY_ADAPTER_BIN;
#   2. the build scripts/deploy-hov-router.sh pinned for hov-router.service: the last Environment=HOV_ROUTER_BIN= line
#      of HOV_ROUTER_PIN_PATH (default /etc/systemd/system/hov-router.service.d/50-pinned-build.conf);
#   3. hov-router on PATH.
# A later source is never tried. The chosen binary must exist and answer `agy-adapter --help` (a build without the
# command, such as 8.2.0, exits 1 with "unknown argument"). Otherwise this exits 78, which the unit's
# RestartPreventExitStatus stops on, instead of restarting the service every few seconds. A probe killed from outside
# (earlyoom in a memory storm) says nothing about the build: that exits 75, and the service tries again.
set -eu

pin=${HOV_ROUTER_PIN_PATH:-/etc/systemd/system/hov-router.service.d/50-pinned-build.conf}
bin=${HOV_ROUTER_AGY_ADAPTER_BIN:-}
from=HOV_ROUTER_AGY_ADAPTER_BIN
if [ -z "$bin" ] && [ -r "$pin" ]; then
	bin=$(sed -n 's/^Environment="\{0,1\}HOV_ROUTER_BIN=\([^"]*\)"\{0,1\}[[:space:]]*$/\1/p' "$pin" | tail -n 1)
	from=$pin
fi
if [ -z "$bin" ]; then
	bin=$(command -v hov-router 2>/dev/null || true)
	from=PATH
fi

if [ -z "$bin" ]; then
	echo "run-agy-adapter: no hov-router binary: HOV_ROUTER_AGY_ADAPTER_BIN is unset, $pin names none, and PATH has none" >&2
	exit 78
fi
if [ ! -x "$bin" ]; then
	echo "run-agy-adapter: $bin (from $from) is missing or not executable" >&2
	exit 78
fi
status=0
probe=$("$bin" agy-adapter --help 2>&1 >/dev/null) || status=$?
# 137 is SIGKILL and 143 SIGTERM. Any other signal is the build crashing by itself, which a retry does not fix.
if [ "$status" -eq 137 ] || [ "$status" -eq 143 ]; then
	echo "run-agy-adapter: the check of $bin (from $from) was killed (status $status); trying again" >&2
	exit 75
fi
if [ "$status" -ne 0 ]; then
	echo "run-agy-adapter: $bin (from $from) has no agy-adapter command: ${probe:-no output}" >&2
	echo "run-agy-adapter: deploy a build that includes it, or set HOV_ROUTER_AGY_ADAPTER_BIN to one" >&2
	exit 78
fi

echo "run-agy-adapter: $bin (from $from)" >&2
exec "$bin" agy-adapter "$@"
