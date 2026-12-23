# CrawlSEO development

For what the system does and how production runs, read
[`docs/SPEC.md`](docs/SPEC.md) and [`docs/STATE.md`](docs/STATE.md) first. Rules for changes are in
[`AGENTS.md`](AGENTS.md).

## Setup

Prerequisites: Node.js 20+, PostgreSQL 16 (the `db` service in
`docker-compose.yml` is enough for local work).

```bash
npm ci
cp .env.example .env.local     # set DATABASE_URL, AUTH_SECRET, CREDENTIAL_ENCRYPTION_KEY
docker compose up -d db        # or point DATABASE_URL at your own Postgres
npx prisma migrate deploy      # apply the checked-in migrations
npx prisma generate
npm run dev                    # http://localhost:3000/crawlseo
```

The app is served under the base path `/crawlseo` (`next.config.ts`); `/` returns
404 by design.

Never point a local checkout at the production database, and never build in `/SEO`
(see `deploy/README.md`).

### Signing in

Authentication is local (`lib/local-auth.ts`, `lib/session-helper.ts`). Create or
reset a password user with:

```bash
LOCAL_AUTH_EMAIL=you@example.com LOCAL_AUTH_PASSWORD=... npx tsx scripts/set-local-password.ts
```

Google sign-in and the Search Console / GA4 connection use the handler in
`app/api/auth/[...nextauth]/route.ts` (the path is historical; next-auth is not a
dependency). It needs `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and
`GOOGLE_OAUTH_REDIRECT_URI` when the default
(`<NEXTAUTH_URL origin>/api/auth/callback/google`) is not reachable.

Demo data: `npm run seed:demo` and `npm run seed:demo:clean`.

## Layout

| Path | What |
| --- | --- |
| `app/(dashboard)/` | Owner UI: sites, opportunities, business knowledge, research, delivery |
| `app/api/` | Session API, `connector/v1` (site-agent), `internal/platform` (platform service), `projects/knowledge` (business knowledge) |
| `lib/` | Domain code; `docs/STATE.md` maps each directory |
| `mcp/` | `server.ts` (stdio, site tools), `project-tools.ts` + `http-server.ts` (project MCP on 3006) |
| `scripts/` | Worker (`job-worker.ts`), production launchers and stagers, operator CLIs |
| `prisma/` | Schema and migrations |
| `contracts/`, `examples/` | Published business-knowledge v1 contract and fixtures |
| `deploy/` | PM2 ecosystem and release instructions |

## Common commands

| Command | Does |
| --- | --- |
| `npm run dev` | Next dev server |
| `npm run build` | Production build (standalone) |
| `npx tsc --noEmit` | Typecheck |
| `npm run lint` | ESLint |
| `npm test` | Vitest, see `TESTING.md` |
| `npm run worker` | Job worker against `DATABASE_URL` |
| `npm run cycle` | Site cycle for one site (`scripts/site-cycle.ts`) |
| `npm run provision:project` | Provision a project from env (`scripts/provision-project.ts`) |
| `npm run tenant` | Tenant CLI (`scripts/tenant.ts`) |

The full list is in `package.json`. Most scripts are operator tools that read
`DATABASE_URL` and write to it; read the header of a script before running it.

## Environment

`.env.example` lists the minimum. Everything the code reads is in `process.env.*`
references; the AI provider chain (`LLM_*`, `ANALYST_LLM_*`, `CONTENT_LLM_*`), the
DataForSEO account (`CRAWLSEO_DATAFORSEO_*`), the editorial service
(`EDITORIAL_URL`, `EDITORIAL_TOKEN`) and the platform tokens
(`INTERNAL_SERVICE_TOKEN`, `SITE_INTEL_INTERNAL_TOKEN`, `CRAWLSEO_SERVICE_TOKEN`) are
the groups that matter. `POSTGRES_*` are used only by `docker-compose.yml`.
