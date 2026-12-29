import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import { canonicalKeyword } from "@/lib/research/keyword-identity";

/**
 * Search seeds for a site with no measured demand.
 *
 * Search Console may have too little visibility to seed discovery. Owner service
 * labels and offer context are not necessarily phrases buyers search, so the
 * model uses the business and market context to propose possible search language.
 *
 * There is no deterministic fallback: string surgery on service labels is a
 * market judgement made by code. The model call runs on the host chain, which
 * moves to another account on a quota or limit; if it still yields nothing, the
 * month buys no discovery seeds and the caller says so.
 */

export type DiscoverySeedInput = {
  domain: string;
  language: string;
  businessName: string | null;
  services: string[];
  location: string | null;
  serviceArea: string[];
  audience: string | null;
  /** Page titles and H1s: how the site already talks about its work. */
  pageTitles: string[];
  /** Phrases already measured, so the model does not spend a seed on them. */
  knownQueries: string[];
  limit: number;
  market?: { country: string | null; locationCode: number | null };
  offers?: unknown[];
};

export type DiscoverySeedResult = {
  seeds: string[];
  source: "model" | "none";
  model: string | null;
  error: string | null;
  excluded?: number;
};

export async function proposeDiscoverySeeds(input: DiscoverySeedInput): Promise<DiscoverySeedResult> {
  const config = contentWriterConfig();
  if (!config) {
    return { seeds: [], source: "none", model: null, error: "No model account is configured (host LLM chain or CONTENT_LLM_API_KEY)" };
  }

  const payload = {
    domain: input.domain,
    language: input.language,
    business: {
      name: input.businessName,
      services: input.services,
      location: input.location,
      serviceArea: input.serviceArea,
      audience: input.audience,
      market: input.market,
      offers: input.offers,
    },
    pageTitles: input.pageTitles,
    alreadyMeasured: input.knownQueries,
    limit: input.limit,
  };
  const system = [
    "Use the supplied business, market, offers, pages, and measured queries to judge whether there are useful buyer search phrases to discover.",
    "Offers with zero measured visibility are in scope; they are not excluded just because current search data is absent. You may return no seeds when none are justified.",
    "Return concise phrases buyers might search, in the site language. Do not include the brand name or repeat a measured phrase.",
    `Return exactly one JSON object: { seeds: string[] } with at most ${input.limit} entries, most valuable first.`,
  ].join("\n");

  try {
    const parsed = await chatJson({
      config,
      system,
      user: JSON.stringify(payload),
      temperature: 0.2,
      attempts: 2,
      timeoutMs: 90_000,
      jsonMode: false,
    });
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as Record<string, unknown>).seeds)) {
      return { seeds: [], source: "none", model: config.model, error: "the model returned an invalid seed response" };
    }
    const rows = (parsed as Record<string, unknown>).seeds as unknown[];
    const known = new Set(input.knownQueries.map(canonicalKeyword).filter(Boolean));
    const seeds: string[] = [];
    const seen = new Set<string>();
    let excluded = 0;
    for (const row of rows) {
      if (typeof row !== "string") {
        excluded++;
        continue;
      }
      const seed = row.trim().replace(/\s+/g, " ");
      if (!seed || seed.length > 70) {
        excluded++;
        continue;
      }
      const key = canonicalKeyword(seed);
      if (!key || known.has(key) || seen.has(key)) {
        excluded++;
        continue;
      }
      seen.add(key);
      seeds.push(seed);
    }
    return { seeds, source: "model", model: config.model, error: null, ...(excluded ? { excluded } : {}) };
  } catch (error) {
    return {
      seeds: [],
      source: "none",
      model: config.model,
      error: error instanceof Error ? error.message.slice(0, 200) : "seed proposal failed",
    };
  }
}
