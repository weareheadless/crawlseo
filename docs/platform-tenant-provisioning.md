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
| `PUT /tenants/{customerId}` | `{ name: string, adoptProjectId?: string }` | `{ projectId, workspaceId, created, adopted?: true, credential?: { token, prefix, scopes } }` |
| `DELETE /tenants/{customerId}` | — | `{ retired: { project, sites, credentials, grants } }` |
| `PUT /tenants/{customerId}/sites/{siteRef}` | `{ url: string, name?: string }` | `{ siteId, created, crawlQueued, vitalsQueued }` |
| `DELETE /tenants/{customerId}/sites/{siteRef}` | — | `{ siteId, retired }` |
| `POST /tenants/{customerId}/sites/{siteRef}/google` | `{ gscProperty?: string, ga4Property?: string }` | `{ gsc?: { status: "granted" \| "refused", reason? }, ga4?: { ... } }` |
| `POST /tenants/{customerId}/workspace[?apply=1]` | — | `{ customerId, projectId, fromWorkspaceId, fromWorkspace, workspaceId, moved, applied }` |
| `POST /workspaces[?apply=1]` | — | `{ items: [<the same, per live platform project>], errors: [{ externalProjectId, error }] }` |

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

Every tenant lookup — PUT tenant replay, sites, Google connect and DELETE —
resolves the project by `externalProjectId = platform:<customerId>`; it never
assumes the workspace's `externalOrganizationId` is `platform:<customerId>`,
because an adopted project keeps its legacy workspace.

### Adopting an existing project

`adoptProjectId` maps an existing legacy project to the customer once, so old
tenants reach the same state as newly provisioned ones:

- If no project with `externalProjectId = platform:<customerId>` exists and
  `adoptProjectId` names an existing, non-retired project whose
  `externalProjectId` does not start with `platform:`, that project's
  `externalProjectId` becomes `platform:<customerId>`, its workspace is kept as
  is, and the previous id plus timestamp are recorded on
  `Project.adoptedFromExternalProjectId` / `Project.adoptedAt`. The response is
  `{ projectId, workspaceId, created: false, adopted: true }`, with no
  credential unless `?reissue=1` (which issues the platform credential).
- Missing adopted project → 404; retired target or a target already under
  another `platform:*` id → 409.
- If a `platform:<customerId>` project already exists, `adoptProjectId` equal
  to that project's id is ignored; a different id is 409.
- The legacy workspace name and id stay unchanged (only the dedicated
  `platform:<customerId>` workspace follows the tenant name).

`DELETE /tenants/{customerId}` marks `Project.retiredAt` and every active
`Site.retiredAt`, revokes every non-revoked project credential and
`IntegrationGrant`, and cancels `PENDING`/`RUNNING` jobs. The returned counts
are rows changed by that call, so a second delete returns zeros.

### Own workspace

Every live `platform:<customerId>` project belongs in its own workspace (`externalOrganizationId` =
`platform:<customerId>`); a project created by `PUT /tenants/{customerId}` already is. Projects the
platform took over from the shared `helloada` workspaces are moved by `POST /workspaces?apply=1`
(fleet) or `POST /tenants/{customerId}/workspace?apply=1` (one). Without `apply=1` both are dry runs.
The project row moves; everything keyed by the project (sites, jobs, documents, grants, service
credentials) follows. A service token's workspace is read from its project on each call, so the
token keeps working; the response names the new workspace id for callers that stored the old one.
Google grants keep their connection. Retired projects are not moved. A repeat returns
`moved: false`.

### Site provisioning

`siteRef` is the dashboard site id, stored on `Site.siteRef` with a unique
`(projectId, siteRef)` index. `url` is reduced to its lowercase hostname
without a trailing dot and stored as `Site.domain`. A new site or a changed
host queues `CRAWL` (first crawl) and `VITALS_SYNC` (the project-scoped vitals
path in the job worker, with `{ limit: 5 }` and no `userId`). A host that is an
active (`retiredAt IS NULL`) site of another project is refused with 409. A
repeat PUT with the same host changes nothing and queues nothing.

If the project has an existing legacy site with no `siteRef` whose host equals
the requested URL host, PUT adopts it: it sets `siteRef` on that site and
returns `{ siteId, created: false, crawlQueued: false, vitalsQueued: false }`
without creating a duplicate or queueing a crawl (a retired legacy site is
un-retired).

The same rule applies when a platform-created placeholder already holds that
`siteRef` (for example the site was provisioned on its platform address before
the custom domain was switched). The legacy site owning the host keeps its id,
crawls, pages and Google grants and is re-pointed to the requested `siteRef`;
the placeholder's `siteRef` is cleared and it is retired for audit, in one
transaction. A host owned by another platform site with a different `siteRef`
is still refused with 409.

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

Migration `20261217130000_platform_tenant_adoption`:

- `Project.adoptedFromExternalProjectId TEXT NULL` (previous external id of an
  adopted project)
- `Project.adoptedAt TIMESTAMP(3) NULL`

## Tests

- `tests/platform-tenant-routes.test.ts` — always runs: auth, idempotency,
  reissue, conflicts, domain match/mismatch for both providers, deletion counts
  and job queueing against an in-memory Prisma fake.
- `tests/platform-tenant-provisioning-postgres.integration.test.ts` — gated by
  `RUN_PLATFORM_TENANT_DB_TESTS=1` and the disposable local `codex`
  `*_validation` database guard; exercises real Prisma transactions, unique
  constraints, credential authentication and the migration.
