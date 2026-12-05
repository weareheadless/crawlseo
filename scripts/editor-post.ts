/**
 * One tenant's turn, from the editor's brief to a published post.
 *
 * The editor decides what this business posts and describes the medium in its own
 * words. This turns one brief into a post: the desk writes the words from the brief,
 * editorial reads it, and Cicero makes whatever the brief describes.
 *
 *   tsx scripts/editor-post.ts --site <id> --tenant <name> [--dry] [--all] [--index 0]
 *
 * Nothing here chooses a format. If the brief says "a 25-second vertical clip, phone
 * shot, no music", the maker's job is to get as close as the machinery allows and the
 * receipt says what it actually did.
 */
import { db } from "@/lib/db";
import { createCiceroClient } from "@/lib/social/cicero";
import { editorTools, runEditor } from "@/lib/social/editor-agent";
import type { Brief } from "@/lib/social/editor";
import { verifySocialPost, writeSocialCopy } from "@/lib/editorial-service/social";
import { readSiteBrand } from "@/lib/site/brand";
import { readPage } from "@/lib/social/tools";
import { businessKnowledge, readCrawledPage } from "@/lib/social/crawl";
import { methodFor } from "@/lib/social/method";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
// The language is the site's, not a flag. A French atelier was publishing English
// captions because this defaulted to "en" and the timer passed it explicitly.
const localeArg = arg("locale", "");
const slots = Number(arg("slots", "3"));
const dryRun = process.argv.includes("--dry");
const all = process.argv.includes("--all");

type StoredBrief = Brief & {
  /** Set when the brief produced a render: that brief is spent. */
  madeRenderId?: string;
  /** Set when the maker refused it, and why: it is not retried forever. */
  refused?: string;
};

type Store = { weeks: Array<{ decidedAt: string; briefs: StoredBrief[] }> };

function path(): string {
  return `/CICERO/brands/${tenant}/social/briefs.json`;
}

function load(): Store {
  if (!existsSync(path())) return { weeks: [] };
  try {
    return JSON.parse(readFileSync(path(), "utf8")) as Store;
  } catch {
    return { weeks: [] };
  }
}

function save(store: Store): void {
  mkdirSync(`/CICERO/brands/${tenant}/social`, { recursive: true });
  writeFileSync(path(), JSON.stringify(store, null, 2), "utf8");
}

async function main(): Promise<void> {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true } });
  if (!site?.projectId) throw new Error(`site ${siteId} has no project`);
  const brand = await readSiteBrand(db, siteId);
  const persona = (brand?.brand?.persona ?? {}) as any;
  const profile = await db.siteProfile.findUnique({
    where: { siteId },
    select: { language: true },
  });
  const locale = localeArg || profile?.language || "en";

  // A week's briefs are planned once and spent one at a time. Re-running the editor
  // on every tick paid for three briefs and threw two away, and a plan that is
  // re-planned each slot has planned nothing.
  const earlier = load();
  const planned = earlier.weeks[0];
  const sameWeek =
    planned &&
    Date.now() - Date.parse(planned.decidedAt) < 7 * 24 * 60 * 60 * 1000;
  const pendingIndex = (sameWeek ? planned.briefs : []).findIndex(
    (brief) => !brief.madeRenderId && !brief.refused,
  );
  if (pendingIndex >= 0 && !process.argv.includes("--replan")) {
    const pendingBrief = earlier.weeks[0].briefs[pendingIndex];
    console.log(JSON.stringify({ stage: "reuse", subject: pendingBrief.subject.slice(0, 90) }, null, 2));
    await makeOne(pendingBrief, brand, site.projectId, earlier, pendingIndex, locale);
    await db.$disconnect();
    return;
  }

  const history = await createCiceroClient({ siteId }).history(10).catch(() => ({ items: [], thisWeek: 0 }));
  const tools = await editorTools({ siteId, tenant, projectId: site.projectId, photoDir: `/CICERO/brands/${tenant}/content` });

  const knowledge = await businessKnowledge(site.projectId).catch(() => "");
  const { result, dropped, transcript } = await runEditor({
    business: [
      [brand?.brand?.name ?? tenant, persona.positioning ?? ""].filter(Boolean).join(" — "),
      knowledge ? `\nWhat CrawlSEO knows about it:\n${knowledge}` : "",
    ].join(""),
    audience: persona.audience ?? "",
    voice: (brand?.brand?.voice as any)?.sample ?? "",
    feed: history.items.map((item) => ({
      when: item.createdAt?.slice(0, 10) ?? "",
      shape: item.shape,
      subject: item.subject,
      angle: item.angle,
    })),
    queued: [],
    slots,
    tools,
  });

  console.log(JSON.stringify({ stage: "transcript", steps: transcript }, null, 2));
  console.log(JSON.stringify({ stage: "briefs", hold: result.hold, result, dropped }, null, 2));
  if (result.hold) {
    await db.$disconnect();
    return;
  }

  const store = load();
  store.weeks.unshift({ decidedAt: new Date().toISOString(), briefs: result.briefs });
  store.weeks = store.weeks.slice(0, 6);
  save(store);

  const pending = all ? result.briefs : result.briefs.slice(0, 1);
  for (const brief of pending) {
    await makeOne(brief, brand, site.projectId, store, result.briefs.indexOf(brief), locale);
  }
  await db.$disconnect();
}

