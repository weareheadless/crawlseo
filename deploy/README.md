# CrawlSEO deployment

The web app and the authenticated MCP endpoint run as PM2 processes (`crawlseo`,
`crawlseo-mcp`); the durable job worker runs under systemd (`crawlseo-worker.service`
with its `.timer`, `-wake.timer` and `-drain.timer` units). The `crawlseo-worker`
app in `ecosystem.config.cjs` is not started in production. The web process uses immutable release slots. Build from an
isolated checkout, stage a new release, atomically move the `current` symlink,
then reload only the web process:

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
startup script resolves the configured slot and launches `server.js` from that
directory without copying or changing release assets. If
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
node scripts/stage-production-worker.mjs "$PWD" "/SEO/.releases/worker/$SHA" "$SHA"
ln -s "/SEO/.releases/worker/$SHA" /SEO/.releases/worker/current.next
mv -Tf /SEO/.releases/worker/current.next /SEO/.releases/worker/current
CRAWLSEO_WORKER_EXPECTED_SHA="$SHA" pm2 reload deploy/ecosystem.config.cjs --only crawlseo-mcp
# The systemd worker derives CRAWLSEO_WORKER_EXPECTED_SHA from the current link and
# picks up the new slot on its next timer run.
CRAWLSEO_WORKER_RELEASE_DIR=/SEO/.releases/worker/current CRAWLSEO_WORKER_EXPECTED_SHA="$SHA" /SEO/scripts/start-worker-production.sh --smoke
```

The deploy/release automation must set `CRAWLSEO_WORKER_EXPECTED_SHA` to the
exact staged source SHA in the PM2 environment, run this smoke command after
reload, and treat its nonzero exit as release failure. The web release steps
above are unchanged.

The PM2 release identity is the full `CRAWLSEO_WORKER_EXPECTED_SHA`; both
processes resolve `CRAWLSEO_WORKER_RELEASE_DIR` and refuse to run from `/SEO`.
Startup checks the slot's `RELEASE_SHA`, required runtime files and generated
`node_modules/.prisma/client/schema.prisma` against the release's migrated
`prisma/schema.prisma`; mismatch is a hard startup failure. The smoke enqueues a
unique project-level `SEO_RESEARCH` job with `siteId=NULL`, lets the worker
process the normal no-site validation path and requires persisted `FAILED`
status with `AGENT_SITE_REQUIRED` (the worker's intentional contract for a
site-bound task). This proves nullable siteId was read and handled by the
generated client; a crash/schema error or any other outcome fails deployment.
It requires an existing project/database. Run it after reloading the new worker and
before considering that release successful. MCP uses the same verified slot.
Web staging remains the independent `stage-production-web.mjs` flow above.
