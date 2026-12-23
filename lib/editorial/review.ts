import { createHash } from "node:crypto";
import type { ContentAction } from "@/lib/ai-seo/action-plan";
import {
  classifyEditorialTarget,
  type EditorialTargetClass,
} from "@/lib/editorial/targets";

export type EditorialDecisionValue =
  | "update_page"
  | "add_section"
  | "new_article"
  | "metadata_only"
  | "dismiss";

export type PageFit = "strong" | "partial" | "none";

export type EditorialCandidatePage = {
  url: string;
  title: string;
};

export type EditorialReview = {
  decision: EditorialDecisionValue;
  pageFit: PageFit;
  title: string;
  scope: string;
  rationale: string;
  confidence: number;
  mustPreserve: string[];
  fingerprint: string;
  targetUrl: string | null;
  originalTargetUrl: string | null;
  targetClass: EditorialTargetClass;
  model?: string;
  provider?: string;
};

const RULES_VERSION = "editorial-target-class-v3";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in",
  "is", "it", "me", "near", "nearby", "of", "on", "or", "the", "to", "what",
  "when", "where", "which", "who", "why", "with", "you", "your",
]);

function normalizeWord(token: string): string {
  const normalized = token
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return normalized.length > 4 && normalized.endsWith("s") ? normalized.slice(0, -1) : normalized;
}

function tokens(value: string): string[] {
  return [...new Set(
    value
      .replace(/[^a-zA-Z0-9à-ÿ\s-]/gi, " ")
      .split(/\s+/)
      .map(normalizeWord)
      .filter((token) => token.length > 1 && !STOPWORDS.has(token)),
  )];
}

function tokenMatches(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 5 && b.length >= 5) {
    return a.startsWith(b.slice(0, 5)) || b.startsWith(a.slice(0, 5));
  }
  return false;
}

