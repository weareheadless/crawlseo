# Handoff · 2026-12-29

`feat/marketing-intelligence` · [draft #314](https://github.com/weareheadless/crawlseo/pull/314).
Check the branch, diff and current PR checks before resuming. Phase 1 local
proof at `72d10b9` is recorded in [#310](https://github.com/weareheadless/crawlseo/issues/310).
The release smoke covers that SHA only. Keep production and paid calls out of replay.

The next change feeds scoped competitive history to `plan-context.ts` through
`plan-competition.ts`. An omitted article can be retrieved by URL through
`lookupCompetitiveObservations`. Investigators still need a way to request
more evidence during a run. Carry open questions, uncertainty and inventory
coverage across cycles under #298. Test historical cutoffs and sibling sites.
Avoid loading all historical payloads into memory as the inventory grows.
