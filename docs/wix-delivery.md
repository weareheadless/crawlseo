# Wix delivery

The rule for Wix page delivery is the bridge's `docs/PAGE_DELIVERY.md`
(`/home/admin/wix-site-bridge/docs/PAGE_DELIVERY.md`): a page's reviewed copy is
a custom element placed in the Wix page and registered early by a compressed
HEAD packet; there is no `BODY_END` mount; the page title and meta description
are written with `seo-tags`; and `publish-site --apply` runs after every write,
never in parallel with writes, then the live document is checked.

## Current code differences

The code still differs from that rule in two places; both are removed in
`docs/SPEC.md` phase 0:

- `lib/delivery/wix-early-packet.ts` still builds and deploys a site-wide
  `BODY_END` mount (`CrawlSEO page mount — <tag>`), and `createBridgeSnippet` in
  `lib/bridge/client.ts` still defaults `position` to `BODY_END`.
- `publishDeliveredPages` (`lib/delivery/wix-early-packet.ts`) and
  `finalizeDeliveredPage` (`lib/agent-tasks/wix-page.ts`) publish before writing
  `seo-tags`: `publishBridgeSite` runs first, then `setBridgePageSeo` /
  `ensurePageSeo`.

## Delivery lanes

The lane is chosen from the recommendation target in
`lib/agent-tasks/opportunity-task.ts`, never from the tenant:

- a Wix Blog target URL (`/post/...` or `/blog/...`) → **article** (a Wix Blog
  post; no page, packet or mount);
- a new asset (`target.newAsset === true`) or no target URL → **page** (a new
  landing page delivered as a component and early packet);
- an existing target URL → **component** (an update to that page's own component
  source, keeping its packet in step).

## Page task states

```
READY → RUNNING → AWAITING_REVIEW → APPROVED → PUBLISHING → PUBLISHED
                        ↓               ↓
              CHANGES_REQUESTED   AWAITING_TARGET → PUBLISHING
```

- `RUNNING`: the agent writes one fragment per locale (`page.html`, or
  `page.<locale>.html`) in a temporary workspace; it is not a repository change.
- `AWAITING_REVIEW`: the fragment is stored as a task artifact (`page_html`, or
  `page_html:<code>` for a non-default locale) and shown in the task page.
- `CHANGES_REQUESTED`: the fragment failed `pageProblems`; the task returns to
  the agent with the reasons.
- `APPROVED`: every locale's route is probed. A 200 for all locales goes on to
  delivery.
- `AWAITING_TARGET`: a route does not answer yet. The task shows the page route
  to create; a worker re-probes every 15 minutes for up to 96 attempts (24 h),
  then parks the task, and the task page's check button resumes it.
- `PUBLISHING`: the app writes each locale's component source and HEAD early
  packet, and disables any older HTML embed for the route because it would
  replace the page container.
- `PUBLISHED`: the entries read back the stored hash and the rendered document
  contains the element tag. A missing element parks the task in
  `AWAITING_TARGET` instead of failing, because Wix may still serve a cached
  document; the worker re-checks and disables an older embed when it appears.
- `FAILED`: delivery threw; the error is kept on the task alongside the reviewed
  fragment.

## Artifacts (current code)

| Artifact | Written by | Where |
| --- | --- | --- |
| `page.html` / `page.<locale>.html` | the agent | task artifact, one per locale |
| component source | the app | `<repoPath>/src/public/custom-elements/<tag>.js`, committed and pushed |
| early packet | the bridge, via the app | Custom Code, HEAD, ESSENTIAL, all pages, load-once off, route-guarded |
| page mount (current code only) | the bridge, via the app | Custom Code, BODY_END, ESSENTIAL, all pages, load-once off; the rule has no mount |
| `design-notes.md` | the agent | task artifact |
| `navigation.md` + `navigation.json` | the agent | task artifacts; `navigation.json` is applied by `applyNavigationEdit` |

