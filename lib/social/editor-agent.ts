/**
 * The editor, running.
 *
 * One reasoning loop with tools: it searches the business's own site, opens pages in
 * both languages, reads research, lists the pictures and looks at them, then answers
 * with briefs. The loop is here and not inside the prompt because the whole point is
 * that the editor finds the material itself instead of being handed a bundle I chose.
 */

import { db } from "@/lib/db";
import { plannerConfig } from "@/lib/social/plan";
import { editorBrief, parseBriefs, SYSTEM, type EditorResult } from "@/lib/social/editor";
import { readPage, rankPages, listSitePages, type PageRead } from "@/lib/social/tools";
import { crawledPhotos, latestCrawl, pageIndex, readCrawledPage } from "@/lib/social/crawl";

export type EditorTools = {
  searchSite(query: string): Promise<Array<{ url: string; title: string }>>;
  readPage(url: string): Promise<PageRead>;
  searchResearch(query: string): Promise<Array<{ theme: string; summary: string; passages: string[] }>>;
  listPhotos(): Promise<Array<{ url: string; shows: string }>>;
  lookAtPhoto(url: string): Promise<{ shows: string; usable: boolean; why: string }>;
};

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "search_site",
      description: "Find this business's own pages about something. Returns url and title.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_page",
      description:
        "Open one of the business's pages: its text and the pictures it shows, with what each picture is of.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  },
  {
    type: "function",
    function: {
      name: "search_research",
      description:
        "What the research system found on a topic, with the passage each finding came from.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_photos",
      description: "Every picture available to this business, with what is in it.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "look_at_photo",
      description: "Look at one picture and say what it shows.",
      parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    },
  },
];

export type EditorInput = {
  business: string;
  audience: string;
  voice?: string;
  feed: Array<{ when: string; shape: string; subject: string; angle?: string }>;
  queued: Array<{ when: string; subject: string }>;
  slots: number;
  tools: EditorTools;
  maxSteps?: number;
  model?: string;
  apiKey?: string;
};

/**
 * Run the editor until it answers.
 *
 * Tools are withdrawn for the last two steps: an agent that can still look things up
 * will keep looking, and the answer is what this run is for.
 */
export async function runEditor(input: EditorInput): Promise<{ result: EditorResult; dropped: string[]; transcript: string[] }> {
  const config = plannerConfig();
  const apiKey = input.apiKey ?? config?.apiKey ?? "";
  const model = input.model ?? config?.model ?? "";
  if (!apiKey || !model) throw new Error("the editor needs a model");

  const today = new Date().toISOString().slice(0, 10);
  const messages: any[] = [
    { role: "system", content: SYSTEM },
    {
      role: "user",
      content: editorBrief({
        business: input.business,
        audience: input.audience,
        voice: input.voice ?? "",
        feed: input.feed,
        queued: input.queued,
        today,
        slots: input.slots,
      }),
    },
  ];

  const transcript: string[] = [];
  let nudged = false;
  let repaired = false;
  const steps = input.maxSteps ?? 14;
  const runTool = async (name: string, args: any): Promise<unknown> => {
    if (name === "search_site") return input.tools.searchSite(String(args?.query ?? ""));
    if (name === "read_page") return input.tools.readPage(String(args?.url ?? ""));
    if (name === "search_research") return input.tools.searchResearch(String(args?.query ?? ""));
    if (name === "list_photos") return input.tools.listPhotos();
    if (name === "look_at_photo") return input.tools.lookAtPhoto(String(args?.url ?? ""));
    return { error: `unknown tool ${name}` };
  };

  for (let step = 0; step < steps; step += 1) {
    // The last two steps are for answering, not for reading.
    const toolsOpen = step < steps - 2;
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0.5,
        tools: toolsOpen ? TOOL_DEFINITIONS : undefined,
        tool_choice: toolsOpen ? "auto" : undefined,
        messages,
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error(`the editor call failed: ${response.status}`);
    const body: any = await response.json();
    const message = body?.choices?.[0]?.message;
    if (!message) throw new Error("the editor returned no message");
    messages.push(message);

    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (calls.length === 0) {
      const raw = String(message.content ?? "");
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      if (start < 0) {
        // It stopped without answering, which an agent does when it has read enough and
        // lost the thread of what it owes. Ask for the brief, once, plainly.
        if (nudged) throw new Error(`the editor answered without a brief: ${raw.slice(0, 300)}`);
        nudged = true;
        messages.push({
          role: "user",
          content:
            "Now answer. One JSON object, nothing else: {\"hold\": false, \"briefs\": [...]} " +
            "or {\"hold\": true, \"reason\": \"...\"}. Use what you read; do not look anything else up.",
        });
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(raw.slice(start, end + 1));
      } catch (error) {
        // A brace in a sentence breaks the outer object. Ask once for the same answer
        // with the quoting fixed rather than losing a week's reading to punctuation.
        if (repaired) throw error;
        repaired = true;
        messages.push({
          role: "user",
          content:
            "That JSON did not parse: " +
            String((error as Error).message).slice(0, 120) +
            ". Answer again with the same briefs as valid JSON. Escape any quotation mark inside a string.",
        });
        continue;
      }
      const parsed = parseBriefs(value, input.slots);
      transcript.push(`answered: ${parsed.result.hold ? "hold" : `${parsed.result.briefs.length} brief(s)`}`);
      return { ...parsed, transcript };
    }

    for (const call of calls) {
      const name = call?.function?.name ?? "";
      let args: any = {};
      try {
        args = JSON.parse(call?.function?.arguments ?? "{}");
      } catch {
        args = {};
      }
      let output: unknown;
      try {
        output = await runTool(name, args);
      } catch (error) {
        output = { error: (error as Error).message.slice(0, 200) };
      }
      transcript.push(`${name}(${JSON.stringify(args).slice(0, 90)})`);
      messages.push({
        role: "tool",
        tool_call_id: call?.id ?? "",
        content: JSON.stringify(output).slice(0, 12_000),
      });
    }
  }
  throw new Error(`the editor used ${steps} steps without answering`);
}

