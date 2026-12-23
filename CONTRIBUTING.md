# Contributing

CrawlSEO is developed for HelloAda / site-agent. Before changing anything, read:

1. [`AGENTS.md`](AGENTS.md): the rules (one app for every tenant, no tenant-specific
   code, flags or config; prove dead code dead before removing it).
2. [`docs/STATE.md`](docs/STATE.md): what the code does today.
3. [`DEVELOPMENT.md`](DEVELOPMENT.md) and [`TESTING.md`](TESTING.md): setup and checks.

Work on a branch in its own worktree, never in `/SEO`. Keep commits small and
logically separate. Before you open a PR: `npx tsc --noEmit` exits 0, `npx vitest run`
passes, and `npm run lint` reports no more problems than on `main`. Update the docs a
change makes wrong in the same PR.

By contributing you agree that your contributions are licensed under the MIT License.
