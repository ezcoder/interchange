#!/usr/bin/env bash
set -euo pipefail

INTERCHANGE_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CONFIGURED_RIPCAT_REPO="${RIPCAT_REPO:-}"
ENV_FILE="${RIPCAT_SWELL_WATCH_ENV_FILE:-$HOME/.hermes/profiles/ripcat/.env}"

[[ -f "$ENV_FILE" ]] || {
  echo "run-live.sh: credential environment file missing: $ENV_FILE" >&2
  exit 1
}

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

if [[ -n "$CONFIGURED_RIPCAT_REPO" ]]; then
  export RIPCAT_REPO="$CONFIGURED_RIPCAT_REPO"
fi
: "${RIPCAT_REPO:?RIPCAT_REPO is not configured}"
export RIPCAT_SWELL_WATCH_LIVE=true

BUN_BIN="${BUN_BIN:-/opt/homebrew/bin/bun}"
[[ -x "$BUN_BIN" ]] || {
  echo "run-live.sh: bun executable missing: $BUN_BIN" >&2
  exit 1
}

exec "$BUN_BIN" --conditions=intx-src run \
  "$INTERCHANGE_ROOT/examples/ripcat-swell-watch/src/cli.ts"
