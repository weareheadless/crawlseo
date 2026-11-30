/**
 * What should this brand post today, if anything?
 *
 * One reasoning model reads a compact bundle — the brand, its own recent posts,
 * the opportunities, the crawl digest and the research findings — and answers
 * with a structured decision. It is not a pipeline: one call, one object, and
 * the check that follows is about shape and provenance rather than taste.
 *
 * The rules the model cannot talk its way around live here, in code:
 *
 * - A claim may only cite a source that arrived in the bundle. Anything else is
 *   dropped, and the drop is reported, so a specific can never appear in a post
 *   without something it came from.
 * - The image must be one of the photos the brand actually has.
 * - The subject must be something the brand represents.
 * - "Nothing today" is a first-class answer, not a failure.
 */

import { runTool, toolDefinitions, type SocialTools } from "@/lib/social/tools";

export type PlannerBrand = {
  name: string;
  voiceSample: string;
  tone: string[];
  services: string[];
  topics: string[];
  /** What the business sells, when it has no persona of its own. */
  audience?: string;
  /** What the brand is for, who it serves, what it must not become. */
  persona?: {
    positioning: string;
    audience: string;
    promise: string;
    avoids: string[];
  };
};

export type PlannerPost = {
  subject: string;
  headline: string;
  /** video, carousel or still — what the account actually put out. */
  shape?: string;
  publishedAt: string | null;
  /** The page it promoted and the photograph it used: the pair not to repeat. */
  pageUrl?: string;
  image?: string;
};

export type PlannerOpportunity = {
  title: string;
  summary: string;
  type: string;
  status: string;
  score: number | null;
};

export type PlannerPage = {
  url: string;
  clicks: number;
  impressions: number;
  position: number;
  title?: string;
  description?: string;
  text?: string;
  images?: Array<{ url: string; alt: string }>;
  /** What the crawl read out of this page: its method and its rules. */
  steps?: string[];
  rules?: string[];
  language?: string;
  teaches?: string;
};

export type PlannerFinding = {
  theme: string;
  summary: string;
  confidence: number;
  sourceUrl: string;
  /** Every source behind this finding, with the passage it contributes. */
  evidence?: Array<{ url: string; title: string; excerpt: string }>;
};

export type PlannerInput = {
  brand: PlannerBrand;
  /** Names the brand may talk about (places, services, represented projects). */
  represented: string[];
  posts: PlannerPost[];
  opportunities: PlannerOpportunity[];
  crawl: PlannerPage[];
  research: PlannerFinding[];
  /** Photos the brand owns, with what is in them. A name alone is not a choice. */
  photos: Array<{ file: string; description: string }>;
  locales: string[];
  today: string;
};

export type PlannedPost = {
  post: true;
  reason: string;
  subject: string;
  angle: string;
  /** The page this post promotes; its own words are what the cover may state. */
  pageUrl: string;
  /** A hint at most: editorial writes the copy the post carries. */
  copy?: { kicker: string; headline: string; subline: string; caption: string };
  claims: Array<{ text: string; source_url: string }>;
  /** URLs the tools returned, best first, or a catalogue file name. */
  imageUrl: string;
  imageUrls: string[];
  image: string;
  imageNote: string;
};

export type PlannedNone = { post: false; reason: string };

export type PlanResult = {
  plan: PlannedPost | PlannedNone;
  /** Claims that cited something the bundle never contained. */
  droppedClaims: string[];
};

