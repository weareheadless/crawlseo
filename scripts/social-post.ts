/**
 * One tenant's turn in the cycle: run the feed manager, then make the post it asked
 * for.
 *
 * The manager decides what this feed needs next — or holds — and this executes the
 * first decision that is still pending. Everything the manager produces is written to
 * disk under the brand, so a decision survives a restart, a run can be inspected
 * after the fact, and a slot that failed is retried rather than silently lost.
 *
 *   tsx scripts/social-post.ts --site <id> --tenant <name> [--beats 4]
 *
 * The shape is not chosen here. The manager chose it; the maker may still find the
 * material cannot carry it, and says so in the receipt.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { db } from "@/lib/db";
import { bundle } from "@/lib/social/bundle-for-prompt";
import { createCiceroClient } from "@/lib/social/cicero";
import { managerBrief, parseDecision, type Decision, type ManagerInput } from "@/lib/social/manager";
import { extractFacts, type Fact } from "@/lib/social/facts";
import { plannerConfig } from "@/lib/social/plan";
import { writeSocialCopy, verifySocialPost } from "@/lib/editorial-service/social";
import { readPage } from "@/lib/social/tools";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const beats = Number(arg("beats", "4"));
const locale = arg("locale", "en");
// A dry run decides and renders but publishes nothing: it is how a week is read
// before it is posted, and how a lane is tested without spending the Page.
const dryRun = process.argv.includes("--dry");
// Make every decision of this week, not only the first: a simulated week.
const all = process.argv.includes("--all");

type Stored = {
  /** The week's decisions, newest first. One per run of the manager. */
  weeks: Array<{
    decidedAt: string;
    hold: boolean;
    reason?: string;
    decisions: Array<Decision & { madeRenderId?: string }>;
  }>;
};

function storePath(): string {
  return `/CICERO/brands/${tenant}/social/decisions.json`;
}

function load(): Stored {
  const path = storePath();
  if (!existsSync(path)) return { weeks: [] };
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Stored;
  } catch {
    return { weeks: [] };
  }
}

function save(store: Stored): void {
  const path = storePath();
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  writeFileSync(path, JSON.stringify(store, null, 2), "utf8");
}

async function decide(input: Awaited<ReturnType<typeof bundle>>, slots: number): Promise<ManagerInput> {
  const config = plannerConfig();
  if (!config) throw new Error("the planner is not configured");

  const client = createCiceroClient({ siteId });
  const history = await client.history(10).catch(() => ({ items: [], thisWeek: 0 }));
  const scheduled = await collectQueued();

  const facts: Fact[] = input.crawl.flatMap((page: any) =>
    extractFacts([page.title, page.description, page.text].filter(Boolean).join(". "), page.url),
  );
  for (const page of input.crawl as any[]) {
    for (const step of page.steps ?? []) {
      facts.push({ value: "", unit: "step", kind: "step", text: step, sourceUrl: page.url, asOf: null });
    }
    for (const rule of page.rules ?? []) {
      facts.push({ value: "", unit: "rule", kind: "rule", text: rule, sourceUrl: page.url, asOf: null });
    }
  }

  return {
    feed: history.items.map((item) => ({
      subject: item.subject,
      shape: item.shape,
      angle: item.angle,
      pageUrl: item.pageUrl,
      publishedAt: item.createdAt ? item.createdAt.slice(0, 10) : null,
    })),
    queued: scheduled,
    facts,
    slots,
    today: new Date().toISOString().slice(0, 10),
    material: {
      brand: `${input.brand.name ?? tenant} — ${input.brand.persona?.positioning ?? ""}`,
      audience: input.brand.persona?.audience ?? "",
      points: [
        ...(input.brand.services ?? []),
        ...(input.brand.topics ?? []),
        ...input.crawl.map((page: any) => page.title).filter(Boolean).slice(0, 20),
      ],
      teaches: input.crawl
        .filter((page: any) => page.teaches)
        .slice(0, 20)
        .map((page: any) => `${page.url}: ${page.teaches}`),
      findings: input.research.map((finding) => ({
        theme: finding.theme,
        summary: finding.summary,
        confidence: finding.confidence,
      })),
      pages: input.crawl.map((page: any) => ({ url: page.url, title: page.title ?? page.url })),
      photographs: input.crawl.flatMap((page: any) =>
        (page.images ?? []).map((image: any) => ({ url: image.url, shows: image.alt, pageUrl: page.url })),
      ),
    },
  };
}

