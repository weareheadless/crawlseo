# Handoff · 2026-12-29

Branch: `feat/marketing-intelligence`. Phase 1 work is still in the working
tree. Check `git status -sb`, `git diff --stat origin/main` and
`git ls-files --others --exclude-standard` before resuming. A fresh checkout
may lack uncommitted files.

**Next:** test the model payload in
`tests/research-synthesizer-truncations.test.ts`. Use two queries for one
URL. Assert separate rank types and provenance, no private provider fields,
and no publication date inferred from the observation. Then exercise takeover
and wrapped dispatch loss in `tests/research-unsupported-provider.test.ts`.

**Open changes relevant to that test:**

- `lib/research/evidence.ts` defines `synthesisSourceSelect` for fresh saves
  in `lib/research/service.ts` and takeover reads in `lib/research/runner.ts`.
- `lib/research/synthesizer.ts` projects allowed observation fields into
  the prompt. Check against `lib/research/providers/dataforseo-competitor.ts`
  and `lib/research/providers/stored-competitor-sources.ts`.
- `tests/research-source-reuse-postgres.integration.test.ts` passed 5/5
  on disposable PostgreSQL with mocked providers. This proves the runner
  passes metadata to synthesis; the model input needs its own assertion.

Other open changes span scheduling, acquisition, ownership, delivery,
`prisma/schema.prisma`, seven migrations under `prisma/migrations/`, and
`docs/STATE.md`. Review untracked files before staging. Keep verification
isolated from production. Replace this handoff when the focus changes.
