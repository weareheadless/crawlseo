# Platform tenant provisioning (TENANT-FROM-ZERO step 4a)

CrawlSEO routes the dashboard (`PLATFORM_INTERNAL_TOKEN`) calls to create and
retire a tenant without an operator step. Every route is idempotent on the
dashboard customer id and accepts only the dashboard platform token; other
valid callers (collector, evidence, tenant gateway) get 403 and an unknown or
missing token gets 401.

## Routes

Base path: `/crawlseo/api/internal/platform` (Next.js `basePath`).

| Route | Body | Response |
|---|---|---|
| `PUT /tenants/{customerId}` | `{ name: string }` | `{ projectId, workspaceId, created, credential?: { token, prefix, scopes } }` |
| `DELETE /tenants/{customerId}` | — | `{ retired: { project, sites, credentials, grants } }` |
| `PUT /tenants/{customerId}/sites/{siteRef}` | `{ url: string, name?: string }` | `{ siteId, created, crawlQueued, vitalsQueued }` |
| `DELETE /tenants/{customerId}/sites/{siteRef}` | — | `{ siteId, retired }` |
| `POST /tenants/{customerId}/sites/{siteRef}/google` | `{ gscProperty?: string, ga4Property?: string }` | `{ gsc?: { status: "granted" \| "refused", reason? }, ga4?: { ... } }` |

### Tenant provisioning

`PUT /tenants/{customerId}` creates or resolves:

- Workspace `externalOrganizationId = platform:<customerId>`
- Project `externalProjectId = platform:<customerId>`

with origin `platform`, which is the write-capable origin in
`lib/projects/register-project.ts` (the old Helloada-only origin profile is now
`platform`). The credential is issued under the service principal `platform`
with scopes `project:read document:read document:write`, prefix `token.slice(0, 12)`.
It is returned only when the project is created, or with `?reissue=1`; a
reissue revokes the previous active platform credential first.

`DELETE /tenants/{customerId}` marks `Project.retiredAt` and every active
`Site.retiredAt`, revokes every non-revoked project credential and
`IntegrationGrant`, and cancels `PENDING`/`RUNNING` jobs. The returned counts
are rows changed by that call, so a second delete returns zeros.

### Site provisioning

`siteRef` is the dashboard site id, stored on `Site.siteRef` with a unique
`(projectId, siteRef)` index. `url` is reduced to its lowercase hostname
without a trailing dot and stored as `Site.domain`. A new site or a changed
host queues `CRAWL` (first crawl) and `VITALS_SYNC` (the project-scoped vitals
path in the job worker, with `{ limit: 5 }` and no `userId`). A host that is an
active (`retiredAt IS NULL`) site of another project is refused with 409. A
repeat PUT with the same host changes nothing and queues nothing.

`DELETE /tenants/{customerId}/sites/{siteRef}` sets `Site.retiredAt`.

### Google connect

One platform service account serves every tenant on a CrawlSEO instance.
The connection is located in this order:

1. `CRAWLSEO_PLATFORM_GOOGLE_CONNECTION_ID` — the `GoogleConnection.id`, which
   must be `ACTIVE` and of type `SERVICE_ACCOUNT` or `PLATFORM_MANAGED`.
2. Otherwise the well-known workspace with `externalOrganizationId = platform`,
   and its oldest `ACTIVE` `SERVICE_ACCOUNT` / `PLATFORM_MANAGED` connection.

The credentials are read through
`credentialProviderForConnection` (the same provider as
`credentialProviderForGrant`). Google API calls live behind
`lib/integrations/google/platform-api.ts` (`PlatformGoogleApi`), so tests mock
them; nothing calls the network in the unit suite.

Checks (each provider independently; a refused provider creates no grant and
returns a reason):

- **GSC** (`gscProperty`): the property covers the site host — `sc-domain:<host
  or parent domain>` (reuses `gscPropertyCoversDomain`) or a URL-prefix property
  whose host equals the site host — and the service account can read it with
  `webmasters/v3/sites.get`. On grant: `IntegrationGrant` for
  `GOOGLE_SEARCH_CONSOLE` (`externalResourceId = property`, `ACTIVE`),
  `Site.gscProperty` updated, `GSC_SYNC` queued.
- **GA4** (`ga4Property`, `properties/<id>` or `<id>`): `properties.get` via the
  Admin API succeeds, and a `WEB_DATA_STREAM` exists whose
  `webStreamData.defaultUri` host equals the site host ignoring a leading
  `www.`. On grant: `IntegrationGrant` for `GOOGLE_ANALYTICS`
  (`externalResourceId = property id`, `metadata.hostName` set for the GA4 host
  filter), `GA4_SYNC` queued.

## Schema

Migration `20261217120000_platform_tenant_provisioning`:

- `Project.retiredAt TIMESTAMP(3) NULL`
- `Site.siteRef TEXT NULL` with unique index `(projectId, siteRef)`

## Tests

- `tests/platform-tenant-routes.test.ts` — always runs: auth, idempotency,
  reissue, conflicts, domain match/mismatch for both providers, deletion counts
  and job queueing against an in-memory Prisma fake.
- `tests/platform-tenant-provisioning-postgres.integration.test.ts` — gated by
  `RUN_PLATFORM_TENANT_DB_TESTS=1` and the disposable local `codex`
  `*_validation` database guard; exercises real Prisma transactions, unique
  constraints, credential authentication and the migration.
