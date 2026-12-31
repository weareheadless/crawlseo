#!/usr/bin/env bash
# Weekly read-only fleet assessment from the verified worker slot. Paths come
# from MARKETING_FLEET_STATE, MARKETING_FLEET_HISTORY and MARKETING_DASHBOARD_ROOT
# (the unit's EnvironmentFile); credentials come from the slot's own .env.
set -euo pipefail
unset CRAWLSEO_WORKER_EXPECTED_SHA

if [[ -z "${CRAWLSEO_WORKER_RELEASE_DIR:-}" ]]; then
  echo "CRAWLSEO_WORKER_RELEASE_DIR is required; refusing mutable checkout" >&2
  exit 1
fi
for name in MARKETING_FLEET_STATE MARKETING_FLEET_HISTORY MARKETING_DASHBOARD_ROOT; do
  if [[ -z "${!name:-}" ]]; then echo "$name is required" >&2; exit 1; fi
done
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
release_dir="$(readlink -f -- "$CRAWLSEO_WORKER_RELEASE_DIR")" || { echo "Configured worker release does not resolve" >&2; exit 1; }
CRAWLSEO_WORKER_RELEASE_DIR="$release_dir" node "$script_dir/check-worker-release.mjs"
cd "$release_dir"
for env_file in .env.local .env; do
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
    break
  fi
done
if [[ -z "${DATABASE_URL:-}" || "${DATABASE_URL}" =~ ^[[:space:]]*$ ]]; then
  echo "DATABASE_URL is missing from the worker release environment" >&2
  exit 1
fi
exec node --import tsx scripts/marketing-fleet.ts \
  "$MARKETING_FLEET_STATE" "$MARKETING_FLEET_HISTORY" "$MARKETING_DASHBOARD_ROOT"
