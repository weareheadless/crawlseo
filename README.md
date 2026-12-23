# CrawlSEO

The SEO and search-intelligence service behind HelloAda / site-agent tenants. For
each site it collects first-party evidence (Google Search Console, GA4, a crawl,
Core Web Vitals) and a capped monthly bundle of DataForSEO market data. It turns
that evidence into a scored opportunity board, writes a monthly analyst review
with initiatives the owner accepts, and hands accepted work to delivery (agent
tasks, Wix packets, editorial articles), then measures outcomes.

It started from the open-source CrawlSEO dashboard; the product has since moved
on, and the old README's feature table, Docker instructions and "10 MCP tools"
no longer describe it.

## Where to read

| You want | Read |
| --- | --- |
| What the code does today, how it runs, known gaps | [`docs/STATE.md`](docs/STATE.md) |
| What the product must do (authoritative) | [`docs/crawlseo-product-operating-model.md`](docs/crawlseo-product-operating-model.md) |
| How the board is scored | [`docs/architecture/opportunity-board.md`](docs/architecture/opportunity-board.md) |
| Rules for agents and contributors | [`AGENTS.md`](AGENTS.md) |
| Local setup and tests | [`DEVELOPMENT.md`](DEVELOPMENT.md), [`TESTING.md`](TESTING.md) |
| Production release | [`deploy/README.md`](deploy/README.md) and "Release process" in `docs/STATE.md` |
| The doc index | [`docs/README.md`](docs/README.md) |

## Stack

Next.js 16 (App Router, base path `/crawlseo`, standalone output), React 19,
Prisma 6 on PostgreSQL, Vitest, a TypeScript job worker (`scripts/job-worker.ts`)
and an MCP server (`mcp/`).

## License

MIT, see [LICENSE](LICENSE).
