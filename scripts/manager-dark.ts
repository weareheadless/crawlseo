/**
 * The feed decision, dark: read the real feed and the real material, ask the
 * manager, print what it decided. Nothing is rendered, published or spent beyond
 * one text call.
 *
 *   npx tsx scripts/manager-dark.ts --site <id> --tenant <name> --photos <dir>
 */

import { db } from "@/lib/db";
import { bundle } from "@/lib/social/bundle-for-prompt";
import { managerBrief, parseDecision, type ManagerInput } from "@/lib/social/manager";
import { extractFacts, type Fact } from "@/lib/social/facts";
import { ciceroConfig } from "@/lib/social/cicero";
import { plannerConfig } from "@/lib/social/plan";
import { existsSync, readdirSync, readFileSync } from "node:fs";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const photoDir = arg("photos");
const slots = Number(arg("slots", "3"));

async function main() {
  const input = await bundle(db, siteId, tenant, photoDir || `/CICERO/brands/${tenant}/content`);
  const config = ciceroConfig();
  if (!config) throw new Error("Cicero is not configured");

  const response = await fetch(`${config.url}/v1/social/renders?limit=10`, {
    headers: { authorization: `Bearer ${config.token}`, "x-crawlseo-site-id": siteId },
  });
  const history: any = await response.json();
  const feed = (history.items ?? []).map((item: any) => ({
    subject: String(item.subject ?? ""),
    shape: String(item.shape ?? ""),
    angle: String(item.angle ?? ""),
    pageUrl: String(item.page_url ?? ""),
    publishedAt: item.created_at ? String(item.created_at).slice(0, 10) : null,
  }));

  // What the Page already holds for a time: a queued post is not a free slot.
  const publications = `/CICERO/brands/${tenant}/social/publications`;
  const queued = (existsSync(publications) ? readdirSync(publications) : [])
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(`${publications}/${name}`, "utf8")))
    .filter((receipt) => receipt.status === "scheduled")
    .map((receipt) => ({
      subject: String(receipt.caption ?? "").split("\n")[0].slice(0, 80),
      shape: "scheduled",
      scheduledFor: String(receipt.scheduled_for ?? ""),
    }));

  // The crawler's own text, not a fresh fetch: it is what was crawled, scored and
  // stored, and it is the same bundle a production run gets.
  // Numbers are read deterministically — a digit is the same in every language.
  const facts: Fact[] = input.crawl.flatMap((page: any) =>
    extractFacts([page.title, page.description, page.text].filter(Boolean).join(". "), page.url),
  );
  // What the pages teach, as the crawl already read and stored it.
  const procedures = new Map(
    input.crawl
      .filter((page: any) => (page.steps ?? []).length || (page.rules ?? []).length || page.teaches)
      .map((page: any) => [page.url, page]),
  );
  for (const [url, page] of procedures) {
    for (const step of (page as any).steps ?? []) {
      facts.push({ value: "", unit: "step", kind: "step", text: step, sourceUrl: url as string, asOf: null });
    }
    for (const rule of (page as any).rules ?? []) {
      facts.push({ value: "", unit: "rule", kind: "rule", text: rule, sourceUrl: url as string, asOf: null });
    }
  }
  const languages = [...new Set([...procedures.values()].map((p: any) => p.language).filter(Boolean))];
  console.error(`procedures: ${procedures.size} pages read, ${facts.filter((f) => f.kind !== "measure").length} steps/rules, languages ${languages.join(",") || "?"}`);
  // The crawler's own pictures, described by their alt text.
  const photographs: Array<{ url: string; shows: string; pageUrl: string }> = input.crawl.flatMap(
    (page: any) => (page.images ?? []).map((image: any) => ({ url: image.url, shows: image.alt, pageUrl: page.url })),
  );

  const managerInput: ManagerInput = {
    feed,
    queued,
    slots,
    today: new Date().toISOString().slice(0, 10),
    facts,
    material: {
      brand: `${input.brand.name ?? tenant} — ${input.brand.persona?.positioning ?? ""}`,
      audience: input.brand.persona?.audience ?? "",
      // What it can say one at a time. A service business has no numbers but it has
      // services, and a carousel of three services is a carousel.
      points: [
        ...(input.brand.services ?? []),
        ...(input.brand.topics ?? []),
        ...input.crawl.map((page: any) => page.title).filter(Boolean).slice(0, 20),
        ...input.opportunities.map((item) => item.title).slice(0, 10),
      ],
      teaches: [...procedures.entries()]
        .filter(([, page]: any) => page.teaches)
        .slice(0, 20)
        .map(([url, page]: any) => `${url}: ${page.teaches}`),
      findings: input.research.map((finding) => ({
        theme: finding.theme,
        summary: finding.summary,
        confidence: finding.confidence,
      })),
      pages: input.crawl.map((page: any) => ({ url: page.url, title: page.title ?? page.url })),
      photographs: [
        ...photographs,
        // The brand's own files, described. They are few and generic, but they are
        // pictures of this coast rather than page furniture.
        ...input.photos.map((photo: any) => ({
          url: `brand-photo:${photo.file}`,
          shows: photo.description,
          pageUrl: "",
        })),
      ],
    },
  };

  console.error(`facts: ${facts.length} (${facts.filter((f) => f.asOf).length} dated) from ${input.crawl.length} pages`);

  const brief = managerBrief(managerInput);
  console.error(`feed: ${feed.length} posts · queued: ${queued.length} · findings: ${managerInput.material.findings.length} · pages: ${managerInput.material.pages.length} · brief: ${brief.length} chars`);
  console.error("--- BRIEF ---\n" + brief);

  const planner = plannerConfig();
  if (!planner) throw new Error("the planner is not configured");
  const call = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${planner.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: planner.model,
      temperature: 0.4,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: (await import("@/lib/social/manager")).SYSTEM },
        { role: "user", content: brief },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body: any = await call.json();
  const raw = body?.choices?.[0]?.message?.content ?? "";
  console.log("--- DECISION (verbatim) ---\n" + raw);
  try {
    const parsed = parseDecision(JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)), managerInput);
    console.log("--- CHECKED ---\n" + JSON.stringify(parsed, null, 2));
  } catch (error) {
    console.log("--- REJECTED ---\n" + (error as Error).message);
  }
  await db.$disconnect();
}

void main().catch((error: unknown) => {
  console.error(`stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
