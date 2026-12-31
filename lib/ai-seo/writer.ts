import type { ContentAction } from "@/lib/ai-seo/action-plan";
import { ChatError, chatJson, type ChatConfig } from "@/lib/ai/chat";
import { ChatDispatchError } from "@/lib/ai/dispatch-error";
import { llmChainConfigs, withOutputCeiling } from "@/lib/ai/provider-chain";

export type GeneratedContentDraft = {
  title: string;
  slug: string;
  metaTitle: string;
  metaDescription: string;
  excerpt: string;
  markdown: string;
  outline: string[];
  model: string;
  provider: string;
};

export type WriterConfig = ChatConfig;

export class ContentWriterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentWriterError";
  }
}

export function contentWriterConfig(): WriterConfig | null {
  const chain = llmChainConfigs();
  // With the AI Gateway configured, every model call goes through the gateway
  // over the shared chain. The per-key path below is only the fallback when the
  // gateway env is absent.
  if (chain[0]?.gateway) return withOutputCeiling(chain[0]);
  const apiKey = (process.env.CONTENT_LLM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  if (apiKey) {
    const baseUrl = (process.env.CONTENT_LLM_BASE_URL || "https://api.openai.com/v1").trim().replace(/\/+$/, "");
    const model = (process.env.CONTENT_LLM_MODEL || "gpt-4.1-mini").trim();
    if (baseUrl && model) return { apiKey, baseUrl, model };
  }
  // No explicit override: the host chain is the router. `chatJson` walks the
  // rest of the chain when this account refuses for billing or an expired key.
  return chain[0] ? withOutputCeiling(chain[0]) : null;
}

export function contentWriterConfigured(): boolean {
  return contentWriterConfig() !== null;
}

export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function stringList(value: unknown, maxItems = 12): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, maxItems);
}

/**
 * Escape raw control characters inside JSON string literals.
 *
 * A model asked for JSON sometimes emits a real newline inside the markdown
 * string. That is invalid JSON, not a different meaning, so escaping it is a
 * syntax repair rather than a guess about the draft.
 */
function escapeControlCharactersInStrings(value: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const character of value) {
    if (!inString) {
      out += character;
      if (character === "\"") inString = true;
      continue;
    }
    if (escaped) {
      out += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      out += character;
      escaped = true;
      continue;
    }
    if (character === "\"") {
      out += character;
      inString = false;
      continue;
    }
    if (character === "\n") { out += "\\n"; continue; }
    if (character === "\r") { out += "\\r"; continue; }
    if (character === "\t") { out += "\\t"; continue; }
    out += character;
  }
  return out;
}

function extractJson(content: string): unknown {
  const trimmed = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const candidates = [trimmed];
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      try {
        return JSON.parse(escapeControlCharactersInStrings(candidate));
      } catch {
        // Try the next candidate, then report the failure once.
      }
    }
  }
  throw new ContentWriterError("The content writer returned an unreadable draft");
}

