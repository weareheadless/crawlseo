#!/usr/bin/env bash
set -euo pipefail

# The social cycle, as the worker runs everything else: from a pinned checkout,
# with the environment the rest of the backend reads. No tenant is named here —
# the cycle reads the brand folders and decides which sites are due.
cd "$(dirname "$0")/.."

# The backend's own environment: the database, the editorial token, the
# deployment secret shared with Cicero.
for env_file in /SEO/.env.local /SEO/.env; do
  if [ -r "$env_file" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$env_file"
    set +a
  fi
done

# The model key the planner uses. Cicero already holds it; it is the same account.
if [ -r /CICERO/.env ]; then
  set -a
  # shellcheck disable=SC1090
  source /CICERO/.env
  set +a
fi

# The cycle's own overrides, applied last: the fleet-scoped editorial token lives
# here because the worker's copy serves one tenant.
if [ -r /etc/cicero/social.env ]; then
  set -a
  # shellcheck disable=SC1091
  source /etc/cicero/social.env
  set +a
fi

export PLANNER_API_KEY="${PLANNER_API_KEY:-${OPENROUTER_API:-}}"
# The editor decides what the business posts; that is creative work, so it runs on the
# model that makes the post, not the cheap one. Platform-wide, never per tenant.
export PLANNER_MODEL="${PLANNER_MODEL:-openai/gpt-6.2-sol}"

exec node_modules/.bin/tsx scripts/social-cycle.ts "$@"
