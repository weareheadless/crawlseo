import { createHash } from "node:crypto";
import { getSiteLocales, localeQuery, localeVariants } from "@/lib/site-locales";

export type PageVariant = {
  code: string;
  route: string;
  url: string;
  isDefault: boolean;
  query: { key: string; value: string } | null;
  excludeQuery: { key: string; value: string } | null;
  alternateRoute: string | null;
};

export async function pageVariantsFor(siteId: string, baseRoute: string, domain: string): Promise<PageVariant[]> {
  const host = domain.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const locales = await getSiteLocales(siteId);
  if (!locales) {
    return [{ code: "default", route: baseRoute, url: `https://${host}${baseRoute}`, isDefault: true, query: null, excludeQuery: null, alternateRoute: null }];
  }
  const variants = localeVariants(locales, baseRoute, domain);
  const queries = variants.map(localeQuery).filter((q): q is NonNullable<typeof q> => Boolean(q));
  return variants.map((variant) => {
    const query = localeQuery(variant);
    const alternateRoute = variant.isDefault ? `/${locales.default}${baseRoute}`.replace(/\/{2,}/g, "/") : null;
    return { ...variant, query, excludeQuery: query ? null : queries[0] ?? null, alternateRoute };
  });
}

type ReviewTask = {
  id: string;
  siteId: string;
  route: string | null;
  draftId: string | null;
  actionId: string | null;
  actionRevision: number | null;
  site: { domain: string };
  action: { revision: number; status: string; targetUrl: string | null; projectId: string | null } | null;
  draft: { updatedAt: Date } | null;
  /** Newest first, with id descending to break ties. */
  artifacts: Array<{ kind: string; content: string | null }>;
};

/** The reviewer and the worker select the very same bytes, including any navigation edit. */
export async function pageReview(task: ReviewTask) {
  const locales = await pageVariantsFor(task.siteId, task.route || "/", task.site.domain);
  const latest = (kind: string) => task.artifacts.find((item) => item.kind === kind)?.content ?? null;
  const variants = locales.map((locale) => ({
    ...locale,
    route: task.route ? locale.route : "",
    url: task.route ? locale.url : "",
    html: latest(locale.isDefault || locales.length === 1 ? "page_html" : `page_html:${locale.code}`),
  }));
  const navigation = latest("navigation_edits");
  // Pick fields explicitly: the delivery query also selects internal ownership fields.
  const pageDigest = createHash("sha256").update(JSON.stringify([
    task.id, task.siteId, task.site.domain, task.route, task.draftId, task.draft?.updatedAt,
    task.actionId, task.actionRevision, task.action?.revision, task.action?.status,
    task.action?.targetUrl, task.action?.projectId, variants, navigation,
  ])).digest("hex");
  return { pageDigest, variants, navigation };
}
