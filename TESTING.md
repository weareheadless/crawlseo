# Testing

## The suite

```bash
npx tsc --noEmit     # typecheck; must exit 0
npm run lint         # eslint; the repository is not lint-clean yet, do not add to it
npx vitest run       # unit and source-scan tests
```

Vitest runs everything under `tests/` (`vitest.config.ts` excludes release slots,
deploy checkouts and agent worktrees). Most tests mock `@/lib/db`; none needs a
database by default.

The pass and skip counts come from the run itself. The skipped files are the
Postgres integration tests below.

When you change `contracts/business-knowledge-v1.schema.json` or its fixtures, also
run `python3 contracts/check_business_knowledge_v1.py` (needs `jsonschema`): it reads
the fixtures the way a Python consumer of the published contract would.

## Postgres integration tests

`tests/*-postgres.integration.test.ts` run only when their flag is set and
`DATABASE_URL` points at a disposable database (several also require a specific
`?schema=` name and refuse otherwise; read each file's header). Flags:

`RUN_BUSINESS_KNOWLEDGE_DB_TESTS`, `RUN_CONTENT_DRAFT_DB_TESTS`,
`RUN_CUSTOMER_REC_DB_TESTS`, `RUN_MONTHLY_BUNDLE_DB_TESTS`,
`RUN_MONTHLY_INTERVENTION_HANDOFF_DB_TESTS`, `RUN_PLATFORM_TENANT_DB_TESTS`,
`RUN_PROJECT_REGISTRATION_DB_TESTS`, `RUN_RESEARCH_SOURCE_DB_TESTS`,
`RUN_UI018_DB_TESTS`, `RUN_UI019_DB_TESTS`.

```bash
DATABASE_URL='postgresql://…/crawlseo_test?schema=<name>' RUN_BUSINESS_KNOWLEDGE_DB_TESTS=1 \
  npx vitest run tests/business-knowledge-postgres.integration.test.ts
```

Never run them against production.

## Source-scan tests

Some tests read the source tree instead of executing it: for example
`legacy-freeze-writers`, `evidence-dimensions-declared`, `wave6-cleanup-ledger` and
`ds02-mcp-tools-guard`. When you add or delete a writer, their counts or inline
snapshots change. Update the snapshot (`npx vitest run -u <file>`) only after
checking that the new count matches the change you made.

## Production checks

After a release, follow the smoke in `deploy/README.md` and check
`https://crawlseo.helloada.app/crawlseo/api/health`. Do not measure performance
with Lighthouse on the shared host.