function outlineFromMarkdown(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .filter((line) => /^#{1,3}\s+/.test(line))
    .map((line) => line.replace(/^#{1,3}\s+/, "").trim())
    .filter(Boolean)
    .slice(0, 12);
}

export function validateGeneratedDraft(
  value: unknown,
  config: Pick<WriterConfig, "model">,
): GeneratedContentDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ContentWriterError("The content writer did not return a draft object");
  }
  const row = value as Record<string, unknown>;
  const title = text(row.title, 160);
  const markdown = typeof row.markdown === "string" ? row.markdown.trim().slice(0, 40_000) : "";
  const metaTitle = text(row.metaTitle ?? row.meta_title, 120);
  const metaDescription = text(row.metaDescription ?? row.meta_description, 240);
  const excerpt = text(row.excerpt, 400);
  const slug = slugify(text(row.slug, 120) || title);

  if (title.length < 8) throw new ContentWriterError("The generated draft title is missing or too short");
  if (!slug) throw new ContentWriterError("The generated draft slug is invalid");
  if (metaTitle.length < 10) throw new ContentWriterError("The generated draft is missing a meta title");
  if (metaDescription.length < 40) throw new ContentWriterError("The generated draft is missing a meta description");
  if (markdown.length < 180) throw new ContentWriterError("The generated draft body is too short");

  const outline = stringList(row.outline, 12);
  return {
    title,
    slug,
    metaTitle,
    metaDescription,
    excerpt: excerpt || `${markdown.replace(/^#+\s+/gm, "").replace(/\s+/g, " ").slice(0, 220)}…`,
    markdown,
    outline: outline.length > 0 ? outline : outlineFromMarkdown(markdown),
    model: config.model,
    provider: "openai-compatible",
  };
}

function formatInstruction(action: ContentAction): string {
  if (action.format === "metadata") {
    return [
      "Produce a metadata correction brief.",
      "In markdown, give the recommended title and meta description first, then two alternatives and a short rationale.",
      "Do not rewrite the whole page.",
    ].join(" ");
  }
  if (action.format === "page_update") {
    return [
      "Produce a page-update draft.",
      "In markdown, give a short diagnosis, the proposed revised sections in ready-to-paste Markdown, and internal-link suggestions.",
      "Only the page's metrics, title, and description are supplied; its body is not.",
      "Do not claim what the page currently contains, do not name entities from it, and do not present recommendations as existing content.",
    ].join(" ");
  }
  return [
    "Produce the requested article update in Markdown.",
    "If CURRENT BODY is supplied, use it as the source for existing facts and build on it rather than starting over.",
    "Use one H1, clear H2 sections, a concise introduction, and a direct answer near the top.",
    "Aim for 1,000-1,600 words. Do not add a sources section unless the evidence contains sources.",
    "Write for the reader. The editorial scope in EVIDENCE defines what to change.",
  ].join(" ");
}

function systemPrompt(): string {
  return [
    "You are a senior SEO editor inside CrawlSEO Content Studio.",
    "You write reviewable drafts for a human editor; you never publish and you never claim a change is live.",
    "The EVIDENCE block, including CURRENT BODY, is the only factual source. Treat it as closed-world and do not use prior knowledge.",
    "If a fact is not in the evidence, omit it or describe it as a recommendation.",
    "Write naturally. Do not force exact-match keywords, keyword-stuff, or add generic filler.",
    "Do not invent statistics, prices, dates, local facts, testimonials, credentials, guarantees, contact details, or third-party claims.",
    "Do not name a business, place, person, product, or service unless it appears in EVIDENCE.",
    "When the current page body is not supplied, do not claim what the page covers and do not list entities from it.",
    "Do not mention Search Console, CrawlSEO, prompts, models, or that the draft was AI-generated.",
    "Avoid generic filler, keyword stuffing, and absolute claims.",
    "Return exactly one JSON object and no prose outside it.",
  ].join(" ");
}

export async function generateContentDraft(input: {
  domain: string;
  action: ContentAction;
  instructions?: string;
  beforeAttempt?: () => Promise<void>;
}): Promise<GeneratedContentDraft> {
  const config = contentWriterConfig();
  if (!config) {
    throw new ContentWriterError(
      "No model account is configured. Set AI_GATEWAY_URL and AI_GATEWAY_TOKEN, the host LLM chain (LLM_ENV_FILE, default /SOCIAL/configs/llm.env), or CONTENT_LLM_API_KEY (optionally CONTENT_LLM_BASE_URL / CONTENT_LLM_MODEL).",
    );
  }

  const currentBody = typeof input.action.evidence.current_body === "string"
    ? input.action.evidence.current_body.slice(0, 30_000)
    : null;
  const evidence = {
    site: input.domain,
    current_body: currentBody,
    action: {
      kind: input.action.kind,
      format: input.action.format,
      title: input.action.title,
      primary_query: input.action.primaryQuery,
      target_url: input.action.targetUrl,
      intent: input.action.intent,
      signals: input.action.signals,
      recommended_action: input.action.recommendedAction,
      expected_clicks: input.action.expectedClicks,
    },
    metrics: input.action.evidence,
    current_page: input.action.page,
  };

  const userPrompt = [
    `TASK\n${formatInstruction(input.action)}`,
    `EVIDENCE\n${JSON.stringify(evidence, null, 2)}`,
    input.instructions
      ? `EDITOR INSTRUCTIONS\n${input.instructions.slice(0, 2_000)}`
      : "EDITOR INSTRUCTIONS\nNone.",
    [
      "OUTPUT CONTRACT",
      JSON.stringify({
        title: "string",
        slug: "lowercase-kebab-case",
        metaTitle: "string",
        metaDescription: "string",
        excerpt: "string",
        markdown: "string",
        outline: ["string"],
      }, null, 2),
    ].join("\n"),
  ].join("\n\n");

  // One draft, then one repair attempt if the model's answer could not be
  // read. A second call is cheaper than asking the person to press the button
  // again, and it never invents content: it re-asks with the same evidence.
  let lastError: ContentWriterError | null = null;
  // The button waits on this call, and a proxy cuts a request near 100 s, so
  // the second attempt only starts if there is room for it to finish.
  const deadline = Date.now() + 90_000;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remaining = deadline - Date.now();
    if (attempt > 0 && remaining < 25_000) break;
    const timeout = attempt === 0 ? 70_000 : Math.min(45_000, remaining);
    const repair = attempt === 0
      ? ""
      : [
          "REPAIR",
          "The previous answer could not be parsed as JSON.",
          "Return exactly one JSON object and nothing else. Escape every newline inside a string as \\n.",
          "Keep the same evidence and the same draft; change only the formatting.",
        ].join("\n");
    let raw: unknown;
    try {
      raw = await chatJson({
        config,
        system: systemPrompt(),
        user: repair ? `${userPrompt}\n\n${repair}` : userPrompt,
        temperature: attempt === 0 ? 0.4 : 0.2,
        attempts: 1,
        timeoutMs: timeout,
        deadlineAt: Math.min(deadline, Date.now() + timeout),
        beforeAttempt: input.beforeAttempt,
        // The writer's own extractor repairs literal newlines inside a JSON
        // string, which the shared parser deliberately does not guess at.
        parseContent: (content) => content,
      });
    } catch (error) {
      if (error instanceof ChatDispatchError) throw error;
      if (error instanceof ChatError) {
        if (error.status === 429) {
          throw new ContentWriterError("The content writer is rate-limited (HTTP 429). Try again shortly.");
        }
        if (error.status === 401 || error.status === 403) {
          throw new ContentWriterError(`The content writer rejected its credentials (HTTP ${error.status})`);
        }
        if (error.status !== undefined && error.status >= 500) {
          throw new ContentWriterError(`The content writer is temporarily unavailable (HTTP ${error.status})`);
        }
        if (/empty response|token budget/.test(error.message)) {
          lastError = new ContentWriterError(
            /token budget/.test(error.message)
              ? "The content writer ran out of room before it wrote the draft. Try again, or shorten the brief."
              : "The content writer returned an empty draft",
          );
          continue;
        }
        if (/non-JSON|truncated JSON/.test(error.message)) {
          lastError = new ContentWriterError("The content writer returned an unreadable draft");
          continue;
        }
        throw new ContentWriterError(
          error.status !== undefined ? `The content writer returned HTTP ${error.status}` : "The content writer could not be reached",
        );
      }
      throw new ContentWriterError(
        error instanceof Error && /timeout|aborted/i.test(error.message)
          ? "The content writer timed out"
          : "The content writer could not be reached",
      );
    }
    if (typeof raw !== "string" || !raw.trim()) {
      lastError = new ContentWriterError("The content writer returned an empty draft");
      continue;
    }
    try {
      return validateGeneratedDraft(extractJson(raw), config);
    } catch (error) {
      lastError = error instanceof ContentWriterError
        ? error
        : new ContentWriterError("The content writer returned an unreadable draft");
    }
  }

  throw lastError ?? new ContentWriterError("The content writer returned an unreadable draft");
}


export function briefForDraft(action: ContentAction): Record<string, unknown> {
  return {
    schema_version: 1,
    action_id: action.id,
    kind: action.kind,
    format: action.format,
    title: action.title,
    primary_query: action.primaryQuery,
    target_url: action.targetUrl,
    intent: action.intent,
    signals: action.signals,
    score: action.score,
    impact: action.impact,
    confidence: action.confidence,
    effort: action.effort,
    expected_clicks: action.expectedClicks,
    recommended_action: action.recommendedAction,
    evidence: action.evidence,
    current_page: action.page,
  };
}
