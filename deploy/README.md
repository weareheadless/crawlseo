# CrawlSEO deployment

### Read-only marketing assessments

Run `node --import tsx scripts/marketing-assess.ts CAPTURE HISTORY BUSINESS SITE_REF`
with database and AI Gateway configuration, using separate private directories
outside the checkout (0700). CAPTURE is one site's opportunity-evidence export.
The runner checks both native IDs against the active registry before inference
and again on completion. Reuse HISTORY for refreshes. The same cutoff and
identical capture replay a completed review. Failed runs retain their status
and exact request cache; inspect the private event log before retrying.
After a refusal across all accounts, an operator may explicitly append
`gpt-5.6-sol` to run a separate OpenAI director synthesis. Its requests use
the same Gateway chain and a distinct model cache. The event log records
the actual model. The weekly fleet review below uses this director; comparison
defaults are unchanged.

The web slot's `MARKETING_DASHBOARD_ROOT` is a separate absolute read-only
directory. Stage only immutable history files and `bindings.json` (array of
`{business, project, site, owner: null, version}` for assessments). Never
mount the capture or model cache. Update the version binding atomically after
copying consecutive versions, including running and failed attempts. A newer
unbound version suppresses the previous view. Verify the scoped dashboard
response against the original run. A manual run like this does not
designate an owner or activate delivery; the weekly fleet review below runs
the same steps for every mapping.

### Weekly fleet assessment

`crawlseo-marketing-fleet.timer` (Monday 06:00, `Persistent=true`) starts the
oneshot `crawlseo-marketing-fleet.service`, which runs
`scripts/start-marketing-fleet.sh` from the verified worker slot and then
`scripts/marketing-fleet.ts STATE HISTORY DASHBOARD`. Install the units from
`deploy/systemd/` and put the three paths, and nothing else, in
`/SEO/.marketing-fleet.env`:

```
MARKETING_FLEET_STATE=/abs/private/fleet-state      # 0700, outside any checkout
MARKETING_FLEET_HISTORY=/abs/private/history        # 0700; reuse the existing HISTORY
MARKETING_DASHBOARD_ROOT=/abs/dashboard             # the web slot's root, not group/world-writable
```

Each run:

1. Takes `STATE/fleet.lock` (with a live-PID check); systemd never starts the
   oneshot twice either.
2. Runs `scripts/opportunity-evidence.ts STATE/captures/<run>` once, retrying
   at most three times, each into a new directory.
3. Reads every active exact platform mapping from the registry (active
   workspace and project `platform:<id>`, live site with an exact `siteRef`).
   It counts but never runs: two live projects for one customer (ambiguous),
   projects without a live site, sites without an exact `siteRef`, mapped
   sites with no completed crawl (uncrawled) or crawled but not captured,
   captures that are not a mapping, and a pair captured twice.
4. Runs `scripts/marketing-assess.ts CAPTURE HISTORY BUSINESS SITE_REF gpt-5.6-sol`
   per scope in its own process (Luna investigators, Sol director, as the last
   verified run), at most three attempts per run and six per capture. Retries
   resume the scope's exact request cache. Output goes to a private per-scope
   log under `STATE/runs/<run>/`; the journal gets counts only.
5. Publishes a scope only when the private head is the complete review of this
   exact capture (cycle `assessment:<cutoff>`, matching input digest, no review
   attempt, no owner-bound data). It stages only the complete head as an immutable
   `.snapshot`, checks the dashboard reader returns the private view, then swaps
   `bindings.json` atomically (rename), keeping every other row as it was.
   Deploy the snapshot-aware web reader before enabling the timer. Before rolling
   back to an older reader restore the saved legacy bindings. Same evidence replays as
   `unchanged`.

A scope whose binding has an owner, or whose history has replies, plans,
reviews or outcomes, is never assessed or rebound. A failed assessment leaves
the last completed review and its questions intact. Immediately before invoking
the assessment, the runner atomically writes `attempt-<mapping digest>.json`
in the dashboard root. The digest pins the business, project, site and exact
`siteRef`. The protected strategy read can expose only `refresh` (state, evidence
cutoff, UTC start time and attempt number). `started` records an invocation;
completion is unknown after a crash. Assessment or publication failure changes
the state to `failed` when ownership can still be verified. Success removes the
file; a committed cutoff also suppresses an older or equal attempt after a crash.
Without a completed review the response has revision zero, no items or questions
and status `unreviewed` or `failed`. No attempt is inferred from old reports.
Only an empty dashboard can initialize `bindings.json`; a missing registry on a
populated dashboard requires restoring the verified bindings before resuming.

A run interrupted within
six days resumes its own capture and skips published scopes. Exit status is
nonzero for a capture failure, a failed scope, an ambiguous project or a
duplicate capture; missing and uncrawled scopes are normal. The run makes no
marketing action, purchase, message, plan or Job.

