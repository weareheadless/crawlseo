import type { StoryMapRole } from "@/lib/research/job-map";

/**
 * The plan (SPEC §3): holes found in the story map, kept as measured items.
 *
 * Types and vocabulary live here so the hole finder, the slot order, the board
 * and the CLI agree on one shape. No tenant names or branches: every rule is
 * arithmetic over the story, the map, the crawl and Search Console.
 */

export type PlanHole =
  | "not_ranking"
  | "unlinked_product"
  | "wrong_audience"
  | "off_story"
  | "missing_page"
  | "no_next_step";

export type PlanMeasure =
  | "not_ranking_pages"
  | "unlinked_product_pages"
  | "wrong_audience_share"
  | "off_story_clicks_28d"
  | "demand_query_impressions_28d"
  | "segment_offer_pages"
  | "no_next_step_pages";

export const PLAN_MEASURE_LABELS: Record<PlanMeasure, string> = {
  not_ranking_pages: "Not-ranking pages (action pages excluded; product pages measured by hub link)",
  unlinked_product_pages: "Product pages not indexable or not linked from their job hub",
  wrong_audience_share: "Highest own-segment share of judged non-brand impressions (90d)",
  off_story_clicks_28d: "Page clicks (28d)",
  demand_query_impressions_28d: "Demand query impressions (28d)",
  segment_offer_pages: "Offer pages serving segment",
  no_next_step_pages: "Pages with no next step",
};

export type PlanBaselineWindow = { start: string; end: string };

export type PlanBaseline = {
  value: number | null;
  window: PlanBaselineWindow | null;
  source: string;
};

export type PlanDemandLabel = "measured" | "estimate" | "absent";

export type PlanDemand = {
  value: number | null;
  label: PlanDemandLabel;
  source: "search_console" | "keyword_volume" | "none";
};

/**
 * Statuses: `proposed` and `accepted` are open (accepted is the owner's
 * decision); `dismissed` stays dismissed forever; `done` is an accepted item
 * whose check now passes; `closed` is a proposed item whose hole is no longer
 * detected (nobody accepted it). A hole that recurs reopens a done or closed
 * item. No schema migration is needed: PlanItem.status is a text column.
 */
export type PlanItemStatus = "proposed" | "accepted" | "dismissed" | "done" | "closed";
export type PlanItemSource = "hole" | "review";

export type PlanReasonCode = "no_trusted_story" | "no_story_map" | "no_completed_crawl";

export type PlanPageRef = {
  url: string;
  path: string;
  role?: StoryMapRole;
  status?: string;
  /** The page's type (entry, guide, offer, action, product...), when known. */
  pageType?: string;
  /** The job that owns this page, when one does. */
  job?: string | null;
  /** The page's own title/h1 from the latest crawl, when known. */
  title?: string | null;
  /** Why the page is in this item (off_story attribution reason, or unlinked_product page reason). */
  reason?: string;
};

export type PlanItemView = {
  id: string | null;
  key: string;
  hole: PlanHole | string | null;
  source: string;
  /** Null only for off_story items ("Outside the plan"). */
  segment: string | null;
  segmentName: string | null;
  role: StoryMapRole | string;
  targetUrl: string | null;
  newPage: boolean;
  jobSlug: string | null;
  pages: PlanPageRef[];
  measure: PlanMeasure | string;
  measureLabel: string;
  baseline: PlanBaseline;
  currentValue: number | null;
  doneWhen: string;
  status: PlanItemStatus | string;
  decidedBy: string | null;
  decidedAt: string | null;
  demand: PlanDemand;
  urgency: number;
  createdAt: string | null;
  updatedAt: string | null;
};

export type PlanSlotVariant = {
  url: string;
  path: string;
};

export type PlanSlotView = {
  key: string;
  url: string | null;
  path: string | null;
  pageType: string | null;
  segment: string;
  segmentName: string | null;
  role: StoryMapRole | string;
  status: string;
  /** The page's job, when it has one. */
  job: string | null;
  newPage: boolean;
  demand: PlanDemand;
  urgency: number;
  /** Locale translations folded under this source page. */
  variants?: PlanSlotVariant[];
};

export type PlanReadMeta = {
  hasSearchConsole: boolean;
  current28: PlanBaselineWindow | null;
  previous28: PlanBaselineWindow | null;
  evidence90: PlanBaselineWindow | null;
  crawlId: string | null;
  crawlDate: string | null;
};