The component renders the copy into the light DOM so it stays in the document
for crawlers; JSON-LD is moved to `document.head` on connect because structured
data inside a custom element is not read. A site without a connected repository
uses the HTML embed fallback lane, which is slower and cannot be registered
early.

### Early packet

- gzip + base64, chunked under **13,500 characters** per entry (Wix rejects an
  entry at 15,000).
- Chunks write indexed slots; any chunk completing the set decompresses it, so
  loading in any order or rerunning on navigation cannot corrupt the payload.
- Each entry guards its route and locale, returns early when
  `?earlyElements=off` is present, and checks `customElements.get` before
  defining the element.
- `loadOnce` is always **false** ("reload on every page"); with load-once on,
  Wix runs the entry only during the initial site render.
- A shorter source disables the packet chunks it no longer needs.
- The page filter is read-only through the API, so entries are site-wide and
  guard themselves; the operator table for the deployed scopes is the site's
  production `PACKET_SCOPES.md` under the bridge's `sites/<alias>/` directory.

## Bridge operations (`lib/bridge/client.ts`)

The bridge is asked to negotiate capabilities before delivery operations. The
client exposes `inspect`, `snippets`, `create-snippet`, `read-embed`,
`write-embed`, `write-packet`, `disable-embed`, `update-snippet`, `seo-tags` and
`publish-site`.

- `create-snippet` creates a Custom Embed (name, HTML file, position, category,
  all-pages flag, load-once, apply); delivery creates packet entries with
  `--position HEAD` and `--load-once false`.
- `write-packet` rewrites one existing `CrawlSEO early packet` or
  `CrawlSEO page mount` entry in place by id, optionally changing load-once; it
  refuses any other name, so a human's embed is never overwritten.
- `write-embed` writes a fragment into a `CrawlSEO`-prefixed embed and
  re-applies the route guard.
- `disable-embed` disables an embed whose name starts with `CrawlSEO`.
- `read-embed` reads an embed by id and returns its stored `htmlSha256`.
- `seo-tags` reads or writes a static page's title and meta description through
  the Wix Item SEO Tags API; dry-run unless `apply`.
- `publish-site` publishes the site's saved revision through the Wix Site
  Publisher API; dry-run unless `apply`.

Retries find earlier entries by their `CrawlSEO` name prefix and rewrite them
rather than creating a second entry.

## Page SEO and publishing

`lib/delivery/page-seo.ts` (`ensurePageSeo`) checks that the page carries its
own title and meta description instead of inheriting a page-type pattern:

- a page with its own values keeps them; a page missing them gets both written,
  from the brief's values when known, otherwise from its copy by the content
  model;
- the copy is read from a rendered document, walking shadow roots;
- the write goes through `seo-tags --apply` (Wix's Item SEO Tags API), and the
  result is read back from the live document, not the API response;
- Wix writes SEO tags for the primary language only. A translated page sets its
  own title, description and `og:*` tags from its component and is verified in a
  rendered document;
- a failure is reported on the delivery result (task error code `SEO_NOT_SET`)
  and never hides a page that already rendered.

`publishDeliveredPages` calls `publish-site --apply`, reads the live documents
for each page's packet key, republishes up to three rounds if an older revision
is still served, and reports `pending` rather than success when it cannot
confirm. The rule requires the publish after the writes and before verification;
the code currently publishes and then writes `seo-tags` (see "Current code
differences"). `wix publish` is never this operation: it pushes the local UI
snapshot.

## Repair and locales

`npm run repair:wix-page -- <taskId> --apply` re-delivers a published component
page from its stored fragment: it regenerates the entries from the current
builders, rewrites them in place, sets load-once off, disables leftover chunks,
and checks the live element. It does not change the task's review state or push
to GitHub.

A site with several locales gets one tag and one packet per locale, because the
guard differs: a path-prefix locale guards its own route; a query locale
(`lang=es`) also requires that query, and the default locale's entry excludes
it; the default locale's entry also answers its explicit prefix (`/fr/...`) but
never another locale's prefix. Each locale's page is written in its language.
