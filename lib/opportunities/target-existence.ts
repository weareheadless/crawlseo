/**
 * Current target existence from the latest completed site crawl.
 *
 * A structured page-creation decision (`newPage: true` / `target.newAsset: true`)
 * is only executable while the crawl proves the target does not already exist.
 * Existence and coverage are facts read from the stored crawl:
 *
 * - a target present in the latest completed crawl blocks a `detected` create;
 * - an incomplete/sampled crawl (no crawl, capped, or blocked pages) cannot
 *   prove absence and fails closed for a `detected` create;
 * - accepted and historical work is preserved, not re-judged by this check.
 *
 * Same-site comparison uses the shared `pageIdentity` (path + query, URL
 * encoding normalized) with `pageHostScope` kept separate so another host's
 * path can never collide with this site's crawl.
 */
import type { PrismaClient } from "@prisma/client";

import { decisionView } from "@/lib/opportunities/decision-view";
import { pageHostScope, pageIdentity } from "@/lib/opportunities/page-identity";

export type TargetExistenceContext = {
  /** Latest completed crawl id, when one exists. */
  crawlId: string | null;
  /** True only when the latest completed crawl covered the whole site. */
  coverageComplete: boolean;
  /** Normalized host scope of the site, used for relative target paths. */
  siteHost: string | null;
  /** `${host}\u0000${pageIdentity}` for every page the crawl assessed successfully. */
  pages: ReadonlySet<string>;
};

export type TargetEligibilityReason = "target_exists" | "target_unknown" | "coverage_unknown" | null;

export type TargetEligibility = {
  eligible: boolean;
  reason: TargetEligibilityReason;
};

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeHost(domain: unknown): string | null {
  const value = text(domain);
  if (!value) return null;
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return pageHostScope(candidate);
}

function safePageIdentity(value: string): string | null {
  try {
    const identity = pageIdentity(value);
    return identity || null;
  } catch {
    return null;
  }
}

function sameSiteKey(host: string | null, identity: string): string {
  return `${host ?? ""}\u0000${identity}`;
}

function parseTargetUrl(value: string): { host: string | null; identity: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
  const identity = safePageIdentity(trimmed);
  if (!identity) return null;
  const host = pageHostScope(trimmed);
  return { host, identity };
}

/** The target URL a structured create decision names, including relative paths. */
function createTargetUrl(decision: unknown, viewPageUrl: string | null): string | null {
  const raw = record(decision);
  if (Array.isArray(raw.targets)) {
    for (const entry of raw.targets) {
      const target = record(entry);
      if (target.role === "new_asset" && text(target.pageUrl)) return text(target.pageUrl);
    }
  }
  const target = record(raw.target);
  if (text(target.url)) return text(target.url);
  return viewPageUrl;
}

/**
 * Whether a stored decision is a structured page-creation decision, and the
 * URL it creates. Returns null for every decision that is not a create.
 */
export function structuredNewAssetTarget(recommendationDecision: unknown): { targetUrl: string | null } | null {
  const view = decisionView(recommendationDecision);
  if (view.newPage !== true) return null;
  return { targetUrl: createTargetUrl(recommendationDecision, view.pageUrl) };
}

/**
 * The one shared eligibility check. Only `detected` structured creates are
 * judged; accepted/in-progress/delivered/history rows stay untouched.
 */
export function targetEligibility(
  row: { status?: unknown; recommendationDecision?: unknown },
  context: TargetExistenceContext | null | undefined,
): TargetEligibility {
  const decision = structuredNewAssetTarget(row.recommendationDecision);
  if (!decision) return { eligible: true, reason: null };
  // Accepted work and history are preserved; this gate only holds new proposals.
  if (row.status !== "detected") return { eligible: true, reason: null };
  if (!decision.targetUrl) return { eligible: false, reason: "target_unknown" };

  const parsed = parseTargetUrl(decision.targetUrl);
  if (!parsed) return { eligible: false, reason: "target_unknown" };
  const host = parsed.host ?? context?.siteHost ?? null;
  if (!host) return { eligible: false, reason: "coverage_unknown" };
  if (!context) return { eligible: false, reason: "coverage_unknown" };

  if (context.pages.has(sameSiteKey(host, parsed.identity))) {
    return { eligible: false, reason: "target_exists" };
  }
  if (!context.coverageComplete) return { eligible: false, reason: "coverage_unknown" };
  return { eligible: true, reason: null };
}

