#!/usr/bin/env bash
set -euo pipefail

# The social cycle, as the worker runs everything else: from a pinned release, with
# the environment the rest of the backend reads. No tenant is named here — the
# cycle reads the brand folders and decides which sites are due.
cd "$(dirname "$0")/.."

for env_file in .env.local .env; do
  if [ -f "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
    break
  fi
done

# Cicero's own environment, for the model key the design call uses when the cycle
# renders through the API rather than locally.
if [ -f /etc/cicero/cicero.env ]; then
  set -a
  # shellcheck disable=SC1091
  source /etc/cicero/cicero.env
  set +a
fi

exec node_modules/.bin/tsx scripts/social-cycle.ts "$@"