const SYSTEM = `You are the social editor for one business. You decide what, if anything,
it posts today, and you choose the photograph. The copy is written by the desk that
owns the brand's voice, from your decision and its evidence, so your job is to make
the decision stand up: a subject the business may speak about, one angle, and the
sources that support it.

The business is not necessarily real estate. Read what it is from its profile, its
services, its topics, its pages and its search data — a dive school and a brokerage
need different posts, and the same posting habit will look wrong for one of them.
Decide what this business should say to the people it serves, and what would make
them stop and read it.

Choose the question before you choose the page. The thing worth posting is a
question this audience is already asking — and the strongest evidence of that is not
a page existing, it is an opportunity or a research finding that names it. Read the
opportunities and the research first and pick the question there; then find the page
that answers it, and send people to that page.

A page that merely lists or catalogues — a roundup, a "14 developments", an index —
is not a subject. It is a place to send someone. A subject is something that is true,
that a buyer would not assume, and that changes what they would do.

You have tools. Use them, in this order:
1. find_page — search the site's own pages. Use the place name from your subject,
   then list_site_pages if the search is empty.
2. read_page — open the page you found. You get its title, its description and
   every image it shows, with alt text and size. Choose from those images.
3. search_photos — a stock library, only when the site has no page about the
   subject, or no usable photograph in the page.
4. list_brand_photos — the brand's own files, described. Last resort: they are a
   handful of generic shots and usually not of the subject.

A photograph has to be of the thing the post is about: the building, the beach,
the street the headline names. Not a pool, not an interior, not a skyline, and
never a picture of a logo or a sign. If you choose from the brand's catalogue or
from stock, "image_note" must say why that picture is still of this subject and
where it came from — if you cannot say it, choose something else. Do not skip
read_page because a catalogue is quicker.

Alt text is a claim, not a fact: a page can label a picture of a shopping parade
"street-level Playa del Carmen". So give two or three candidate photographs when
the page shows several, best first. Someone looks at them and keeps the one that
actually shows the subject; alt text alone cannot settle it.

The brand's mark always sits on the cover. Art direction is about the photograph
and the words; it does not need to place the logo and must not forbid it.

Answer, when you are done, with a single JSON object and nothing else. Either:

{"post": false, "reason": "one sentence"}

or

{"post": true,
 "reason": "one sentence on why this, why today",
 "subject": "the place or project this is about",
 "page_url": "the page this post promotes, from the bundle",
 "angle": "the one idea the post carries",
 "claims": [{"text": "something the promoted page itself states", "source_url": "the page_url"}],
 "image_urls": ["two or three URLs from read_page or search_photos that could show the subject, best first"],
 "image": "or a file name from list_brand_photos, if that is the better picture",
 "image_note": "why this picture, and where it came from"}

Rules checked in code:
- the subject must come with a question the post answers. If the only thing you can
  say about the page is what is on it, choose something else or post nothing.
- subject must be one of "represented" when that list is not empty. It may be a
  place, a service or a subject the brand covers.
- page_url must be a page from the bundle: the post promotes a page, and the
  facts a cover may state have to come from that page.
- the cover's design is not yours: you choose what to post and which photograph,
  and the art director composes the page from the picture. Do not describe a
  layout.
- every claim must come from page_url. The desk holds a cover line whose source is
  any other page, so a claim from a page you are not promoting is wasted: pick a
  page that states your angle, or pick an angle the page states.
- image_urls must be URLs a tool returned; image must be a catalogue file. At least one of them is required.
- claims must cite a URL from the bundle or a page you read.
- The subject is not just "what is new": it is what matters to the reader in
  "brand.persona". A story that a cautious buyer protecting capital would ignore is
  not worth posting today, however interesting it is.
- Research findings are ordered by how much evidence a claim could cite from them
  and how close they are to that reader. Read from the top; a finding near the
  bottom is there because it is thin.
- Read "recent_posts" as a feed, in order, with the shape each one took. You are
  not choosing one post in isolation: you are choosing what this feed needs next,
  given what it already says. A feed that repeats a shape, a subject or a page is
  one post however good each part is. A feed of posts that are each fine alone but
  together say nothing is the same problem. Ask what the last few would leave a
  reader thinking, and whether this post adds to it, contradicts it usefully, or
  just fills a slot. Post nothing when the feed needs silence or needs something
  you do not have.
- A shape is a decision about this business, not a house style. Some businesses
  are pictures, some are explanations, some are one number. Read what this one is
  from its profile and its own pages; do not assume a video suits it.
- Do not repeat a headline from "posts".
- Do not promote a page or use a photograph from "posts": those are the last
  covers this brand published, and a run of posts on one page with one picture
  is one post, not a feed. The page and the picture both have to be new.
- The same place can carry a new story on a different page. The same story
  cannot. That is why a subject may return and a page may not.
- {"post": false} is a correct answer on a quiet day.`;

/** The brief exactly as the model receives it, for an operator to read. */
export function plannerBrief(input: PlannerInput): { system: string; user: string } {
  return { system: SYSTEM, user: JSON.stringify(compact(input), null, 2) };
}

