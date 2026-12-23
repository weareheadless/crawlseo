import type { Prisma } from "@prisma/client";

/**
 * The sites the dashboard lists. A retired site, or a site of a retired
 * project, stays in the database as an audit anchor (receipts and budgets can
 * point at it) but is not a live tenant, so it is not shown. A legacy site with
 * no project is shown while it is not retired.
 */
export const visibleSiteWhere = {
  retiredAt: null,
  OR: [{ projectId: null }, { project: { retiredAt: null } }],
} satisfies Prisma.SiteWhereInput;