/** Posts the Page already holds for a time: a queued post is not a free slot. */
async function collectQueued(): Promise<Array<{ subject: string; shape: string; scheduledFor: string }>> {
  const directory = `/CICERO/brands/${tenant}/social/publications`;
  const { readdirSync } = await import("node:fs");
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(`${directory}/${name}`, "utf8")))
    .filter((receipt) => receipt.status === "scheduled")
    .map((receipt) => ({
      subject: String(receipt.caption ?? "").split("\n")[0].slice(0, 80),
      shape: "scheduled",
      scheduledFor: String(receipt.scheduled_for ?? ""),
    }));
}

async function ask(input: ManagerInput): Promise<{ hold: boolean; reason?: string; decisions: Decision[]; needs: string[]; dropped: string[] }> {
  const config = plannerConfig();
  if (!config) throw new Error("the planner is not configured");
  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      temperature: 0.4,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: (await import("@/lib/social/manager")).SYSTEM },
        { role: "user", content: managerBrief(input) },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body: any = await response.json();
  const raw = String(body?.choices?.[0]?.message?.content ?? "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0) throw new Error("the manager returned nothing");
  const parsed = parseDecision(JSON.parse(raw.slice(start, end + 1)), input);
  if (parsed.result.hold) {
    return { hold: true, reason: parsed.result.reason, decisions: [], needs: [], dropped: parsed.dropped };
  }
  return { hold: false, decisions: parsed.result.decisions, needs: parsed.result.needs, dropped: parsed.dropped };
}

/** The decision to make now: the first that this feed has not already made. */
function nextDecision(store: Stored, decisions: Decision[]): Decision | null {
  // A decision counts as made when it produced a render. A run that failed earlier
  // left no render, so its decision is still pending and is tried again.
  const made = new Set(
    store.weeks.flatMap((week) =>
      week.decisions.filter((d) => d.madeRenderId).map((d) => `${d.subject}@${d.when}`),
    ),
  );
  return decisions.find((decision) => !made.has(`${decision.subject}@${decision.when}`)) ?? null;
}

async function main(): Promise<void> {
  if (!siteId || !tenant) throw new Error("usage: --site <id> --tenant <name>");

  const input = await bundle(db, siteId, tenant, `/CICERO/brands/${tenant}/content`);
  const managerInput = await decide(input, 3);
  const answer = await ask(managerInput);

  const store = load();
  const decidedAt = new Date().toISOString();
  store.weeks.unshift({
    decidedAt,
    hold: answer.hold,
    reason: answer.reason,
    decisions: answer.decisions,
  });
  store.weeks = store.weeks.slice(0, 8);
  save(store);

  if (answer.hold) {
    console.log(JSON.stringify({ stage: "hold", reason: answer.reason, needs: answer.needs }, null, 2));
    await db.$disconnect();
    return;
  }
  console.log(JSON.stringify({ stage: "week", decisions: answer.decisions, needs: answer.needs, dropped: answer.dropped }, null, 2));

  const pending = all ? answer.decisions : [nextDecision(store, answer.decisions)].filter(Boolean);
  if (pending.length === 0) {
    console.log(JSON.stringify({ stage: "nothing-left", detail: "every decision in this week has been made" }));
    await db.$disconnect();
    return;
  }
  for (const decision of pending as Decision[]) {
    await makeOne(decision, input, managerInput, store, dryRun);
  }
  await db.$disconnect();
}

