import { analyzeHoles, currentMeasureForItem, demandForItem, linkCoverageForContext, pageRefsForUrls, urgencyForItem, type HoleAnalysis } from "@/lib/plan/holes";
import { planKeyForUrl } from "@/lib/plan/identity";
import { comparePlanEntries, sortPlanItems } from "@/lib/plan/order";
import type { PlanContext } from "@/lib/plan/context";
import {
  PLAN_MEASURE_LABELS,
  type PlanBaseline,
  type PlanCardView,
  type PlanItemRecordInput,
  type PlanItemView,
  type PlanMeasure,
  type PlanReadMeta,
  type PlanReadResult,
  type PlanReasonCode,
  type PlanSlotView,
} from "@/lib/plan/types";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseBaseline(raw: unknown): PlanBaseline {
  const value = asRecord(raw);
  const rawWindow = asRecord(value.window);
  const window =
    typeof rawWindow.start === "string" && typeof rawWindow.end === "string"
      ? { start: rawWindow.start, end: rawWindow.end }
      : null;
  const number = value.value;
  return {
    value: typeof number === "number" && Number.isFinite(number) ? number : null,
    window,
    source: typeof value.source === "string" && value.source ? value.source : "unknown",
  };
}

export function parseStoredPages(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry) out.push(entry);
    else if (entry && typeof entry === "object") {
      const url = (entry as { url?: unknown }).url;
      if (typeof url === "string" && url) out.push(url);
    }
  }
  return [...new Set(out)];
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

export function planMeta(ctx: PlanContext): PlanReadMeta {
  return {
    hasSearchConsole: ctx.hasSearchConsole,
    current28: ctx.window28,
    previous28: ctx.windowPrevious28,
    evidence90: ctx.window90,
    crawlId: ctx.crawl.id,
    crawlDate: ctx.crawl.window.end,
  };
}

export function emptyPlanRead(
  reasonCode: PlanReasonCode,
  reason: string,
  generatedAt = new Date().toISOString()
): PlanReadResult {
  return {
    reason,
    reasonCode,
    items: [],
    plan: [],
    outside: [],
    cards: [],
    slots: [],
    linkCoverage: { pagesWithSegments: 0, complete: 0, linksNotStored: 0, linksOutsideCrawl: 0 },
    storySegments: [],
    jobs: [],
    meta: {
      hasSearchConsole: false,
      current28: null,
      previous28: null,
      evidence90: null,
      crawlId: null,
      crawlDate: null,
    },
    generatedAt,
  };
}

export function buildPlanView(
  ctx: PlanContext,
  records: readonly PlanItemRecordInput[],
  analysis: HoleAnalysis = analyzeHoles(ctx)
): PlanItemView[] {
  const segmentNames = new Map(ctx.storySegments.map((segment) => [segment.key, segment.name]));

  const views: PlanItemView[] = records.map((record) => {
    const isOpen = record.status === "proposed" || record.status === "accepted";
    const proposal = isOpen ? analysis.holesByKey.get(record.key) : undefined;
    const hole = record.hole ?? proposal?.hole ?? record.key.split(":")[0] ?? null;
    const segment = proposal ? proposal.segment : record.segment;
    const role = proposal ? proposal.role : record.role;
    const targetUrl = proposal ? proposal.targetUrl : record.targetUrl;
    const newPage = proposal ? proposal.newPage : record.newPage;
    const jobSlug = proposal ? proposal.jobSlug : record.jobSlug;
    const pageUrls = proposal ? proposal.pages : parseStoredPages(record.pages);
    const urgencyUrls = pageUrls.length > 0 ? pageUrls : targetUrl ? [targetUrl] : [];

    return {
      id: record.id ?? null,
      key: record.key,
      hole,
      source: record.source,
      segment,
      segmentName: segment ? segmentNames.get(segment) ?? segment : null,
      role,
      targetUrl,
      newPage,
      jobSlug,
      pages: pageRefsForUrls(ctx, pageUrls, { hole, jobSlug }),
      measure: record.measure,
      measureLabel: PLAN_MEASURE_LABELS[record.measure as PlanMeasure] ?? record.measure,
      baseline: parseBaseline(record.baseline),
      currentValue: currentMeasureForItem(ctx, analysis, {
        key: record.key,
        hole,
        targetUrl,
        jobSlug,
        newPage,
      }),
      doneWhen: record.doneWhen,
      status: record.status,
      decidedBy: record.decidedBy,
      decidedAt: isoString(record.decidedAt),
      demand: demandForItem(ctx, {
        key: record.key,
        hole,
        targetUrl,
        jobSlug,
        newPage,
      }),
      urgency: urgencyForItem(ctx, urgencyUrls),
      createdAt: isoString(record.createdAt),
      updatedAt: isoString(record.updatedAt),
    };
  });

  return sortPlanItems(views, ctx.segmentOrder);
}