export function editorialFingerprint(
  action: ContentAction,
  landingPages: EditorialCandidatePage[] = [],
): string {
  return createHash("sha256")
    .update([
      RULES_VERSION,
      action.id,
      action.primaryQuery,
      action.targetUrl ?? "",
      action.signals.join(","),
      String(action.expectedClicks),
      action.page?.title ?? "",
      landingPages.map((page) => page.url).join(","),
    ].join(":"), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function chooseLandingPage(
  action: ContentAction,
  landingPages: EditorialCandidatePage[],
): EditorialCandidatePage | null {
  if (landingPages.length === 0) return null;
  const queryTokens = tokens(`${action.primaryQuery} ${action.title}`);
  if (queryTokens.length === 0) return null;

  const preferredLocale = (url: string) => {
    try {
      return !/^\/(?:en|fr|es|de|it|pt)(?:\/|$)/i.test(new URL(url).pathname);
    } catch {
      return true;
    }
  };
  let best: { page: EditorialCandidatePage; score: number } | null = null;
  for (const page of landingPages) {
    const pageTokens = tokens(`${page.url} ${page.title}`);
    const score = queryTokens.reduce((total, queryToken) =>
      total + (pageTokens.some((pageToken) => tokenMatches(queryToken, pageToken)) ? 1 : 0), 0);
    if (score === 0) continue;
    if (!best
      || score > best.score
      || (score === best.score && preferredLocale(page.url) && !preferredLocale(best.page.url))
      || (score === best.score && preferredLocale(page.url) === preferredLocale(best.page.url)
          && page.url.length < best.page.url.length)) {
      best = { page, score };
    }
  }
  return best?.page ?? null;
}

function baseReview(
  action: ContentAction,
  fingerprint: string,
  input: {
    decision: EditorialDecisionValue;
    pageFit: PageFit;
    title: string;
    scope: string;
    rationale: string;
    confidence: number;
    mustPreserve: string[];
    targetUrl: string | null;
  },
): EditorialReview {
  const originalTarget = action.targetUrl;
  const targetClass = classifyEditorialTarget(input.targetUrl).targetClass;
  return {
    ...input,
    fingerprint,
    targetUrl: input.targetUrl,
    originalTargetUrl: originalTarget,
    targetClass,
  };
}

export function deterministicEditorialReview(
  action: ContentAction,
  options: { landingPages?: EditorialCandidatePage[] } = {},
): EditorialReview {
  const landingPages = options.landingPages ?? [];
  const fingerprint = editorialFingerprint(action, landingPages);
  const targetInfo = classifyEditorialTarget(action.targetUrl);
  const candidate = !targetInfo.durable ? chooseLandingPage(action, landingPages) : null;

  if (!targetInfo.durable) {
    if (candidate) {
      return baseReview(action, fingerprint, {
        decision: "add_section",
        pageFit: "partial",
        title: `Add a focused section to “${candidate.title || candidate.url}”`,
        scope: `Add the “${action.primaryQuery}” intent to the durable landing page “${candidate.title || candidate.url}” as a focused section. Do not edit the original product or listing page. Keep the rest of the landing page intact.`,
        rationale: `The original target is a ${targetInfo.targetClass} page (${targetInfo.reason}), which is too volatile for editorial content. A related category or landing page is the durable target.`,
        confidence: 78,
        mustPreserve: ["existing landing-page structure", "existing product/listing pages unchanged"],
        targetUrl: candidate.url,
      });
    }

    const dismiss = action.expectedClicks < 5;
    return baseReview(action, fingerprint, {
      decision: dismiss ? "dismiss" : "new_article",
      pageFit: "none",
      title: dismiss
        ? `Dismiss “${action.primaryQuery}”`
        : `Create an article for “${action.primaryQuery}”`,
      scope: dismiss
        ? `No durable landing page or meaningful upside justifies this ${targetInfo.targetClass} update.`
        : `Create a durable article or landing page for “${action.primaryQuery}”. Do not update the original ${targetInfo.targetClass} page.`,
      rationale: `The original target is a ${targetInfo.targetClass} page (${targetInfo.reason}) and no suitable durable landing page was found.`,
      confidence: 66,
      mustPreserve: [],
      targetUrl: null,
    });
  }

  const queryTokens = tokens(action.primaryQuery || action.title);
  const pageText = [action.page?.title, action.page?.description].filter(Boolean).join(" ");
  const pageTokens = tokens(pageText);
  const overlap = queryTokens.reduce((total, queryToken) =>
    total + (pageTokens.some((pageToken) => tokenMatches(queryToken, pageToken)) ? 1 : 0), 0);
  const localIntent = /\b(near me|nearby|in [a-z][a-z .'-]+|local|directions|open now)\b/i.test(action.primaryQuery);
  const pageFit: PageFit = !action.page || queryTokens.length === 0 || overlap === 0
    ? "none"
    : overlap >= 2 || queryTokens.length === 1
      ? "strong"
      : "partial";
  const pageTitle = action.page?.title || action.targetUrl || "the page";

  if (pageFit === "none") {
    return baseReview(action, fingerprint, {
      decision: action.expectedClicks < 5 ? "dismiss" : "new_article",
      pageFit,
      title: action.expectedClicks < 5
        ? `Dismiss “${action.primaryQuery}”`
        : `Create an article for “${action.primaryQuery}”`,
      scope: action.expectedClicks < 5
        ? "No clear page fit and not enough measured upside to justify new content."
        : `Create a new durable article that answers “${action.primaryQuery}”.`,
      rationale: "The query does not match the durable target page well enough for an update.",
      confidence: 62,
      mustPreserve: [],
      targetUrl: null,
    });
  }

  if (localIntent) {
    return baseReview(action, fingerprint, {
      decision: "add_section",
      pageFit,
      title: `Add a nearby-care section to “${pageTitle}”`,
      scope: `Add a focused section to “${pageTitle}” that answers the reader's local “${action.primaryQuery}” intent naturally. Keep the rest of the page intact. This is a section update, not a rewrite.`,
      rationale: "The page is relevant to the entity, but a local/nearby query is a narrower intent. A scoped section avoids forcing the query into the whole article.",
      confidence: 72,
      mustPreserve: ["existing page structure", "existing useful facts", "existing title and URL"],
      targetUrl: action.targetUrl,
    });
  }

  if (pageFit === "partial") {
    return baseReview(action, fingerprint, {
      decision: "add_section",
      pageFit,
      title: `Add a focused section to “${pageTitle}”`,
      scope: `Add the missing intent for “${action.primaryQuery}” to “${pageTitle}” as a focused section. Preserve existing content and do not rewrite the page.`,
      rationale: "The query overlaps only partially with the page, so a full-page rewrite would overreach.",
      confidence: 68,
      mustPreserve: ["existing page structure", "existing useful facts"],
      targetUrl: action.targetUrl,
    });
  }

  return baseReview(action, fingerprint, {
    decision: "update_page",
    pageFit,
    title: action.title,
    scope: action.recommendedAction,
    rationale: "The page and query have strong entity and intent overlap.",
    confidence: 82,
    mustPreserve: ["existing useful facts", "existing URL"],
    targetUrl: action.targetUrl,
  });
}
