import type { PrismaClient } from "@prisma/client";
import { canonicalKeyword } from "./keyword-identity";

export type AeoQuestionEvidence = {
  id: string;
  rawResponseId: string | null;
  dimensions: unknown;
  rawResponse: {
    provider: string;
    product: string;
    endpoint: string;
    locale: string | null;
    status: string;
    payload: unknown;
  } | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** The planner and the paid question selector must agree about the underlying SERP. */
export function attributedSerp(row: AeoQuestionEvidence, locale: string) {
  const dimensions = record(row.dimensions);
  const response = row.rawResponse;
  const query = text(dimensions.query);
  const payload = record(response?.payload);
  if (!row.rawResponseId || !response || response.provider !== "dataforseo" ||
      response.product !== "serp" || response.endpoint !== "google/organic/live/advanced" ||
      response.status !== "succeeded" || !locale || dimensions.locale !== locale ||
      response.locale !== locale || !query || canonicalKeyword(query) !== canonicalKeyword(text(payload.query) ?? "")) {
    return null;
  }
  return { query, payload, rawResponseId: row.rawResponseId };
}

// Whole observations, newest first. Give each surface its own prompt space so
// one long overview can't displace all questions. Count every item left out.
export const PLAN_SEARCH_BYTES_PER_SURFACE = 24 * 1024;
const PAGE_SIZE = 100;

type Observation = {
  evidenceId: string;
  rawResponseId: string;
  observedAt: string;
  locale: string;
  device: string;
  query: string;
} & (
  | { surface: "people_also_ask"; question: string; url: string | null }
  | { surface: "google_ai_overview"; searchedKeyword: string | null; answer: string; citations: string[] }
);

export async function readPlanSearchObservations(
  db: Pick<PrismaClient, "evidenceRecord">,
  input: { siteId: string; projectId: string | null; cutoff: Date },
) {
  const { projectId, siteId, cutoff } = input;
  const items: Observation[] = [];
  const omitted = { people_also_ask: 0, google_ai_overview: 0 };
  const bytes = { people_also_ask: 0, google_ai_overview: 0 };
  const coverage = { rows: 0, excludedRows: 0, invalidItems: 0, omitted, unavailable: !projectId };
  if (!projectId) return { items, coverage };
  const add = (item: Observation) => {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes[item.surface] + size > PLAN_SEARCH_BYTES_PER_SURFACE) {
      omitted[item.surface]++;
      return;
    }
    bytes[item.surface] += size;
    items.push(item);
  };

  for (let skip = 0; ; skip += PAGE_SIZE) {
    const page = await db.evidenceRecord.findMany({
      where: {
        siteId, projectId, site: { projectId, retiredAt: null }, project: { retiredAt: null },
        kind: { in: ["serp_snapshot", "ai_visibility_observation"] },
        observedAt: { lte: cutoff }, createdAt: { lte: cutoff },
        OR: [{ supersededById: null }, { supersededBy: { createdAt: { gt: cutoff } } }],
      },
      orderBy: [{ observedAt: "desc" }, { id: "asc" }],
      take: PAGE_SIZE, skip,
      select: {
        id: true, kind: true, dimensions: true, observedAt: true, rawResponseId: true,
        rawResponse: { select: {
          id: true, createdAt: true, deliveredAt: true, status: true, provider: true,
          product: true, endpoint: true, locale: true, payload: true,
        } },
      },
    });
    for (const row of page) {
      coverage.rows++;
      const dimensions = record(row.dimensions);
      const raw = row.rawResponse;
      const locale = text(dimensions.locale);
      const device = text(dimensions.device);
      if (!raw || raw.id !== row.rawResponseId || raw.deliveredAt > cutoff || raw.createdAt > cutoff ||
          !locale || locale !== raw.locale || !device || raw.status !== "succeeded" || raw.provider !== "dataforseo") {
        coverage.excludedRows++;
        continue;
      }
      const source = { evidenceId: row.id, rawResponseId: raw.id, observedAt: row.observedAt.toISOString(), locale, device };
      const overview = (query: string, searchedKeyword: string | null, answer: unknown, links: unknown) => {
        const value = text(answer);
        if (!value) {
          coverage.invalidItems++;
          return;
        }
        const citations = Array.isArray(links) ? links.filter((link): link is string =>
          typeof link === "string" && /^https?:\/\//i.test(link) && URL.canParse(link)) : [];
        if (Array.isArray(links)) coverage.invalidItems += links.length - citations.length;
        add({ ...source, surface: "google_ai_overview", query, searchedKeyword, answer: value, citations });
      };
      if (row.kind === "serp_snapshot") {
        const serp = attributedSerp(row, locale);
        if (!serp) {
          coverage.excludedRows++;
          continue;
        }
        const { query, payload } = serp;
        if (Array.isArray(payload.peopleAlsoAsk)) for (const entry of payload.peopleAlsoAsk) {
          const item = record(entry);
          const question = text(item.question);
          if (question) add({ ...source, surface: "people_also_ask", query, question, url: text(item.url) });
          else coverage.invalidItems++;
        }
        if (Array.isArray(payload.aiOverviews)) for (const entry of payload.aiOverviews) {
          const item = record(entry);
          overview(query, text(payload.query), item.text, item.citations);
        }
      } else {
        const payload = record(raw.payload);
        const market = record(payload.locale);
        const query = text(dimensions.question);
        if (raw.product !== "ai_visibility" || raw.endpoint !== "serp/google/organic/live/advanced" ||
            dimensions.surface !== "google_ai_overview" || payload.provider !== dimensions.surface ||
            payload.state !== "succeeded" || !query || query !== text(payload.question) ||
            device !== payload.device || locale !== `${market.languageCode}:${market.locationCode}` ||
            (dimensions.searchedKeyword != null && dimensions.searchedKeyword !== payload.searchedKeyword)) {
          coverage.excludedRows++;
          continue;
        }
        overview(query, text(payload.searchedKeyword), payload.answerText, payload.citations);
      }
    }
    if (page.length < PAGE_SIZE) break;
  }
  return { items, coverage };
}

export type PlanSearchObservations = Awaited<ReturnType<typeof readPlanSearchObservations>>;

export function searchCoverageNote({ items, coverage }: PlanSearchObservations) {
  if (coverage.unavailable) return "Search measurements unavailable: no project scope.";
  const questions = items.filter((item) => item.surface === "people_also_ask").length;
  return `${coverage.rows} search evidence rows; ${coverage.excludedRows} excluded, ${coverage.invalidItems} invalid items; ` +
    `${questions} People Also Ask questions (${coverage.omitted.people_also_ask} omitted), ` +
    `${items.length - questions} AI Overviews (${coverage.omitted.google_ai_overview} omitted).`;
}