/** True when the row is a structured create that the current crawl rejects. */
export function targetExistsForCreate(
  recommendationDecision: unknown,
  context: TargetExistenceContext | null | undefined,
): boolean {
  const decision = structuredNewAssetTarget(recommendationDecision);
  if (!decision?.targetUrl) return false;
  const parsed = parseTargetUrl(decision.targetUrl);
  if (!parsed) return false;
  const host = parsed.host ?? context?.siteHost ?? null;
  if (!host || !context) return false;
  return context.pages.has(sameSiteKey(host, parsed.identity));
}

export type TargetExistenceDb = Partial<Pick<PrismaClient, "site" | "crawl" | "auditPage">>;

type SiteReader = {
  findFirst?: (args: unknown) => Promise<{ id?: unknown; domain?: unknown } | null>;
};
type CrawlReader = {
  findFirst?: (args: unknown) => Promise<{ id?: unknown; pagesFound?: unknown; maxPages?: unknown } | null>;
};
type AuditPageReader = {
  findMany?: (args: unknown) => Promise<Array<{ url?: unknown; statusCode?: unknown }> | null | undefined>;
};

/**
 * Read the latest completed site crawl once for a site/project and index its
 * same-site page identities. No per-row queries: callers evaluate any number of
 * rows in memory against the returned context.
 */
export async function loadTargetExistence(
  db: unknown,
  input: { siteId?: string | null; siteDomain?: string | null; projectId?: string | null },
): Promise<TargetExistenceContext> {
  const root = (db ?? {}) as { site?: SiteReader; crawl?: CrawlReader; auditPage?: AuditPageReader };
  let siteId = text(input.siteId) || null;
  let siteHost = normalizeHost(input.siteDomain);
  const projectId = text(input.projectId) || null;
  let siteResolved = Boolean(siteId);

  if ((!siteId || !siteHost) && typeof root.site?.findFirst === "function") {
    try {
      const where = siteId ? { id: siteId } : projectId ? { projectId } : null;
      if (where) {
        const site = await root.site.findFirst(
          siteId
            ? { where, select: { id: true, domain: true } }
            : { where, orderBy: { createdAt: "asc" }, select: { id: true, domain: true } },
        );
        if (site) {
          siteResolved = true;
          if (!siteId && typeof site.id === "string" && site.id.trim()) siteId = site.id.trim();
          if (!siteHost) siteHost = normalizeHost(site.domain);
        }
      }
    } catch {
      // Unknown coverage stays fail-closed for creates.
    }
  }

  const unknown = (crawlId: string | null = null): TargetExistenceContext => ({
    crawlId,
    coverageComplete: false,
    siteHost,
    pages: new Set<string>(),
  });
  if (!siteResolved || typeof root.crawl?.findFirst !== "function") return unknown();

  let crawl: { id?: unknown; pagesFound?: unknown; maxPages?: unknown } | null = null;
  try {
    crawl = await root.crawl.findFirst({
      where: siteId ? { siteId, status: "COMPLETED" } : { status: "COMPLETED" },
      orderBy: { finishedAt: "desc" },
      select: { id: true, pagesFound: true, maxPages: true },
    });
  } catch {
    return unknown();
  }
  const crawlId = crawl && typeof crawl.id === "string" && crawl.id.trim() ? crawl.id.trim() : null;
  if (!crawl || !crawlId) return unknown();
  if (typeof root.auditPage?.findMany !== "function") return unknown(crawlId);

  let rows: Array<{ url?: unknown; statusCode?: unknown }> | null | undefined;
  try {
    rows = await root.auditPage.findMany({
      where: { crawlId },
      select: { url: true, statusCode: true },
    });
  } catch {
    return unknown(crawlId);
  }

  const pages = new Set<string>();
  const hosts = new Set<string>();
  let blocked = false;
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    const status = typeof row?.statusCode === "number" ? row.statusCode : null;
    if (status !== null && status >= 400) {
      blocked = true;
      continue;
    }
    const url = text(row?.url);
    if (!url) continue;
    const parsed = parseTargetUrl(url);
    if (!parsed) continue;
    const host = parsed.host ?? siteHost;
    if (!host) continue;
    pages.add(sameSiteKey(host, parsed.identity));
    hosts.add(host);
  }
  if (!siteHost && hosts.size === 1) siteHost = [...hosts][0] ?? null;

  const pagesFound = typeof crawl.pagesFound === "number" ? crawl.pagesFound : list.length;
  const maxPages = typeof crawl.maxPages === "number" ? crawl.maxPages : 0;
  const capped = maxPages > 0 && (pagesFound >= maxPages || list.length >= maxPages);
  return {
    crawlId,
    coverageComplete: !capped && !blocked,
    siteHost,
    pages,
  };
}