function compact(input: PlannerInput) {
  return {
    today: input.today,
    brand: input.brand,
    represented: input.represented,
    locales: input.locales,
    recent_posts: input.posts,
    opportunities: input.opportunities,
    crawl: input.crawl,
    research: input.research,
    photos: input.photos,
  };
}

function normaliseName(value: string): string {
  return value.trim().toLowerCase();
}

/** Every source the bundle can vouch for. */
function bundleSources(input: PlannerInput): Set<string> {
  const urls = new Set<string>();
  for (const finding of input.research) if (finding.sourceUrl) urls.add(finding.sourceUrl.trim());
  for (const page of input.crawl) if (page.url.startsWith("http")) urls.add(page.url.trim());
  return urls;
}

/**
 * The model's answer, checked. Everything it can get wrong about shape or
 * provenance is caught here; nothing about taste is.
 */
export type AllowedImages = { urls: Set<string>; files: Set<string> };

export function siteUrls(input: PlannerInput, discovered: Iterable<string> = []): Set<string> {
  const urls = bundleSources(input);
  for (const url of discovered) urls.add(url.trim());
  return urls;
}

export function allowedImages(input: PlannerInput, discovered?: Iterable<string>): AllowedImages {
  return {
    urls: new Set(discovered ?? []),
    files: new Set(input.photos.map((photo) => photo.file)),
  };
}

/** Reasons that are the model filling a field rather than deciding anything. */
const PLACEHOLDER_REASONS =
  /^(placeholder|none|n\/a|tbd|todo|test|unknown|lorem ipsum|\.\.\.|-+)$/i;

export function parsePlan(
  raw: unknown,
  input: PlannerInput,
  allowed: AllowedImages = allowedImages(input),
  pages: Set<string> = siteUrls(input),
): PlanResult | { error: string } {
  if (!raw || typeof raw !== "object") return { error: "the planner returned no object" };
  const value = raw as Record<string, unknown>;

  if (value.post === false) {
    const reason = typeof value.reason === "string" ? value.reason.trim() : "";
    if (!reason) return { error: "a decision to post nothing must say why" };
    // A refusal has to name something about this business. "placeholder", "none"
    // and "n/a" are the model filling a required field, not a decision, and a run
    // that silently posts nothing because of one looks identical to a quiet day.
    // A refusal has to conclude something. "Reading candidate pages before
    // deciding" and "placeholder" are the model describing itself, not judging the
    // material, and both leave a run looking like a quiet day.
    const concludes = /nothing|none|no\s|not\s|never|already|repeat|thin|weak|insufficient|lack|without|empty|off-topic|too\s|can't|cannot|doesn't|isn't|wouldn't|nothing new/i;
    if (PLACEHOLDER_REASONS.test(reason) || reason.length < 20 || !concludes.test(reason)) {
      return {
        error:
          "post: false needs a real reason — what you looked at today and why none of it " +
          "earns a post. A placeholder is not a decision.",
      };
    }
    return { plan: { post: false, reason }, droppedClaims: [] };
  }
  if (value.post !== true) return { error: "the planner did not answer post: true or false" };

  const copy = (value.copy ?? {}) as Record<string, unknown>;
  const headline = typeof copy.headline === "string" ? copy.headline.trim() : "";

  const pageUrl = typeof value.page_url === "string" ? value.page_url.trim() : "";
  if (!pageUrl || !pages.has(pageUrl)) {
    return { error: "the post must promote a page from the site" };
  }

  const subject = typeof value.subject === "string" ? value.subject.trim() : "";
  // A brand that has a representation list may only speak about what is on it. A
  // brand with no list — a service business, a school — is not fenced by one.
  const represented = input.represented.map(normaliseName);
  if (subject && represented.length > 0 && !represented.some((name) => name === normaliseName(subject))) {
    return { error: `the brand does not represent ${subject}` };
  }

  // Candidates, not a single guess: alt text on a page often describes the layout
  // rather than what the camera saw, so the picture is chosen by looking at it.
  // This only checks that every candidate is a picture a tool actually returned.
  const rawUrls = Array.isArray(value.image_urls)
    ? value.image_urls
    : typeof value.image_url === "string"
      ? [value.image_url]
      : [];
  const imageUrls = rawUrls
    .map((url) => (typeof url === "string" ? url.trim() : ""))
    .filter((url) => url.length > 0)
    .slice(0, 3);
  const image = typeof value.image === "string" ? value.image.trim() : "";
  const returned = imageUrls.find((url) => !allowed.urls.has(url));
  if (returned) {
    return { error: `the editor chose an image no tool returned: ${returned}` };
  }
  if (imageUrls.length === 0 && !allowed.files.has(image)) {
    return { error: `the editor chose a photo the brand does not have: ${image || "(none)"}` };
  }

  // The editor is the one that decides; what it cannot decide is to repeat the
  // last cover. History is a mechanical check because taste has no memory.
  const lastPages = new Set(
    input.posts.map((post) => post.pageUrl?.trim()).filter((url): url is string => Boolean(url)),
  );
  if (lastPages.has(pageUrl)) {
    return {
      error: `that page promoted one of the last covers: choose a different page, or say post: false`,
    };
  }
  const lastImages = new Set(
    input.posts.map((post) => post.image?.trim()).filter((name): name is string => Boolean(name)),
  );
  const freshUrls = imageUrls.filter((url) => !lastImages.has(url));
  if (imageUrls.length > 0 && freshUrls.length === 0) {
    return {
      error: `those photographs appeared on one of the last covers: choose different pictures`,
    };
  }
  const imageUrl = freshUrls[0] ?? "";

  const sources = pages;
  const droppedClaims: string[] = [];
  const claims: Array<{ text: string; source_url: string }> = [];
  for (const item of Array.isArray(value.claims) ? value.claims : []) {
    if (!item || typeof item !== "object") continue;
    const claim = item as Record<string, unknown>;
    const text = typeof claim.text === "string" ? claim.text.trim() : "";
    const source = typeof claim.source_url === "string" ? claim.source_url.trim() : "";
    if (!text) continue;
    if (!source || !sources.has(source)) {
      droppedClaims.push(text);
      continue;
    }
    claims.push({ text, source_url: source });
  }

  const string = (key: string) => (typeof copy[key] === "string" ? String(copy[key]).trim() : "");

  return {
    plan: {
      post: true,
      reason: typeof value.reason === "string" ? value.reason.trim() : "",
      subject,
      pageUrl,
      angle: typeof value.angle === "string" ? value.angle.trim() : "",
      ...(headline
        ? {
            copy: {
              kicker: string("kicker"),
              headline,
              subline: string("subline"),
              caption: string("caption"),
            },
          }
        : {}),
      claims,
      imageUrl,
      imageUrls: freshUrls,
      image,
      imageNote: typeof value.image_note === "string" ? value.image_note.trim() : "",
    },
    droppedClaims,
  };
}

