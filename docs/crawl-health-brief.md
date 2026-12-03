# Crawl health brief

The Crawl health tab (`/sites/[siteId]/crawl`) answers three questions for the
latest completed crawl: what is wrong, what it costs, and how to fix it. It is
not a score dashboard; the score is only the headline above the work queue.

## What the tab shows

1. **Score** — the stored health score, the points lost across all problem
   types, pages audited and issues found.
2. **Fix queue** — one group per issue type, ordered by the points it costs.
   Each group carries the affected page count, severity, the fix, and the URLs
   it applies to.
3. **Coverage** — responses by status, sitemap coverage, and pages the crawl
   could not audit.

A group is actionable, a setup gap, or a crawl gap:

- `fix` — a page or template change. The group lists every affected URL.
- `setup` — CrawlSEO could not run the check (for example, no accepted
  business knowledge for the schema audit). Fix the configuration, not the page.
- `crawl` — the server refused the crawler (HTTP 429). Re-crawl; do not edit the
  page.

A group can contain a mix, so each URL carries its own action. A URL with a real
finding is never hidden behind a setup or recrawl row for the same URL.

## Machine brief

- `GET /api/sites/:siteId/crawl/health` returns the JSON brief: score,
  deductions, every affected URL with its evidence and action, and the fix per
  group. `?format=text` returns a compact prompt.
- MCP clients call `get_crawl_health` with a site id.
- **Copy AI brief** in the tab fetches the same JSON and puts it on the
  clipboard; **Download JSON** saves it.

The page sends the browser a preview (eight URLs per group) and fetches the full
brief on demand, so the page stays small. The count of omitted URLs is stated in
the preview; nothing is dropped silently from the JSON.

## Invariants

- The score and the fix queue are built from the same grouped issue set. If the
  stored score and the stored issues disagree, the tab says so instead of
  presenting two numbers as one.
- Every issue is persisted. The crawler used to cap saved issues at 1000 while
  scoring the uncapped list, which made the score impossible to explain.
- HTTP 429 is a crawl gap, not a broken link. The crawler records the URL as
  not audited and leaves it out of the audited page count.
- The crawl record stores the page cap the run actually used.
