/**
 * What a page teaches: the steps it describes and the rules it states.
 *
 * This used to be a keyword list — first, then, never, always — in the languages I
 * happened to think of. That cannot be universal: a tenant publishes in German, or in
 * Portuguese, or describes a technique in words no list contains, and the whole site
 * reads as if it teaches nothing. Recognising that a sentence explains *how* is
 * understanding language, and only a model does that.
 *
 * Numbers stay deterministic: a digit, a currency mark and a percent sign are the same
 * in every language, so `extractFacts` reads those without a call. This reads the
 * prose, in the page's own language, from the crawler's stored text.
 *
 * Results are cached by content hash: the crawl mostly does not change between runs,
 * and paying to re-read the same page every week is waste, not rigour.
 */

import { createHash } from "node:crypto";
import { db } from "@/lib/db";

export type Procedure = {
  /** Ordered actions the page describes, in the page's own words. */
  steps: string[];
  /** Constraints: what must or must not be done. */
  rules: string[];
  /** The language they are written in, so a post can be written in it. */
  language: string;
  /** One sentence on what the page teaches, or empty when it teaches nothing. */
  teaches: string;
};

const SYSTEM = `You read one business's own web pages and report what each page teaches
about how its work is actually done.

For each page, in the language it is written, return:
- steps: the ordered actions the page describes — a technique, a process, a sequence
  of stages. Copy the page's own words, shortened to one sentence each. Only what the
  page states; nothing inferred, nothing added.
- rules: the constraints it states — what must, must not, should or should not be
  done. Again the page's own words.
- teaches: one sentence on what a reader would learn, or an empty string when the
  page is only navigation, a listing, a contact form or marketing copy with no method
  in it.
- language: the ISO code the page is written in.

A menu, a price list, a testimonial and a contact page teach nothing: return empty
steps and rules and an empty teaches.

A step is something the reader could do, or watch being done, in an order: take the
shade off, scrape the old glue, sand the frame, stretch the fabric. "Each lamp is made
by hand in my workshop" is a description of a product, not a step in making it, and it
belongs in neither list. A sentence that would not change what someone does is not a
step, however much craft it claims.

Three to eight steps is normal for a method; one step is usually a description.

Return one JSON object and nothing else:
{"pages": [{"url": "the page this is about", "steps": ["..."], "rules": ["..."],
            "teaches": "...", "language": "en"}]}`;

/** A page, as much of it as is worth reading. */
export type PageText = { url: string; text: string };

const CHUNK = 4;
const PER_PAGE = 1600;

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function apiKey(): string {
  return (process.env.PLANNER_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "").trim();
}

function model(): string {
  return (process.env.PROCEDURE_MODEL ?? "deepseek/deepseek-v4.1-flash-1017").trim();
}

/** What was already read, so a crawl that has not changed costs nothing. */
async function cached(keys: string[]): Promise<Map<string, Procedure>> {
  if (keys.length === 0) return new Map();
  const rows = await db.pageProcedure.findMany({ where: { contentHash: { in: keys } } });
  return new Map(
    rows.map((row) => [
      row.contentHash,
      {
        steps: Array.isArray(row.steps) ? (row.steps as string[]) : [],
        rules: Array.isArray(row.rules) ? (row.rules as string[]) : [],
        language: row.language ?? "",
        teaches: row.teaches ?? "",
      },
    ]),
  );
}

async function ask(pages: PageText[]): Promise<Map<string, Procedure>> {
  const brief = pages
    .map(
      (page, index) =>
        `--- page ${index + 1}: ${page.url}\n${page.text.slice(0, PER_PAGE).replace(/\s+/g, " ")}`,
    )
    .join("\n\n");

  const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey()}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: model(),
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: brief },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) {
    throw new Error(`the reading call failed: ${response.status} ${await response.text().then((t) => t.slice(0, 200))}`);
  }
  const body: any = await response.json();
  const raw = String(body?.choices?.[0]?.message?.content ?? "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return new Map();
  const parsed = JSON.parse(raw.slice(start, end + 1)) as { pages?: any[] };

  const out = new Map<string, Procedure>();
  for (const row of Array.isArray(parsed.pages) ? parsed.pages : []) {
    const url = String(row?.url ?? "").trim();
    const page = pages.find((candidate) => candidate.url === url) ?? pages.find((candidate) => url && candidate.url.endsWith(url.replace(/^https?:\/\/[^/]+/, "")));
    if (!page) continue;
    const clean = (value: unknown) =>
      (Array.isArray(value) ? value : [])
        .map((line) => String(line ?? "").replace(/\s+/g, " ").trim())
        .filter((line) => line.length > 8)
        .slice(0, 10);
    out.set(page.url, {
      steps: clean(row?.steps),
      rules: clean(row?.rules),
      language: String(row?.language ?? "").slice(0, 8),
      teaches: String(row?.teaches ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
    });
  }
  return out;
}

/**
 * What these pages teach, in their own language.
 *
 * Pages already read for the same text are not read again; a page whose crawl has not
 * changed costs nothing.
 */
export async function extractProcedures(pages: PageText[]): Promise<Map<string, Procedure>> {
  const wanted = pages.filter((page) => page.text.trim().length > 120).slice(0, 40);
  const keyed = wanted.map((page) => ({ ...page, key: hash(page.text) }));
  const found = await cached(keyed.map((page) => page.key));

  const result = new Map<string, Procedure>();
  const missing: Array<PageText & { key: string }> = [];
  for (const page of keyed) {
    const hit = found.get(page.key);
    if (hit) result.set(page.url, hit);
    else missing.push(page);
  }
  if (missing.length === 0 || !apiKey()) return result;

  for (let index = 0; index < missing.length; index += CHUNK) {
    const slice = missing.slice(index, index + CHUNK);
    let read: Map<string, Procedure>;
    try {
      read = await ask(slice);
    } catch {
      // A page that could not be read is not a page that teaches nothing.
      continue;
    }
    for (const page of slice) {
      const value = read.get(page.url);
      if (!value) continue;
      result.set(page.url, value);
      await db.pageProcedure
        .upsert({
          where: { contentHash: page.key },
          create: {
            contentHash: page.key,
            sourceUrl: page.url,
            steps: value.steps,
            rules: value.rules,
            language: value.language,
            teaches: value.teaches,
            model: model(),
          },
          update: { steps: value.steps, rules: value.rules, language: value.language, teaches: value.teaches },
        })
        .catch(() => undefined);
    }
  }
  return result;
}
