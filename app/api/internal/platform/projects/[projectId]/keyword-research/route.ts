import { resolveProjectId } from "@/lib/platform/platform-ref";
import { authorizePlatformCaller, noStore } from "@/lib/platform/internal-auth";
import { researchError } from "@/lib/platform/keyword-research-http";
import {
  listArticleKeywordResearch,
  requestArticleKeywordResearch,
} from "@/lib/dataforseo/article-research";

/**
 * Keyword research for any tenant the platform has already registered, app to app.
 *
 *   POST /api/internal/platform/projects/{platform:<customerId> | projectId}/keyword-research
 *     { queries: string[5..10], language, country, idea_key?, idea_summary?, idempotency_key? }
 *   GET  same path ?period=YYYY-MM&limit=n   lists runs
 *
 * The same bounded DataForSEO keyword-overview task the project's MCP tool reserves
 * (`requestArticleKeywordResearch`): the project's own grant, research policy, interval and
 * monthly allowance apply unchanged. Nothing here is per tenant: the platform token reaches every
 * registered project; a workspace-gateway caller only its own. 202 with the run; read the result
 * at `.../keyword-research/{runId}`.
 */
async function authorizeProject(req: Request, raw: string): Promise<string | Response> {
  const caller = await authorizePlatformCaller(req);
  if (caller instanceof Response) return caller;
  const projectId = await resolveProjectId(raw);
  if (!projectId) return noStore({ error: "Project not found" }, 404);
  if (caller.actor === "workspace-gateway" && !caller.claims.crawlseo_projects.includes(projectId)) {
    return noStore({ error: "Forbidden" }, 403);
  }
  return projectId;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export async function POST(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const projectId = await authorizeProject(req, (await params).projectId);
  if (projectId instanceof Response) return projectId;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const queries = Array.isArray(body?.queries) ? body.queries.map(text).filter(Boolean) : [];
  const language = text(body?.language);
  const country = text(body?.country).toUpperCase();
  if (queries.length < 5 || queries.length > 10 || !language || country.length !== 2) {
    return noStore({ error: "queries (5-10), language and a 2-letter country are required" }, 400);
  }
  const ideaKey = text(body?.idea_key) || `platform:${queries[0]}`;
  const ideaSummary = text(body?.idea_summary) || queries.join(", ");
  const idempotencyKey =
    text(body?.idempotency_key) || `platform:${language}-${country}:${[...queries].sort().join("|")}`;
  try {
    const run = await requestArticleKeywordResearch({
      projectId,
      ideaKey: ideaKey.slice(0, 240),
      ideaSummary: ideaSummary.slice(0, 2000),
      queries,
      language,
      country,
      idempotencyKey: idempotencyKey.slice(0, 240),
    });
    return noStore(run, run.existing ? 200 : 202);
  } catch (error) {
    return researchError(error);
  }
}

export async function GET(req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const projectId = await authorizeProject(req, (await params).projectId);
  if (projectId instanceof Response) return projectId;
  const url = new URL(req.url);
  const period = url.searchParams.get("period") ?? undefined;
  if (period && !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return noStore({ error: "period is YYYY-MM" }, 400);
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? "20") || 20));
  try {
    return noStore(await listArticleKeywordResearch(projectId, period, limit));
  } catch (error) {
    return researchError(error);
  }
}