export function buildSlots(ctx: PlanContext, analysis: HoleAnalysis): PlanSlotView[] {
  const segmentNames = new Map(ctx.storySegments.map((segment) => [segment.key, segment.name]));
  const slots: PlanSlotView[] = [];
  for (const record of ctx.attribution) {
    if (record.segments.length === 0) continue;
    const segment = record.segments[0]!;
    const variants = ctx.localeVariants?.get(record.path) ?? [];
    slots.push({
      key: record.url || record.path,
      url: record.url || null,
      path: record.path,
      pageType: record.pageType,
      segment,
      segmentName: segmentNames.get(segment) ?? segment,
      role: record.role,
      status: record.status,
      job: record.job,
      newPage: false,
      demand: demandForItem(ctx, {
        key: `slot:${record.url}`,
        hole: null,
        targetUrl: record.url,
        jobSlug: null,
        newPage: false,
      }),
      urgency: urgencyForItem(ctx, [record.url]),
      ...(variants.length > 0 ? { variants } : {}),
    });
  }
  for (const hole of analysis.holes) {
    if (!hole.newPage || !hole.segment) continue;
    slots.push({
      key: `new:${hole.key}`,
      url: null,
      path: null,
      pageType: null,
      segment: hole.segment,
      segmentName: segmentNames.get(hole.segment) ?? hole.segment,
      role: hole.role,
      status: "new_page",
      job: hole.jobSlug,
      newPage: true,
      demand: demandForItem(ctx, {
        key: hole.key,
        hole: hole.hole,
        targetUrl: hole.targetUrl,
        jobSlug: hole.jobSlug,
        newPage: true,
      }),
      urgency: 0,
    });
  }
  return [...slots].sort((left, right) => comparePlanEntries(left, right, ctx.segmentOrder));
}

export function buildPlanReadFromContext(
  ctx: PlanContext,
  records: readonly PlanItemRecordInput[],
  generatedAt = new Date().toISOString(),
  cards: readonly PlanCardView[] = []
): PlanReadResult {
  const analysis = analyzeHoles(ctx);
  const items = buildPlanView(ctx, records, analysis);
  return {
    reason: null,
    reasonCode: null,
    items,
    plan: items.filter((item) => item.segment !== null),
    outside: items.filter((item) => item.segment === null),
    cards: [...cards],
    slots: buildSlots(ctx, analysis),
    linkCoverage: linkCoverageForContext(ctx),
    storySegments: ctx.storySegments,
    jobs: ctx.jobMap.jobs.map((job) => {
      const pageKey = job.page ? planKeyForUrl(ctx, job.page) : null;
      const crawled = pageKey ? ctx.crawledPages?.get(pageKey) : undefined;
      return {
        slug: job.slug,
        name: job.topic.name,
        statement: job.statement,
        stage: job.stage,
        page: job.page,
        pageTitle: crawled?.h1 ?? crawled?.title ?? null,
        segments: [...job.segments],
      };
    }),
    meta: planMeta(ctx),
    generatedAt,
  };
}

/** The would-be rows a dry run writes: one proposed hole item per hole found. */
export function buildHolePreviewRecords(
  ctx: PlanContext,
  options: { projectId: string; siteId: string; now?: Date }
): PlanItemRecordInput[] {
  const now = options.now ?? new Date();
  const timestamp = now.toISOString();
  const analysis = analyzeHoles(ctx);
  return analysis.holes.map((hole) => ({
    id: null,
    projectId: options.projectId,
    siteId: options.siteId,
    reviewId: null,
    key: hole.key,
    segment: hole.segment,
    role: hole.role,
    targetUrl: hole.targetUrl,
    newPage: hole.newPage,
    jobSlug: hole.jobSlug,
    pages: hole.pages,
    source: "hole",
    hole: hole.hole,
    measure: hole.measure,
    baseline: hole.baseline,
    doneWhen: hole.doneWhen,
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
}