/** The tools a tenant actually has, bound to its site and its folders. */
export async function editorTools(options: {
  siteId: string;
  tenant: string;
  projectId: string;
  photoDir: string;
}): Promise<EditorTools> {
  const { readFileSync, existsSync } = await import("node:fs");
  const site = await db.site.findUnique({ where: { id: options.siteId }, select: { domain: true } });
  const origin = site?.domain ? `https://${site.domain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}` : "";

  const photos = (): Array<{ url: string; shows: string }> => {
    const list: Array<{ url: string; shows: string }> = [];
    // Owned files, described.
    const catalogue = `${options.photoDir}/photos.json`;
    if (existsSync(catalogue)) {
      try {
        const entries = (JSON.parse(readFileSync(catalogue, "utf8")) as any)?.photos ?? [];
        for (const entry of entries) {
          if (entry.usable === false || !String(entry.description ?? "").trim()) continue;
          list.push({ url: `brand-photo:${entry.file}`, shows: String(entry.description) });
        }
      } catch {
        /* a catalogue that will not parse is no catalogue */
      }
    }
    return list;
  };

  return {
    async searchSite(query) {
      // The crawl's page list first; the sitemap only when there is no crawl yet.
      const crawl = await latestCrawl(options.siteId);
      const all = crawl ? (await pageIndex(crawl.id)).map((page) => page.url) : await listSitePages(origin);
      return rankPages(query, all)
        .slice(0, 8)
        .map((url) => ({ url, title: url.replace(origin, "") || "/" }));
    },

    readPage: (url) => readCrawledPage(options.siteId, url, (live) => readPage(live)),

    async searchResearch(query) {
      const rows = await db.researchFinding.findMany({
        where: {
          run: { projectId: options.projectId },
          OR: [
            { summary: { contains: query, mode: "insensitive" } },
            { theme: { contains: query, mode: "insensitive" } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 6,
        select: { theme: true, summary: true, evidenceSourceIds: true },
      });
      const ids = rows.flatMap((row) => (Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : []));
      const sources = ids.length
        ? await db.researchSource.findMany({ where: { id: { in: ids } }, select: { id: true, excerpt: true } })
        : [];
      const byId = new Map(sources.map((source) => [source.id, source.excerpt ?? ""]));
      return rows.map((row) => ({
        theme: row.theme ?? "",
        summary: row.summary ?? "",
        passages: (Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : [])
          .map((id) => byId.get(id) ?? "")
          .filter(Boolean),
      }));
    },

    async listPhotos() {
      // The business's own files, then every picture its site shows, as the crawl
      // recorded them. The site's photographs are the business's photographs.
      const site = await crawledPhotos(options.siteId);
      return [...photos(), ...site.map((photo) => ({ url: photo.url, shows: photo.shows || `on ${photo.page}` }))];
    },

    async lookAtPhoto(url) {
      // A picture on the business's own site is described by its own alt text; the
      // editor reads that and decides. Looking at the pixels is the photo check's job
      // at render time, where a wrong picture actually costs something.
      const found = photos().find((photo) => photo.url === url);
      if (found) return { shows: found.shows, usable: true, why: "described in the brand catalogue" };
      const onSite = (await crawledPhotos(options.siteId)).find((photo) => photo.url === url);
      if (onSite) return { shows: onSite.shows, usable: true, why: `shown on ${onSite.page}` };
      return { shows: "", usable: false, why: "not in the list this business has" };
    },
  };
}
