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
import { extractFacts } from "@/lib/social/facts";
import { ciceroConfig } from "@/lib/social/cicero";
import { plannerConfig } from "@/lib/social/plan";
import { readdirSync, readFileSync } from "node:fs";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const photoDir = arg("photos");
const slots = Number(arg("slots", "3"));

async function main() {
  const input = await bundle(db, siteId, tenant, photoDir);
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
  const queued = readdirSync(publications)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(`${publications}/${name}`, "utf8")))
    .filter((receipt) => receipt.status === "scheduled")
    .map((receipt) => ({
      subject: String(receipt.caption ?? "").split("\n")[0].slice(0, 80),
      shape: "scheduled",
      scheduledFor: String(receipt.scheduled_for ?? ""),
    }));

  const managerInput: ManagerInput = {
    feed,
    queued,
    slots,
    today: new Date().toISOString().slice(0, 10),
    material: {
      brand: `${input.brand.name ?? tenant} — ${input.brand.persona?.positioning ?? ""}`,
      audience: input.brand.persona?.audience ?? "",
      findings: input.research.map((finding) => ({
        theme: finding.theme,
        summary: finding.summary,
        confidence: finding.confidence,
      })),
      pages: input.crawl.map((page: any) => ({ url: page.url, title: page.title ?? page.url })),
    },
  };

  // What the crawl can actually state, so a shape is only proposed when it can be
  // filled: a figure post over undated prose is the mistake this prevents.
  // The bundle carries titles, not page text, so the text is read from the site.
  const plain = (html: string) =>
    html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const facts = [];
  for (const page of input.crawl.slice(0, 14)) {
    try {
      const res = await fetch(page.url, { headers: { "user-agent": "Mozilla/5.0 (compatible; Cicero/1.0)" }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      facts.push(...extractFacts(plain(await res.text()), page.url));
    } catch { /* a page that will not load is not a fact */ }
  }
  managerInput.facts = facts;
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
