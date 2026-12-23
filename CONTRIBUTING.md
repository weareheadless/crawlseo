# Contributing

CrawlSEO is developed for the weareheadless platform. Before changing anything, read:

1. [`docs/SPEC.md`](docs/SPEC.md): where it is going, the rules and the build phases.
2. [`AGENTS.md`](AGENTS.md): how to work in the code (one app for every tenant, no
   tenant-specific code, flags or config; prove dead code dead before removing it).
3. [`docs/STATE.md`](docs/STATE.md): what the code does today.
4. [`DEVELOPMENT.md`](DEVELOPMENT.md) and [`TESTING.md`](TESTING.md): setup and checks.

Work on a branch in its own worktree, never in `/SEO`. Keep commits small and
logically separate. Before you open a PR: `npx tsc --noEmit` exits 0, `npx vitest run`
passes, and `npm run lint` reports no more problems than on `main`. Update the docs a
change makes wrong in the same PR, and SPEC when the change moves the direction.

By contributing you agree that your contributions are licensed under the MIT License.