export type PlanLinkCoverage = {
  pagesWithSegments: number;
  complete: number;
  linksNotStored: number;
  linksOutsideCrawl: number;
};

export type PlanCardPlacement = "job" | "outside" | "dropped";

/** Active card state; `duplicate` cards are folded into their survivor. */
export type PlanCardState = "attached" | "outside" | "dropped" | "duplicate";

/** Code-owned facts about a card that never change its stored status. */
export type PlanCardFlag = "no longer reproduced" | "expired";

export type PlanCardView = {
  id: string;
  /** Stored card title; null on a dropped hygiene-residue card that is out of the plan. */
  title: string | null;
  /** The stored summary behind the title, in the producer's own words. */
  summary: string | null;
  type: string;
  /** The stored Opportunity status, unchanged by code. */
  status: string;
  placement: PlanCardPlacement;
  state: PlanCardState;
  /** The job owning the target page, or the job named by a no-target card. */
  jobSlug: string | null;
  /** The job's highest-priority story segment, when it has one. */
  segment: string | null;
  targetUrl: string | null;
  targetPath: string | null;
  actionKind: string;
  /** The ladder step this card's evidence belongs to (type -> step table). */
  step: "findable" | "exists" | "right_audience" | "leads_to_offer" | "ranks" | null;
  /** The question a business-fact card needs the owner to answer, when it needs one. */
  question: string | null;
  /** The surviving card this duplicate is collapsed into. */
  duplicateOf: string | null;
  /** Duplicate card ids collapsed into this survivor. */
  mergedCardIds: string[];
  flags: PlanCardFlag[];
  expiresAt: string | null;
  reasons: string[];
};

export type PlanPageLinkEvidence = {
  /** AuditPage.internalLinks: distinct internal targets the crawl found on the page. */
  internalLinks: number;
  /** Distinct internal target URLs stored in AuditLink for the page. */
  storedTargets: number;
};

export type PlanJobSummary = {
  slug: string;
  name: string;
  statement: string;
  stage: string;
  page: string | null;
  /** The hub page's title/h1 from the latest crawl, when known. */
  pageTitle?: string | null;
  segments: string[];
};

export type PlanWorkLane = "site_agent" | "editorial" | "owner_question";

export type PlanWorkView = {
  lane: PlanWorkLane;
  kind: string;
  question: string | null;
  status: string;
  taskId: string | null;
  taskKind: string | null;
  taskStatus: string | null;
  editorialState: string | null;
  briefId: string | null;
};

export type PlanReviewPick = {
  planItemId: string | null;
  planItemKey: string | null;
  why: string;
};

export type PlanReadResult = {
  reason: string | null;
  reasonCode: PlanReasonCode | null;
  items: PlanItemView[];
  /** Items with a segment, in plan order. */
  plan: PlanItemView[];
  /** Off-story items with segment null, in plan order, shown under "Outside the plan". */
  outside: PlanItemView[];
  /** Open Opportunity cards assessed for this plan; `outside` are cards no job owns. */
  cards: PlanCardView[];
  /** Every page with segments as a slot, plus the new pages holes call for, in slot order. */
  slots: PlanSlotView[];
  /** Link evidence for pages with segments: complete vs the two unknown kinds. */
  linkCoverage: PlanLinkCoverage;
  storySegments: Array<{ key: string; name: string }>;
  /** Jobs in the stored story map, so the board can name them in the owner's words. */
  jobs: PlanJobSummary[];
  meta: PlanReadMeta;
  generatedAt: string;
  /** Work already dispatched for plan items, keyed by plan item id/key. */
  work?: Record<string, PlanWorkView>;
  /** Latest valid review initiatives that named plan items for This month. */
  thisMonthPicks?: PlanReviewPick[];
  thisMonthSource?: "review" | "plan_order";
};

/** The fields the view needs from a stored or proposed PlanItem row. */
export type PlanItemRecordInput = {
  id?: string | null;
  projectId: string;
  siteId: string;
  reviewId: string | null;
  key: string;
  segment: string | null;
  role: string;
  targetUrl: string | null;
  newPage: boolean;
  jobSlug: string | null;
  pages: unknown;
  source: string;
  hole: string | null;
  measure: string;
  baseline: unknown;
  doneWhen: string;
  status: string;
  decidedBy: string | null;
  decidedAt: Date | string | null;
  createdAt: Date | string | null;
  updatedAt: Date | string | null;
};
