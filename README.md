# CrawlSEO

The SEO service behind the weareheadless platform. For each site it maps the pages
onto the owner's accepted brand story, keeps a long-term plan built from the gaps,
and every month measures that plan against Google Search Console and GA4 and
proposes what to do next. Its evidence is first-party (Search Console, GA4, a crawl,
Core Web Vitals) plus one capped monthly bundle of DataForSEO market data. The
owner accepts the work; accepted work goes to delivery (agent tasks, Wix pages,
editorial articles) and is measured.

## Where to read

| You want | Read |
| --- | --- |
| Where it is going, and the rules | [`docs/SPEC.md`](docs/SPEC.md) |
| What the code does today, how it runs, known gaps | [`docs/STATE.md`](docs/STATE.md) |
| Rules for agents and contributors | [`AGENTS.md`](AGENTS.md) |
| Local setup and tests | [`DEVELOPMENT.md`](DEVELOPMENT.md), [`TESTING.md`](TESTING.md) |
| Production release | [`deploy/README.md`](deploy/README.md) |
| Everything else | [`docs/README.md`](docs/README.md) |

## Stack

Next.js 16 (App Router, base path `/crawlseo`, standalone output), React 19,
Prisma 6 on PostgreSQL, Vitest, a TypeScript job worker (`scripts/job-worker.ts`)
and an MCP server (`mcp/`).

## License

MIT, see [LICENSE](LICENSE).