export type PlannerOptions = {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  /** The tools the editor may call. Without them it answers from the bundle. */
  tools?: SocialTools;
  maxSteps?: number;
};

export function plannerConfig(): { apiKey: string; model: string } | null {
  const apiKey = (process.env.PLANNER_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "").trim();
  const model = (process.env.PLANNER_MODEL ?? "deepseek/deepseek-v4.1-flash-1017").trim();
  if (!apiKey) return null;
  return { apiKey, model };
}

type ChatMessage = Record<string, unknown>;

/**
 * A tool that fails is an answer the editor can work with, not the end of the
 * run: a page that times out is one page it cannot use, and it still has to
 * decide. The failure is shown to it as `{error}`, in the same shape as a
 * refusal, so the next step is the model's choice rather than a crash.
 */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  tools: SocialTools,
): Promise<unknown> {
  try {
    return await runTool(name, args, tools);
  } catch (error) {
    return { error: `the tool failed: ${(error as Error).message}` };
  }
}

async function complete(
  call: typeof fetch,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<{ message: ChatMessage; error?: string }> {
  const response = await call("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    return { message: {}, error: `the editor answered ${response.status}: ${(await response.text()).slice(0, 300)}` };
  }
  const payload = (await response.json()) as {
    choices?: Array<{ finish_reason?: string; message?: ChatMessage }>;
  };
  const message = payload.choices?.[0]?.message;
  if (!message) return { message: {}, error: "the editor returned no message" };
  return { message };
}

/**
 * Tool calls written into the message instead of the native field.
 *
 * A model that has native tools still sometimes answers with
 * `{"tool_calls":[{"name":"read_page","params":{"url":"..."}}]}` as plain text.
 * Reading that as a final answer loses the tool call and the page it wanted; so
 * both shapes are executed the same way.
 */
export function embeddedCalls(content: string): Array<{ name: string; args: Record<string, unknown> }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const value = parsed as Record<string, unknown>;
  if ("post" in value) return [];

  const asObject = (input: unknown): Record<string, unknown> =>
    input && typeof input === "object" ? (input as Record<string, unknown>) : {};

  const calls = value.tool_calls;
  if (Array.isArray(calls)) {
    return calls
      .map((entry) => {
        const row = asObject(entry);
        const fn = asObject(row.function);
        const name = String(row.name ?? fn.name ?? "");
        const args = row.arguments ?? row.params ?? row.args ?? fn.arguments ?? {};
        return { name, args: typeof args === "string" ? asObject(safeParse(args)) : asObject(args) };
      })
      .filter((call) => call.name);
  }

  const single = value.tool ?? value.tool_name ?? value.name;
  if (typeof single === "string" && single) {
    const rest = { ...value };
    delete rest.tool;
    delete rest.tool_name;
    delete rest.name;
    const args = value.args ?? value.params ?? value.arguments;
    return [{ name: single, args: typeof args === "string" ? asObject(safeParse(args)) : asObject(args ?? rest) }];
  }
  return [];
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** Page URLs a tool returned, so the promoted page can be checked. */
export function pagesIn(result: unknown, into: Set<string>): void {
  if (!result || typeof result !== "object") return;
  const seen = result as { url?: string; pages?: Array<{ url?: string }> };
  if (typeof seen.url === "string") into.add(seen.url);
  for (const page of seen.pages ?? []) if (page?.url) into.add(String(page.url));
}

/** URLs an image-bearing tool returned, so a choice can be checked. */
export function imagesIn(result: unknown, into: Set<string>): void {
  if (!result || typeof result !== "object") return;
  const seen = result as {
    images?: Array<{ url?: string }>;
    photos?: Array<{ url?: string }>;
    pages?: Array<{ images?: Array<{ url?: string }> }>;
  };
  for (const image of seen.images ?? []) if (image?.url) into.add(String(image.url));
  for (const photo of seen.photos ?? []) if (photo?.url) into.add(String(photo.url));
  // find_page returns pages with their images nested.
  for (const page of seen.pages ?? []) {
    for (const image of page?.images ?? []) if (image?.url) into.add(String(image.url));
  }
}

/**
 * One decision, made with access to the site and the brand's photographs.
 *
 * The editor calls tools, reads what it needs, and answers with the plan and the
 * photograph it chose. The loop is bounded: an editor that will not stop is an
 * editor that will not answer.
 */
export async function planPost(
  input: PlannerInput,
  options: PlannerOptions = {},
): Promise<PlanResult | { error: string }> {
  const config = plannerConfig();
  const apiKey = options.apiKey ?? config?.apiKey ?? "";
  const model = options.model ?? config?.model ?? "deepseek/deepseek-v4.1-flash-1017";
  if (!apiKey) return { error: "no planner API key is configured" };
  const call = options.fetchImpl ?? fetch;
  const tools = options.tools;

  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM },
    { role: "user", content: JSON.stringify(compact(input)) },
  ];
  const discovered = new Set<string>();
  const discoveredPages = new Set<string>();

  // The tools are withdrawn before the budget runs out. Offered on every step, an
  // editor reads until there is no step left and never answers, which is what made
  // roughly a third of runs end with no decision at all.
  const readRounds = Math.max(2, (options.maxSteps ?? 8) - 3);

  for (let step = 0; step < (options.maxSteps ?? 8); step += 1) {
    const toolsOpen = Boolean(tools) && step < readRounds;
    const { message, error } = await complete(call, apiKey, {
      model,
      messages,
      max_tokens: 8000,
      ...(toolsOpen ? { tools: toolDefinitions({ stock: Boolean(tools!.searchPhotos) }) } : {}),
      ...(toolsOpen ? {} : { response_format: { type: "json_object" } }),
    });
    if (error) return { error };

    const calls = message.tool_calls as Array<{
      id: string;
      function: { name: string; arguments?: string };
    }> | undefined;

    if (tools && calls && calls.length > 0) {
      messages.push(message);
      for (const call_ of calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call_.function.arguments ?? "{}");
        } catch {
          args = {};
        }
        const result = await callTool(call_.function.name, args, tools);
        imagesIn(result, discovered);
        pagesIn(result, discoveredPages);
        const summary = result as { count?: number; images?: unknown[]; photos?: unknown[]; error?: string };
        console.error(
          `[editor] ${call_.function.name}(${JSON.stringify(args).slice(0, 80)}) -> ` +
            (summary.error ?? `${summary.count ?? summary.images?.length ?? summary.photos?.length ?? 0} items`),
        );
        messages.push({
          role: "tool",
          tool_call_id: call_.id,
          // A sitemap of 373 pages is ~28KB and is the whole point of the tool:
          // cutting it in half hides the page the editor is looking for.
          content: JSON.stringify(result).slice(0, 60_000),
        });
      }
      continue;
    }

    const content = String(message.content ?? "");
    if (process.env.PLANNER_DEBUG) {
      console.error(`[editor] step ${step} answer: ${content.slice(0, 500)}`);
    }
    if (!content.trim()) {
      return { error: `the editor returned no answer (finish=${message.finish_reason ?? "?"})` };
    }
    // Once the tools are withdrawn, embedded calls are the model stalling: the
    // answer is due, so that text is treated as a bad answer and corrected.
    const embedded = embeddedCalls(content);
    if (toolsOpen && tools && embedded.length > 0) {
      messages.push({ role: "assistant", content });
      for (const call of embedded) {
        const result = await callTool(call.name, call.args, tools);
        imagesIn(result, discovered);
        pagesIn(result, discoveredPages);
        messages.push({
          role: "user",
          content: `TOOL RESULT ${call.name}: ${JSON.stringify(result).slice(0, 60_000)}`,
        });
      }
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      parsed = null;
    }
    // A cut-off answer is not a wrong one: the answer ran past the token budget,
    // so it is asked again shorter rather than corrected as if it had refused.
    const checked = parsed === null
      ? {
          error:
            message.finish_reason === "length"
              ? "the answer was cut off before the JSON closed: answer again, with reason in one sentence"
              : `that was not JSON: ${content.slice(0, 200)}`,
        }
      : parsePlan(parsed, input, allowedImages(input, discovered), siteUrls(input, discoveredPages));
    if ("error" in checked) {
      // One correction, naming what was wrong. An editor that answers in prose
      // after its tools is a formatting miss, not a refusal to decide.
      if (step < (options.maxSteps ?? 8) - 1) {
        messages.push({ role: "assistant", content });
        messages.push({
          role: "user",
          content: `That answer was rejected: ${checked.error}. Answer again with the JSON object only, no prose.`,
        });
        continue;
      }
      return checked;
    }
    return checked;
  }

  // It read instead of deciding. An editor that will not stop reading is asked
  // once, with no tools, for the decision it has already earned.
  messages.push({
    role: "user",
    content:
      "You have read enough. Answer now with one JSON object and nothing else, exactly this shape:\n" +
      '{"post": true, "reason": "one sentence", "subject": "...", "page_url": "...", "angle": "...", ' +
      '"claims": [{"text": "...", "source_url": "..."}], "image_url": "https://...", "image_note": "..."}\n' +
      'or {"post": false, "reason": "one sentence"}. Include the "post" field; it is required.', 
  });
  // It is asked twice: an answer that is valid JSON but missing the decision is a
  // formatting miss, and a decision is now worth more than another tool round.
  let lastError = "the editor did not answer with a plan";
  let content = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const forced = await complete(call, apiKey, {
      model,
      messages,
      max_tokens: 4000,
      temperature: 0.2,
      response_format: { type: "json_object" },
    });
    if (forced.error) return { error: forced.error };
    content = String(forced.message.content ?? "").trim();
    if (!content) {
      lastError = "the editor kept calling tools and never answered";
      continue;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      lastError = `that was not JSON: ${content.slice(0, 160)}`;
    }
    if (parsed !== null) {
      const checked = parsePlan(
        parsed,
        input,
        allowedImages(input, discovered),
        siteUrls(input, discoveredPages),
      );
      if (!("error" in checked)) return checked;
      lastError = checked.error;
    }
    messages.push({ role: "assistant", content });
    messages.push({
      role: "user",
      content: `Rejected: ${lastError}. Answer again with the JSON object, and include "post": true or false.`,
    });
  }
  return { error: `${lastError} (last answer: ${content.slice(0, 120)})` };
}