async function makeOne(
  decision: Decision,
  input: Awaited<ReturnType<typeof bundle>>,
  managerInput: ManagerInput,
  store: Stored,
  dryRun: boolean,
): Promise<void> {
  console.log(JSON.stringify({ stage: "making", decision, dry: dryRun }, null, 2));

  // The brief is the decision: subject, page or none, and the link policy. The desk
  // writes the words and Cicero finds the angle, exactly as before.
  const promoted = decision.pageUrl ? await readPage(decision.pageUrl).catch(() => null) : null;
  const written = await writeSocialCopy({
    tenant,
    locale,
    subject: decision.subject,
    angle: decision.subject,
    voice: {
      tone: (input.brand as any).tone ?? [],
      sample: (input.brand as any).voiceSample ?? "",
    },
    brand: { name: input.brand.name, persona: input.brand.persona },
    evidence: decision.pageUrl && promoted
      ? [{ text: promoted.description || promoted.title, source_url: decision.pageUrl }]
      : [],
    research: input.research.map((finding) => ({
      theme: finding.theme,
      summary: finding.summary,
      passages: (finding.evidence ?? []).map((item) => item.excerpt).filter(Boolean),
    })),
    page: { url: decision.pageUrl, title: promoted?.title ?? "", description: promoted?.description ?? "" },
    recentCaptions: input.recentCaptions,
  });
  if (written.outcome !== "written") {
    console.log(JSON.stringify({ stage: "copy-refused", written }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ stage: "copy", written }, null, 2));

  const copy = {
    ...written.copy,
    caption: decision.pageUrl
      ? `${written.copy.caption.trim()}\n\n${decision.pageUrl}`
      : written.copy.caption.trim(),
  };

  const verification = await verifySocialPost({
    tenant,
    locale,
    voice: "default",
    subject: decision.subject,
    page_url: decision.pageUrl,
    angle: decision.subject,
    copy,
    images: [{ name: "decision", alt: decision.subject, provenance: "own_photo" }],
    representation: "represented",
    claims: decision.pageUrl && promoted
      ? [{ text: promoted.description || promoted.title, source_url: decision.pageUrl }]
      : [],
    research: input.research.map((finding) => ({
      theme: finding.theme,
      summary: finding.summary,
      passages: (finding.evidence ?? []).map((item) => item.excerpt).filter(Boolean),
    })),
    idempotencyKey: `manager:${siteId}:${decision.when}:${decision.subject.slice(0, 40)}`,
  });
  console.log(JSON.stringify({ stage: "editorial", verification }, null, 2));
  if (verification.state !== "verified") {
    console.log(JSON.stringify({ stage: "held", verification }, null, 2));
    process.exitCode = 1;
    return;
  }

  const artifact = verification.artifact;
  const photos = (managerInput.material.photographs ?? []).filter((photo) =>
    photo.url.startsWith("http"),
  );
  const shelf = (input.photos ?? []).slice(0, 3);
  const assets = photos.length
    ? photos.slice(0, 3).map((photo) => ({ url: photo.url, alt: photo.shows, credit: "" }))
    : shelf.map((photo) => ({ path: `content/${photo.file}`, alt: photo.description, credit: "" }));

  const payload = {
    id: artifact.id,
    channel: "facebook_page" as const,
    locale,
    page_url: decision.pageUrl,
    subject: decision.subject,
    copy: {
      kicker: artifact.social.kicker,
      headline: artifact.social.headline,
      subline: artifact.social.subline,
      caption: artifact.social.caption,
      facts: artifact.social.facts,
    },
    assets,
    content_hash: artifact.contentHash,
  };

  const cicero = createCiceroClient({ siteId });
  const post = await cicero.post({ artifact: payload, beats, research: input.research.map((finding) => ({
    theme: finding.theme,
    summary: finding.summary,
    passages: (finding.evidence ?? []).map((item) => item.excerpt).filter(Boolean),
  })) });
  console.log(JSON.stringify({ stage: "post", post }, null, 2));
  if (post.outcome !== "rendered") {
    process.exitCode = 1;
    return;
  }
  if (dryRun) {
    console.log(JSON.stringify({ stage: "would-publish", renderId: post.renderId, shape: post.shape }));
    return;
  }

  const published = await cicero.publish({
    renderId: post.renderId,
    idempotencyKey: `manager:${siteId}:${post.renderId}`,
    draft: false,
    alsoInstagram: true,
  });
  console.log(JSON.stringify({ stage: "publish", published }, null, 2));

  // The decision is marked made by the render it produced, so the next run moves on.
  store.weeks[0].decisions = store.weeks[0].decisions.map((item) =>
    item.subject === decision.subject && item.when === decision.when
      ? { ...item, madeRenderId: post.renderId, dryRun }
      : item,
  );
  save(store);
}

void main().catch((error: unknown) => {
  console.error(`stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