Captures and run directories accumulate in STATE; prune old ones by hand.
Check a run with `journalctl -u crawlseo-marketing-fleet` and
`STATE/runs/<run>/report.json`.

To retry failed scopes without taking new evidence, run this manually from
the verified worker slot with its usual environment and the same three roots:

```bash
node --import tsx scripts/marketing-fleet.ts \
  "$MARKETING_FLEET_STATE" "$MARKETING_FLEET_HISTORY" "$MARKETING_DASHBOARD_ROOT" \
  --retry-failed RUN_ID
```

Use the ID from the weekly report's run directory. The command takes the same
fleet lock and refuses to run unless the requested run is the latest run, has
a completed report and matching capture, and its capture cutoff is less than
six days old. It never recaptures. It attempts only previously failed scopes
whose full mapping (including `siteRef`) and evidence still match their saved
pins. Legacy entries without those pins cannot be retried safely. Newly mapped,
owner-bound and duplicate scopes are not assessed, and an already published
capture is not reassessed or rebound. Existing private attempts must match the
capture's exact cutoff and digest.

The original `report.json` remains unchanged; see `retry-report.json` and
`*.retry.log` beside it. After an interruption, repeat the same explicit
command while the capture is eligible. It uses the original capture's
persisted attempt counts (at most three per invocation and six in total per
scope); it does not reset them. Failures keep the last good dashboard review.

The web app and the authenticated MCP endpoint run as PM2 processes (`crawlseo`,
`crawlseo-mcp`); the durable job worker runs under systemd (`crawlseo-worker.service`
with its `.timer`, `-wake.timer` and `-drain.timer` units). The `crawlseo-worker`
app in `ecosystem.config.cjs` is not started in production. The web process uses immutable release slots. Build from an
isolated checkout, stage a new release, atomically move the `current` symlink,
then reload only the web process.

The Linux nightly worker handles `SIGURG` from the host drain checker as a
request to exit when idle. The host first checks job counts, inactivity and
uptime. The worker accepts the request only between empty polls with no site
cycle running. It checks the queue again; a new job, recovery or cycle cancels
the request. The checker can retry on its next timer tick. The wake worker
still exits on an empty queue. Explicit TERM/INT stops await in-flight work
before disconnecting Prisma, subject to systemd's separate stop timeout.

While inactive, install the cooperative checker in
`weareheadless/headless-platform#1` before activating the worker. An older
worker ignores the advisory signal and may reach its 12-hour backstop.
Leave the cooperative checker in place during a worker rollback; the original
checker can interrupt a running cycle. No timer changes are needed.

Web release:

```bash
# In an isolated official source checkout, not /SEO while its server is live:
npm ci
npx prisma generate
npm run build

RELEASE_DIR="/SEO/.releases/web/$(git rev-parse --short HEAD)-$(date -u +%Y%m%d%H%M%S)"
node scripts/stage-production-web.mjs \
  --source "$PWD" \
  --build-dir "$PWD/.next" \
  --release-dir "$RELEASE_DIR" \
  --env-file "$(readlink -f /SEO/.releases/web/current)/.env"

ln -s "$RELEASE_DIR" /SEO/.releases/web/current.next
mv -Tf /SEO/.releases/web/current.next /SEO/.releases/web/current
pm2 reload deploy/ecosystem.config.cjs --only crawlseo
pm2 save
```

For Worker/MCP, the same isolated source checkout must have completed
`npm ci`/`npx prisma generate` and match the web release SHA before staging.

The staging command requires explicit source, build, release, and runtime env
paths. It copies the standalone server, `.next/static`, and `public` into a new
release directory, copies the runtime env file as `.env` with mode `0600`,
validates the staged server and build ID, and refuses any pre-existing release
path. It does not print env contents or build with the runtime env file. The
startup script resolves the configured slot and execs `scripts/cluster-server.cjs`
(which runs `server.js` in the slot, or in `.next/standalone` on the fallback
path) without copying or changing release assets. If
`CRAWLSEO_WEB_RELEASE_DIR` is set but invalid, startup fails closed. If it is
unset, the old in-place startup path remains available for backwards
compatibility.

Do not run `npm run build` in `/SEO` while the web server is live: Next may
replace `.next` files while the active process is reading them. Keep old
release directories until the new slot is verified and rollback is no longer
needed. To roll back, atomically point `current` at the prior release and
reload only `crawlseo` again.

Required environment values include `DATABASE_URL`, `CREDENTIAL_ENCRYPTION_KEY`,
and the existing application/auth configuration. For project provisioning, also set `CRAWLSEO_DATAFORSEO_LOGIN` and
`CRAWLSEO_DATAFORSEO_PASSWORD` from the account's API Access page. The MCP process listens only on
`127.0.0.1:3006` in this deployment (ports `3004` and `3005` are used by other
local services); Nginx publishes it at `/mcp` and forwards the bearer header.

## Google project provisioning

