# Agent Instructions

- **`docs/SPEC.md` is the only plan**: the goal, the rules, who owns what, the
  story-led spine and the build phases. `docs/STATE.md` says what the code does
  today. No other document sets direction; old plans live in git history. When work
  changes direction, change SPEC in the same commit.
- **Start with [the memory index](memory-bank/index.md)** and read only the
  entries relevant to the task. Treat memory as a navigation aid. Check the
  current branch and diff before relying on a handoff. When handing off work,
  replace `active-context.md`, reconcile `progress.md`, and refresh the index
  if the milestone or blockers changed. Append durable decisions with reasons
  to `decisions.md`; supersede old entries by reference. Move completed
  milestones to `memory-bank/archive/`. Keep secrets and customer data out.
- **Wix delivery is HEAD-only**: packets in HEAD and no `BODY_END` mount, then the
  page's title and description with `seo-tags`, then `publish-site --apply` after
  every write, then a check of the live page. Read `docs/wix-delivery.md` and the
  bridge's `docs/PAGE_DELIVERY.md` before changing delivery code.
- **AI is always available**: every model call goes through the Cloudflare AI
  Gateway chain opencode → open-design → commandcode → openrouter. Try
  OpenKodo once before OpenRouter only after OpenCode or CommandCode
  reports exhausted credit or plan allowance. The shared client
  (`lib/ai/provider-chain.ts`, `lib/ai/chat.ts`) moves to the next account
  on a refusal, a quota or an output limit by itself. One account's quota or
  wallet is never a reason to wait, postpone or call AI work blocked: run it and
  read the result. Only a refusal from every account is a failure.
- This project uses Next.js (App Router), TypeScript, Prisma, and Tailwind CSS v4.
  Follow the patterns in `lib/`, `app/` and `components/` before adding new ones.

## AI owns context; code owns facts and contract

SEO is contextual judgment. The model reads the business, the audience, the
query set and the pages, and decides what a topic means. Code must not guess
that meaning. This project already paid for the lesson: anchor groups,
brand-split sanitization, service-term injection, head-term claiming,
place-group patching, page-type inference, page-term coverage and scope
inference each fixed one tenant and became the next tenant's bug.

**The model decides:** what a topic is, its market, its need and its language;
which queries belong to it; the owner page and the page type; the offer key;
whether a brand topic exists; whether a topic is local, national or
international; and the forms buyers search (singular/plural, word order,
synonyms).

**Code decides only:**
- contract shape: a market topic has a need, a local/national topic has a place
  or local-intent phrase, every topic has an owner page and a page type;
- arithmetic: which queries match which topic, what is owned, context-only or
  unowned, distinct volume, word count, whether a page exists;
- transport: batching, sampling with a reported count, rendering.

**Never add a deterministic fallback for a semantic field.** If the model omits
or contradicts a field, reject the topic and re-propose once with the reason.
Do not choose an owner page by path-token overlap, classify a page from a
hardcoded list of `blog`/`product`/`category` words, derive need terms from
query tokens, fuzzy-match an offer key, create a brand topic programmatically,
add plural or word-order variants to the matcher, or infer scope from
`coverageKind` or from the product type.

Normalize only what is a fact in every language: case, accents and whitespace.
Plural agreement, word order and synonyms are the model's job; ask for the
forms buyers search in the prompt. The model knows `lampes artisanales` is the
plural of `lampe artisanale` and `mayan riviera` is `riviera maya`. If it misses
one, the unmapped table shows it and the next proposal includes it. The system
does not need to be perfect; it needs one honest feedback loop.

**Before writing a helper, ask: is this a fact or a judgment?** A judgment
belongs in the prompt or in a contract rejection, not in code. A fact is
allowed. The only loop is the single re-proposal; any other loop must compute a
fact, not decide a meaning.

The test for a structural change: remove the helper and see whether the system
still produces a complete taxonomy, or an honest report of what is missing. If
it produces a guessed taxonomy, the helper was a bandaid.

## Universality is non-negotiable

This is a multi-tenant system. Every rule in `lib/` must work for any tenant,
any language, any market and any business model. No tenant names, domains,
cities, page paths, service words or per-tenant branches. If a rule needs an
exception for one tenant, the rule is wrong: the exception belongs in the
tenant's data (taxonomy, market scope, business knowledge) or in the model's
prompt, not in the code.

The test is a new tenant, not the current four. Add a tenant with a different
language, a different market and a different business model; the code path must
not change. Only the data and the model's context change.

A local fix that makes one tenant better but adds a tenant-shaped branch is
rejected, even when it works. A general rule may still be imperfect for a
tenant; the model and the human review handle that context. Do not encode the
exception.

There is no tenant exception. `lib/delivery/` and its tests still carry
tenant-named Wix packet formats; that is debt (STATE, "Known gaps"). Do not extend
it: new work uses the generic path, and an old format goes when its page is
re-delivered.

## Release identity and deployment

Release steps live in `deploy/README.md`. Worker and MCP slots are immutable
`/SEO/.releases/worker/<full-sha>` directories selected by `current`.
`scripts/start-mcp-production.sh` and `scripts/start-worker-production.sh`
resolve `CRAWLSEO_WORKER_RELEASE_DIR`, unset any inherited
`CRAWLSEO_WORKER_EXPECTED_SHA`, and let `check-worker-release.mjs` derive the
expected SHA from the resolved slot name (like the nightly systemd unit) before
verifying the slot and sourcing its env. Do not store or pass
`CRAWLSEO_WORKER_EXPECTED_SHA` in PM2 ecosystem files, env files, deploy
commands, or runtime environments. After advancing `/SEO/.releases/worker/current`,
reload `crawlseo-mcp` so it starts the new slot and run the worker release smoke
before calling the release done.

## Agent task coordination

Issue and pull-request coordination is optional: use it when the work comes as a
GitHub issue or someone asks for a PR. `docs/agent-coordination.md` has the claim
command and the shared key. Never print or commit the key.

## No silent truncation

Every bound in the research pipeline either processes the whole input (batching
is fine, it is transport) or reports what it dropped. A cap that hides data is a
bug, not a tuning choice: `pages.slice(0, 40)` once hid a real page from the
taxonomy and produced a proposal to create a page that already existed.

- Do not cap a list that decides which topics, pages or evidence the model sees.
  Batch it, or send it whole.
- When a payload bound is unavoidable (model context), name it in a constant,
  and push the dropped count into the run result (`truncations`) so the report
  shows "N items were not sent".
- Selection by relevance (top impressions, latest crawl) is not truncation, but
  it must be stated in the code comment.
- No tenant names, domains, cities, page paths or service words in `lib/`. If a
  value describes one business, it belongs in the database (taxonomy, market
  scope, business knowledge) or in a test fixture.
