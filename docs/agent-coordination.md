# Agent task coordination

Optional. Use it when work comes as a GitHub issue or someone asks for a pull
request; direct work in a session needs none of it. Direction comes from
[`SPEC.md`](SPEC.md), never from an issue or a board.

The protocol and manager commands are the
[shared coordinator](https://github.com/weareheadless/site-agent/blob/21f1bc35e1fd9ebb537667489ce41d5370cdc13a/docs/agent-coordination.md);
this repository pins it and keeps no coordinator of its own. A claim names the
issue, the real run ID, the branch, the scope and the baseline; keep an early draft
PR (template in `.github/PULL_REQUEST_TEMPLATE.md`), report the tests you actually
ran, and stop before merge or deployment. Claims are exclusive per issue. Merged
does not mean verified, and nothing here authorizes a release.

## Shared GitHub key on this host

The key is `GITHUB_PROJECTS_TOKEN` in `/SOCIAL/configs/github.env`. Load it as
`GH_TOKEN` without printing it:

```bash
set +x; set -a; . /SOCIAL/configs/github.env; set +a
export GH_TOKEN="${GITHUB_PROJECTS_TOKEN:?missing}"
```

Never print it, put it in an `.env` file or commit it.

## Claim

From the pinned copy of Site-Agent `21f1bc35` at `/SEO/.agent-tools/site-agent`
(its git link is broken, so `git` cannot confirm the commit), with the run ID,
baseline, branch and scope in a plan file:

```bash
node /SEO/.agent-tools/site-agent/tools/agent-coordination/cli.mjs claim --plan /path/to/plan.json --dry-run
node /SEO/.agent-tools/site-agent/tools/agent-coordination/cli.mjs claim --plan /path/to/plan.json
```
