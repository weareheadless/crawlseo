#!/usr/bin/env bash
set -euo pipefail
unset CRAWLSEO_WORKER_EXPECTED_SHA

if [[ -z "${CRAWLSEO_WORKER_RELEASE_DIR:-}" ]]; then
  echo "CRAWLSEO_WORKER_RELEASE_DIR is required; refusing mutable checkout" >&2
  exit 1
fi
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
release_dir="$(readlink -f -- "$CRAWLSEO_WORKER_RELEASE_DIR")" || { echo "Configured worker release does not resolve" >&2; exit 1; }
# The launcher's checker derives the release identity from the resolved slot
# name, matching the nightly systemd worker unit. No env SHA is needed or trusted.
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
  echo "DATABASE_URL is missing from the worker release environment; refusing to start without a database" >&2
  exit 1
fi

if [[ "${1:-}" == "--smoke" ]]; then
  exec node_modules/.bin/tsx scripts/smoke-worker-release.ts
fi
exec node_modules/.bin/tsx scripts/job-worker.ts