async function makeOne(
  brief: Brief,
  brand: any,
  projectId: string,
  store: Store,
  index: number,
  locale: string,
): Promise<void> {
  console.log(JSON.stringify({ stage: "making", brief: { subject: brief.subject, medium: brief.medium, assets: brief.assets, ratio: brief.ratio } }, null, 2));

  // What the editor read, read again for the copy: the sources it named are the
  // evidence the desk is allowed to use.
  const pages = [];
  for (const source of brief.sources.filter((s) => s.startsWith("http"))) {
    const page = await readCrawledPage(siteId, source, (live) => readPage(live)).catch(() => null);
    if (page) pages.push(page);
  }
  // The desk writes from the page's prose, not its meta description. A description is
  // one sentence written for a search result; a post built from it can only restate
  // marketing, and that is why an instructor's post read like a stranger's guess.
  // Every line the page states, in order, not a sample of long ones. Dropping short
  // lines dropped the stat blocks ("154", "99", "AIDA2") and the desk then rebuilt
  // those figures from prose — true numbers it could not cite. Nothing is filtered:
  // the page is the business's own statement and the desk decides what matters.
  const evidence = pages.flatMap((page) =>
    (page.text || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => ({ text: line, source_url: page.url })),
  );

  // What this business actually teaches, from the pages the crawl read: the method,
  // its steps and its rules. Without it the desk is a copywriter summarising a web
  // page; with it, the desk writes as the practitioner who wrote the page.
  const method = await methodFor({
    projectId,
    subject: brief.subject,
    sourceUrls: brief.sources.filter((source) => source.startsWith("http")),
  }).catch(() => null);

  // The desk writes, the check reads. When the check holds a post, the desk gets the
  // list once and fixes the post its own way — cut the line, cite the page, or say it
  // without the figure. The check never rewrites anything itself.
  let feedback = "";
  let verification: any = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
  const written = await writeSocialCopy({
    tenant,
    locale,
    subject: brief.subject,
    angle: brief.reason || brief.subject,
    voice: { tone: brand?.voice?.tone ?? [], sample: brand?.voice?.sample ?? "" },
    brand: { name: brand?.name ?? tenant, persona: brand?.persona },
    evidence,
    research: pages.map((page) => ({
      theme: page.title,
      summary: page.description,
      // What the page actually says, so a claim can be argued rather than paraphrased.
      passages: (page.text || "").split("\n").map((line) => line.trim()).filter(Boolean),
    })),
    page: { url: brief.link, title: pages[0]?.title ?? "", description: pages[0]?.description ?? "" },
    recentCaptions: [],
    medium: feedback ? `${brief.medium}\n\n${feedback}` : brief.medium,
    captionJob: brief.caption,
    method: method ?? undefined,
  });
  if (written.outcome !== "written") {
    console.log(JSON.stringify({ stage: "copy-refused", written }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ stage: "copy", attempt, copy: written.copy }, null, 2));

  const copy = { ...written.copy, caption: brief.link ? `${written.copy.caption.trim()}\n\n${brief.link}` : written.copy.caption.trim() };
  verification = await verifySocialPost({
    tenant,
    locale,
    voice: "default",
    subject: brief.subject,
    page_url: brief.link,
    angle: brief.reason || brief.subject,
    copy,
    images: [{ name: brief.subject, alt: brief.subject, provenance: "own_photo" }],
    representation: "represented",
    claims: evidence,
    research: pages.map((page) => ({
      theme: page.title,
      summary: page.description,
      passages: (page.text || "").split("\n").map((line) => line.trim()).filter(Boolean),
    })),
    // The key names this copy, not only this subject: a rewritten post is a different
    // post, and keying by subject alone replayed the first verdict on new words.
    idempotencyKey: `editor:${siteId}:${brief.subject.slice(0, 40)}:${createHash("sha256")
      .update(JSON.stringify(copy))
      .digest("hex")
      .slice(0, 12)}`,
  });
  const issues: Array<{ code?: string; detail?: string }> = (verification as any).issues ?? [];
  console.log(JSON.stringify({ stage: "editorial", attempt, state: verification.state, issues }, null, 2));
  if (verification.state === "verified") break;
  feedback =
    "The fact check held your previous version for these lines:\n" +
    issues.map((issue) => `- ${issue.detail ?? issue.code ?? ""}`).join("\n") +
    "\nEvery figure needs the page it comes from. Fix it your own way: cite the page, or say it without the figure.";
  }
  if (verification?.state !== "verified") {
    process.exitCode = 1;
    return;
  }

  const artifact = verification.artifact;
  // The pictures the editor chose, and only those. Scraping every page it read used
  // to attach photographs to posts that had asked for none, and the maker then refused
  // the post because the picture it was handed did not show the subject.
  const described = new Map<string, string>();
  for (const page of pages) {
    for (const image of page.images ?? []) described.set(image.url, image.alt || "");
  }
  const photos = (brief.photos ?? []).map((url) => ({
    url,
    alt: described.get(url) || brief.subject,
    credit: "",
  }));

  const payload = {
    id: artifact.id,
    channel: "facebook_page" as const,
    locale,
    page_url: brief.link,
    subject: brief.subject,
    copy: {
      kicker: artifact.social.kicker,
      headline: artifact.social.headline,
      subline: artifact.social.subline,
      caption: artifact.social.caption,
      facts: artifact.social.facts,
    },
    // The pictures the editor's own sources show, and nothing invented. A medium of
    // type and drawn lines carries no photograph at all, and a fallback picture from
    // another tenant is worse than none: the maker would judge a photograph the post
    // never asked for.
    assets: photos.map((photo) => ({ url: photo.url, alt: photo.alt, credit: "" })),
    content_hash: artifact.contentHash,
  };

  const cicero = createCiceroClient({ siteId });
  const post = await cicero.post({
    artifact: payload,
    beats: Math.min(Math.max(brief.assets || 4, 3), 7),
    research: pages.map((page) => ({
      theme: page.title,
      summary: page.description,
      passages: (page.text || "").split("\n").map((line) => line.trim()).filter(Boolean),
    })),
    brief: {
      subject: brief.subject,
      medium: brief.medium,
      assets: brief.assets,
      ratio: brief.ratio,
      caption: brief.caption,
      reason: brief.reason,
      // The pictures the editor chose, so the maker attaches exactly these and not
      // every picture on every page it read.
      photos: brief.photos ?? [],
    },
  });
  console.log(JSON.stringify({ stage: "post", post }, null, 2));
  if (post.outcome !== "rendered") {
    // A refusal is a fact about the brief, not a transient fault: it is recorded so
    // the week moves on instead of asking the same refused thing every tick.
    if (store.weeks[0]?.briefs[index]) {
      store.weeks[0].briefs[index].refused = String(post.detail ?? post.code ?? "refused").slice(0, 300);
      save(store);
    }
    process.exitCode = 1;
    return;
  }
  // The brief is spent when it produced a render.
  if (store.weeks[0]?.briefs[index]) {
    store.weeks[0].briefs[index].madeRenderId = post.renderId;
    save(store);
  }

  if (dryRun) {
    console.log(JSON.stringify({ stage: "would-publish", renderId: post.renderId, shape: post.shape }));
    return;
  }
  const published = await cicero.publish({
    renderId: post.renderId,
    idempotencyKey: `editor:${siteId}:${post.renderId}`,
    draft: false,
    alsoInstagram: true,
  });
  console.log(JSON.stringify({ stage: "publish", published }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(`stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
