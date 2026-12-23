# CrawlSEO documentation

- **[SPEC](SPEC.md)**: the only plan. Goal, rules, ownership, the story-led spine,
  build phases and how each is checked.
- **[STATE](STATE.md)**: what the code does today, how it runs, known gaps.

Everything else describes one mechanism and sets no direction. If one disagrees
with SPEC, SPEC wins and the other page is fixed.

## Operations

- [Wix delivery](wix-delivery.md): lanes, packets, `seo-tags`, publish and repair.
- [Editorial article lane](editorial-article-lane.md)
- [Crawl health brief](crawl-health-brief.md)
- [Platform tenant provisioning](platform-tenant-provisioning.md)
- [DataForSEO capability decisions](dataforseo-capability-decisions.md): what we
  buy and why.
- [Agent coordination](agent-coordination.md): optional issue and PR protocol.
- Release: [`../deploy/README.md`](../deploy/README.md); tests:
  [`../TESTING.md`](../TESTING.md).

## Contracts

- [Business knowledge schema](../contracts/business-knowledge-v1.schema.json)
- [Pipeline configuration](pipeline-configuration-contract.md)
- [Opportunity capability ownership](architecture/opportunity-capability-ownership.md)
- [Site-agent connector](site-agent-connector-contract.md)
- [External execution over MCP](external-execution-mcp.md); MCP servers:
  [`../mcp/README.md`](../mcp/README.md)
- AEO: [question set](aeo-question-set-contract.md),
  [observation](aeo-observation-contract.md), [run](aeo-run-contract.md),
  [Google AI Overviews](aeo-google-contract.md),
  [Perplexity](aeo-perplexity-contract.md)