The same service-account JSON can authenticate GA4 directly, but Google Search
Console does not accept an IAM service-account address as a property user. For a
project-scoped service-account connection, create a real Google Workspace user,
add that user to the GSC property, and authorize the service account for domain-
wide delegation with these scopes:

```text
https://www.googleapis.com/auth/webmasters.readonly
```

Set `CRAWLSEO_GOOGLE_IMPERSONATED_USER_EMAIL` to that Workspace user's email
when running `npm run provision:project`. The service account impersonates
that user for GSC requests. GA4 continues to use the service account directly,
so grant the service-account email Viewer access to the GA4 property.

Directly adding an address ending in `iam.gserviceaccount.com` in Search Console
will fail with `email not found`; that is expected Google behavior.

For an existing personal Google account, such as a Gmail account, set
`CRAWLSEO_GOOGLE_OAUTH_USER_EMAIL` instead. The user must already exist in the
CrawlSEO database with a stored Google OAuth refresh token and have access to the
GSC and GA4 resources. This OAuth-only mode needs no Workspace delegation or
service-account JSON.

Do not put service credentials, Google JSON, or generated tokens in this
file or in the repository.

The worker claims PostgreSQL jobs with leases. Run exactly one worker unless
you intentionally want multiple workers; row locking supports multiple workers
when capacity requires it.

## Worker and MCP release identity (OPS-013)

Worker and MCP source is staged as a complete per-SHA runtime at
`/SEO/.releases/worker/<full-40-character-SHA>` (TypeScript source, package
metadata, generated Prisma client and `node_modules`). Build that source from an
isolated checkout matching the web release SHA after `npm ci` and
`npx prisma generate`, then run:

```bash
SHA="$(git rev-parse HEAD)"
# Stage runtime env from the previous release, never /SEO/.env.local.
node scripts/stage-production-worker.mjs "$PWD" "/SEO/.releases/worker/$SHA" "$SHA" \
  --env-file "$(readlink -f /SEO/.releases/worker/current)/.env"
ln -s "/SEO/.releases/worker/$SHA" /SEO/.releases/worker/current.next
mv -Tf /SEO/.releases/worker/current.next /SEO/.releases/worker/current
pm2 reload deploy/ecosystem.config.cjs --only crawlseo-mcp
# The systemd worker derives the expected SHA from the resolved slot name and
# picks up the new slot on its next timer run.
CRAWLSEO_WORKER_RELEASE_DIR=/SEO/.releases/worker/current /SEO/scripts/start-worker-production.sh --smoke
```

Worker staging requires an explicit `--env-file` whose file defines a non-empty
`DATABASE_URL`; a missing env file or an empty database URL fails staging. The
stager writes the runtime env as the release's `.env` with mode `0600` created
before any secret is written, appends only keys missing from the explicit file
from a sibling `.env.local` (the release file wins and `NODE_ENV` is never
imported), and never prints env contents. A release without `.env` must not be
promoted: startup refuses to launch the worker or smoke check when
`DATABASE_URL` is missing after sourcing the release env once.

The release workflow must reload `crawlseo-mcp` after moving `current` so the
running MCP process starts the new slot, run this smoke command after reload,
and treat its nonzero exit or an MCP startup failure as release failure. Do not
store `CRAWLSEO_WORKER_EXPECTED_SHA` in PM2, the ecosystem file, env files, or
deploy commands. The web release steps above are unchanged. The nightly systemd
worker unit uses the same start script and immutable slot contract: it resolves
`CRAWLSEO_WORKER_RELEASE_DIR` and derives the expected SHA from the resolved
slot name before calling the start script, and does not require changes to the
live unit or env files.

The PM2 release identity is the resolved slot directory name, a full
40-character SHA. Both `start-mcp-production.sh` and `start-worker-production.sh`
resolve `CRAWLSEO_WORKER_RELEASE_DIR`, unset any inherited
`CRAWLSEO_WORKER_EXPECTED_SHA`, and let `check-worker-release.mjs` derive the
expected SHA from that resolved slot name; they refuse to run from `/SEO`. No
`CRAWLSEO_WORKER_EXPECTED_SHA` environment variable is read or left in the
server or worker runtime. Startup checks the slot's `RELEASE_SHA`, required runtime files and
generated `node_modules/.prisma/client/schema.prisma` against the release's
migrated `prisma/schema.prisma`; mismatch is a hard startup failure. The smoke
enqueues a unique project-level `SEO_RESEARCH` job with `siteId=NULL`, lets the
worker process the normal no-site validation path and requires persisted
`FAILED` status with `AGENT_SITE_REQUIRED` (the worker's intentional contract
for a site-bound task). This proves nullable siteId was read and handled by the
generated client; a crash/schema error or any other outcome fails deployment.
It requires an existing project/database. Run it after reloading the new worker
and before considering that release successful. MCP uses the same verified
slot. Web staging remains the independent `stage-production-web.mjs` flow above.
