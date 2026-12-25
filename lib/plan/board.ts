import type {
  PlanBaseline,
  PlanCardView,
  PlanItemView,
  PlanJobSummary,
  PlanLinkCoverage,
  PlanReadMeta,
  PlanReadResult,
  PlanReasonCode,
} from "@/lib/plan/types";

/**
 * The board (SPEC §5, phase 4): one ordered queue of work.
 *
 * Every card is a job (or a segment-level item such as missing_page:segment,
 * or a single page with no job). Cards appear in the plan's own order — story
 * segment priority, then the plan's item order — and the board never re-ranks.
 * A card shows the first unfinished step of the fixed ladder:
 *
 *   findable -> exists -> right audience -> leads to the offer -> ranks
 *
 * Code maps each hole to its ladder step; later steps stay collapsed under
 * the card. Each step names a fixed action type for an agent and carries the
 * item's own measure and doneWhen as the done check, in plain words for the
 * owner and as structured fields for an agent. Open Opportunity cards sit
 * under the job they attach to, duplicates folded under their keeper, with
 * `no longer reproduced` and `expired` flags shown as such. Off-story items
 * and outside-placement cards go under "Outside the plan".
 *
 * "This month" shows the 3–5 jobs to work now. Until phase 3 lands the monthly
 * review's pick, this is the first jobs in board order that have an open step;
 * phase 3 plugs in at `selectThisMonthJobs`.
 */

export type PlanLadderStepKey =
  | "findable"
  | "exists"
  | "right_audience"
  | "leads_to_offer"
  | "ranks";

export const PLAN_LADDER_ORDER: readonly PlanLadderStepKey[] = [
  "findable",
  "exists",
  "right_audience",
  "leads_to_offer",
  "ranks",
];

export type PlanLadderStepDef = {
  key: PlanLadderStepKey;
  /** Step name for the owner. */
  title: string;
  /** Fixed action type an agent executes for this step. */
  actionType: string;
  /** Plain words for the owner: what to do for this step. */
  ownerAction: string;
};

export const PLAN_LADDER: Record<PlanLadderStepKey, PlanLadderStepDef> = {
  findable: {
    key: "findable",
    title: "Can be found and reached",
    actionType: "make_findable",
    ownerAction: "Make sure the page can appear in Google and link to it from the job's main page.",
  },
  exists: {
    key: "exists",
    title: "A page exists",
    actionType: "create_page",
    ownerAction: "Create a page that answers this job.",
  },
  right_audience: {
    key: "right_audience",
    title: "Speaks to the right audience",
    actionType: "fix_audience",
    ownerAction: "Rewrite the page so it speaks to the people searching for it.",
  },
  leads_to_offer: {
    key: "leads_to_offer",
    title: "Leads to the offer or next step",
    actionType: "add_next_step",
    ownerAction: "Add a link from this page to the next step toward the offer or contact.",
  },
  ranks: {
    key: "ranks",
    title: "Ranks in search",
    actionType: "improve_ranking",
    ownerAction: "Improve the page so it ranks for the searches this job is about.",
  },
};

/** Plain owner-facing words for plan item states. */
export const OWNER_PLAN_STATUS: Record<string, string> = {
  proposed: "New",
  accepted: "Accepted",
  dismissed: "Dismissed",
  done: "Done",
  closed: "Closed — no longer seen",
};

export function ownerPlanStatus(status: string): string {
  return OWNER_PLAN_STATUS[status] ?? status;
}

/** Plain owner-facing words for open opportunity card states. */
export const OWNER_OPPORTUNITY_STATUS: Record<string, string> = {
  detected: "New",
  accepted: "Accepted",
  in_progress: "In progress",
  delivered: "Delivered",
  parked: "Parked",
  rejected: "Rejected",
  closed: "Closed",
};

export function ownerOpportunityStatus(status: string): string {
  return OWNER_OPPORTUNITY_STATUS[status] ?? status;
}

export function ownerOpportunityFlag(flag: string): string {
  if (flag === "no longer reproduced") return "No longer seen in the latest crawl";
  if (flag === "expired") return "Expired";
  return flag;
}

export const OWNER_MEASURE_LABELS: Record<string, string> = {
  not_ranking_pages: "Pages not ranking yet",
  unlinked_product_pages: "Product pages not reachable from the job's main page",
  wrong_audience_share: "Share of searches that match the page's audience",
  off_story_clicks_28d: "Clicks on pages outside the plan",
  demand_query_impressions_28d: "Searches for this job (impressions)",
  segment_offer_pages: "Pages offering this to this audience",
  no_next_step_pages: "Pages with no next step",
};

export function ownerMeasureLabel(item: Pick<PlanItemView, "measure" | "measureLabel">): string {
  return OWNER_MEASURE_LABELS[item.measure] ?? item.measureLabel;
}

export function ownerDoneWhen(item: Pick<PlanItemView, "hole" | "key" | "measure" | "doneWhen">): string {
  const hole = item.hole ?? item.key.split(":")[0] ?? "";
  if (hole === "missing_page" && item.key.startsWith("missing_page:segment:")) {
    return "At least one page offers this to this audience";
  }
  switch (hole) {
    case "unlinked_product":
      return "Every product page can be found and is linked from the job's main page";
    case "missing_page":
      return "A page on the site answers this job";
    case "wrong_audience":
      return "The page ranks for the audience it is written for";
    case "no_next_step":
      return "Every page links to a next step";
    case "not_ranking":
      return "None of these pages are left as ranking problems";
    case "off_story":
      return "The page is no longer outside the plan, or it has been removed from the site";
    default:
      return item.doneWhen;
  }
}

export function ownerMeasureValue(measure: string, value: number | null): string {
  if (value === null) return "not measured yet";
  if (measure === "wrong_audience_share") return `${(value * 100).toFixed(1)}%`;
  return String(value);
}

export function ownerDoneCheckPlain(item: PlanItemView): string {
  return `Done when ${ownerDoneWhen(item).toLowerCase()}. Now: ${ownerMeasureValue(item.measure, item.currentValue)}; when added: ${ownerMeasureValue(item.measure, item.baseline.value)}.`;
}

/** Code maps every existing hole onto the fixed ladder. */
export const PLAN_HOLE_STEP: Record<string, PlanLadderStepKey> = {
  unlinked_product: "findable",
  missing_page: "exists",
  wrong_audience: "right_audience",
  no_next_step: "leads_to_offer",
  not_ranking: "ranks",
};

export function planStepForHole(hole: string | null | undefined, key = ""): PlanLadderStepKey | null {
  const resolved = hole ?? key.split(":")[0] ?? "";
  if (resolved === "off_story") return null;
  return PLAN_HOLE_STEP[resolved] ?? null;
}

function stepRank(step: PlanLadderStepKey): number {
  return PLAN_LADDER_ORDER.indexOf(step);
}

export type PlanDoneCheck = {
  /** The item's measure: the number code reads for the check. */
  measure: string;
  measureLabel: string;
  /** The item's done rule: what code checks for completion. */
  doneWhen: string;
  currentValue: number | null;
  baseline: PlanBaseline;
  /** True when the hole is gone (item is done or closed as no longer detected). */
  passes: boolean;
};

export type PlanBoardItem = {
  item: PlanItemView;
  step: PlanLadderStepKey;
  actionType: string;
  ownerAction: string;
  /** Plain words for the owner: the done when rule and the measure label. */
  ownerDoneWhen: string;
  ownerMeasureLabel: string;
  /** Plain words for the owner: the done check. */
  doneCheckPlain: string;
  doneCheck: PlanDoneCheck;
  open: boolean;
};

export type PlanBoardStep = {
  key: PlanLadderStepKey;
  title: string;
  actionType: string;
  ownerAction: string;
  open: boolean;
  items: PlanBoardItem[];
};

export type PlanBoardOpportunityGroup = {
  keeper: PlanCardView;
  /** Duplicate cards collapsed under the keeper. */
  duplicates: PlanCardView[];
};

export type PlanBoardCardStatus = "open" | "done" | "closed" | "dismissed" | "mixed";

export type PlanBoardCard = {
  key: string;
  kind: "job" | "segment" | "page";
  title: string;
  subtitle: string | null;
  jobSlug: string | null;
  jobStatement: string | null;
  segment: string | null;
  segmentName: string | null;
  role: string | null;
  targetUrl: string | null;
  newPage: boolean;
  pagePaths: string[];
  steps: PlanBoardStep[];
  /** The first unfinished (open) step on the ladder; null when nothing is open. */
  activeStep: PlanBoardStep | null;
  /** Every step other than activeStep, collapsed under the card. */
  otherSteps: PlanBoardStep[];
  open: boolean;
  status: PlanBoardCardStatus;
  items: PlanItemView[];
  /** Open Opportunity cards attached to this job, duplicates folded under keeper. */
  opportunities: PlanBoardOpportunityGroup[];
  thisMonth: boolean;
  thisMonthWhy: string | null;
};

export type PlanBoard = {
  reason: string | null;
  reasonCode: PlanReasonCode | null;
  cards: PlanBoardCard[];
  /** The 3–5 jobs to work now, in board order. */
  thisMonth: PlanBoardCard[];
  /** Open cards not in This month, in board order. */
  rest: PlanBoardCard[];
  /** Cards with no unfinished step (done, closed as no longer detected, dismissed). */
  finished: PlanBoardCard[];
  /** Off-story items, in plan order. */
  outside: PlanItemView[];
  /** Outside-placement cards with their duplicates folded under keeper. */
  outsideCards: PlanBoardOpportunityGroup[];
  linkCoverage: PlanLinkCoverage;
  meta: PlanReadMeta;
  storySegments: Array<{ key: string; name: string }>;
  jobs: PlanJobSummary[];
  generatedAt: string;
};

/** The monthly focus is 3–5 jobs; until phase 3 lands we take up to 5 in board order. */
export const MONTHLY_FOCUS_MIN_JOBS = 3;
export const MONTHLY_FOCUS_MAX_JOBS = 5;

function isOpenStatus(status: string): boolean {
  return status === "proposed" || status === "accepted";
}

export function planDoneCheck(item: PlanItemView): PlanDoneCheck {
  return {
    measure: item.measure,
    measureLabel: item.measureLabel,
    doneWhen: item.doneWhen,
    currentValue: item.currentValue,
    baseline: item.baseline,
    passes: item.status === "done" || item.status === "closed",
  };
}

export function doneCheckPlain(item: PlanItemView): string {
  return ownerDoneCheckPlain(item);
}

function itemHole(item: PlanItemView): string | null {
  return item.hole ?? item.key.split(":")[0] ?? null;
}

/** Which board card an in-plan item belongs to; null for off-story/outside items. */
export function cardKeyForItem(item: PlanItemView): string | null {
  const hole = itemHole(item);
  if (hole === "off_story" || item.segment === null) return null;
  if (item.key.startsWith("missing_page:segment:")) {
    return `segment:${item.key.slice("missing_page:segment:".length)}`;
  }
  if (item.key.includes(":segment:")) {
    const segment = item.key.slice(item.key.indexOf(":segment:") + ":segment:".length);
    if (segment) return `segment:${segment}`;
  }
  const pageJob = item.pages.find((page) => page.job)?.job ?? null;
  const jobSlug = item.jobSlug ?? pageJob;
  if (jobSlug) return `job:${jobSlug}`;
  if (item.targetUrl) return `page:${item.targetUrl}`;
  if (item.segment) return `segment:${item.segment}`;
  return `item:${item.key}`;
}

function cleanTitleFromSlug(slug: string): string {
  return slug.replace(/[-_]+/g, " ").trim() || slug;
}

function buildItemBoardEntry(item: PlanItemView): PlanBoardItem | null {
  const step = planStepForHole(itemHole(item), item.key);
  if (!step) return null;
  const def = PLAN_LADDER[step];
  return {
    item,
    step,
    actionType: def.actionType,
    ownerAction: def.ownerAction,
    ownerDoneWhen: ownerDoneWhen(item),
    ownerMeasureLabel: ownerMeasureLabel(item),
    doneCheckPlain: doneCheckPlain(item),
    doneCheck: planDoneCheck(item),
    open: isOpenStatus(item.status),
  };
}

function cardStatusOf(items: readonly PlanItemView[], open: boolean): PlanBoardCardStatus {
  if (open) return "open";
  const statuses = new Set(items.map((item) => item.status));
  if (statuses.has("done")) return statuses.size === 1 ? "done" : "mixed";
  if (statuses.has("closed")) return statuses.size === 1 ? "closed" : "mixed";
  if (statuses.has("dismissed")) return statuses.size === 1 ? "dismissed" : "mixed";
  return "mixed";
}

/**
 * Select the "This month" jobs.
 *
 * PHASE 3 PLUG-IN: the monthly review's 3–5 initiatives (MonthlyInitiative
 * names its planItemId) will replace this pick, in work order. Until phase 3
 * lands, this takes the first 3–5 cards in board order that have an open
 * step.
 */
export function selectThisMonthJobs(cards: readonly PlanBoardCard[]): PlanBoardCard[] {
  const eligible = cards.filter((card) => card.open);
  const count = Math.min(MONTHLY_FOCUS_MAX_JOBS, eligible.length);
  return eligible.slice(0, count);
}

function groupOpportunities(cards: readonly PlanCardView[]): Map<string, PlanBoardOpportunityGroup[]> {
  const byKey = new Map<string, PlanBoardOpportunityGroup[]>();
  const duplicatesByKeeper = new Map<string, PlanCardView[]>();
  for (const card of cards) {
    if (card.state === "duplicate" && card.duplicateOf) {
      const bucket = duplicatesByKeeper.get(card.duplicateOf) ?? [];
      bucket.push(card);
      duplicatesByKeeper.set(card.duplicateOf, bucket);
    }
  }
  const addTo = (scope: string, keeper: PlanCardView) => {
    const bucket = byKey.get(scope) ?? [];
    bucket.push({ keeper, duplicates: duplicatesByKeeper.get(keeper.id) ?? [] });
    byKey.set(scope, bucket);
  };
  for (const card of cards) {
    if (card.state === "duplicate" || card.state === "dropped") continue;
    if (card.placement === "job" && card.jobSlug) {
      addTo(`job:${card.jobSlug}`, card);
    } else if (card.placement === "outside") {
      addTo("outside", card);
    }
  }
  return byKey;
}

export function buildPlanBoard(plan: PlanReadResult): PlanBoard {
  const base = {
    reason: plan.reason,
    reasonCode: plan.reasonCode,
    thisMonth: [],
    rest: [],
    finished: [],
    outside: [...plan.outside],
    outsideCards: [],
    linkCoverage: plan.linkCoverage,
    meta: plan.meta,
    storySegments: plan.storySegments,
    jobs: plan.jobs ?? [],
    generatedAt: plan.generatedAt,
  };
  if (plan.reason) {
    return { ...base, cards: [] };
  }

  const jobBySlug = new Map((plan.jobs ?? []).map((job) => [job.slug, job]));
  const segmentNames = new Map(plan.storySegments.map((segment) => [segment.key, segment.name]));
  const opportunities = groupOpportunities(plan.cards);
  const cardsByKey = new Map<string, PlanBoardCard>();
  const cardOrder: string[] = [];

  const ensureCard = (cardKey: string, item: PlanItemView): PlanBoardCard => {
    const existing = cardsByKey.get(cardKey);
    if (existing) return existing;
    const jobSlug = cardKey.startsWith("job:") ? cardKey.slice("job:".length) : null;
    const job = jobSlug ? jobBySlug.get(jobSlug) : undefined;
    const segmentItem = cardKey.startsWith("segment:") ? item : null;
    const kind: PlanBoardCard["kind"] = jobSlug
      ? "job"
      : segmentItem
        ? "segment"
        : "page";
    const segment = item.segment;
    const title = jobSlug
      ? job?.name || cleanTitleFromSlug(jobSlug)
      : segmentItem
        ? segment ? `${segmentNames.get(segment) ?? segment} — a new page to offer this` : "A new page for this audience"
        : item.pages[0]?.path ?? item.targetUrl ?? item.key;
    const card: PlanBoardCard = {
      key: cardKey,
      kind,
      title,
      subtitle: job?.statement ?? null,
      jobSlug,
      jobStatement: job?.statement ?? null,
      segment,
      segmentName: segment ? segmentNames.get(segment) ?? segment : null,
      role: item.role,
      targetUrl: jobSlug ? job?.page ?? item.targetUrl ?? null : item.targetUrl ?? null,
      newPage: item.newPage,
      pagePaths: [],
      steps: [],
      activeStep: null,
      otherSteps: [],
      open: false,
      status: "mixed",
      items: [],
      opportunities: jobSlug ? opportunities.get(`job:${jobSlug}`) ?? [] : [],
      thisMonth: false,
      thisMonthWhy: null,
    };
    cardsByKey.set(cardKey, card);
    cardOrder.push(cardKey);
    return card;
  };

  // Build cards in the plan's own item order; never sort or re-rank here.
  for (const item of plan.plan) {
    const cardKey = cardKeyForItem(item);
    if (!cardKey) continue;
    const card = ensureCard(cardKey, item);
    card.items.push(item);
    if (item.jobSlug && !card.jobSlug) card.jobSlug = item.jobSlug;
    if (item.role) card.role = card.items[0]?.role ?? item.role;
    if (item.newPage) card.newPage = true;
    if (item.targetUrl && !card.targetUrl) card.targetUrl = item.targetUrl;
    for (const page of item.pages) {
      if (!card.pagePaths.includes(page.path)) card.pagePaths.push(page.path);
    }
  }

  // A job whose only open work is an attached Opportunity card still gets a
  // card so the card sits under the job it attaches to. It has no plan item and
  // therefore no plan-order position; keep the job map's segment order, then
  // its own map order, after the plan cards.
  for (const [jobSlug, groups] of opportunities) {
    if (!jobSlug.startsWith("job:")) continue;
    const slug = jobSlug.slice("job:".length);
    if (cardsByKey.has(jobSlug)) continue;
    if (groups.length === 0) continue;
    const job = jobBySlug.get(slug);
    if (!job || job.segments.length === 0) continue;
    const segment = job.segments[0] ?? null;
    if (!segment) continue;
    const card: PlanBoardCard = {
      key: jobSlug,
      kind: "job",
      title: job.name || cleanTitleFromSlug(slug),
      subtitle: job.statement ?? null,
      jobSlug: slug,
      jobStatement: job.statement ?? null,
      segment,
      segmentName: segmentNames.get(segment) ?? segment,
      role: null,
      targetUrl: job.page ?? null,
      newPage: false,
      pagePaths: job.page ? [job.page] : [],
      steps: [],
      activeStep: null,
      otherSteps: [],
      open: false,
      status: "mixed",
      items: [],
      opportunities: groups,
      thisMonth: false,
      thisMonthWhy: null,
    };
    cardsByKey.set(jobSlug, card);
    cardOrder.push(jobSlug);
  }

  const buildSteps = (card: PlanBoardCard): PlanBoardStep[] => {
    const entries = card.items
      .map(buildItemBoardEntry)
      .filter((entry): entry is PlanBoardItem => entry !== null);
    const steps: PlanBoardStep[] = [];
    for (const stepKey of PLAN_LADDER_ORDER) {
      const stepItems = entries.filter((entry) => entry.step === stepKey);
      if (stepItems.length === 0) continue;
      const def = PLAN_LADDER[stepKey];
      steps.push({
        key: stepKey,
        title: def.title,
        actionType: def.actionType,
        ownerAction: def.ownerAction,
        open: stepItems.some((entry) => entry.open),
        items: stepItems.sort((a, b) => stepRank(a.step) - stepRank(b.step)),
      });
    }
    return steps;
  };

  const cards = cardOrder.map((key) => {
    const card = cardsByKey.get(key)!;
    const steps = buildSteps(card);
    const activeStep = steps.find((step) => step.open) ?? null;
    const otherSteps = steps.filter((step) => step !== activeStep);
    const open = activeStep !== null;
    return {
      ...card,
      steps,
      activeStep,
      otherSteps,
      open,
      status: card.items.length === 0 ? "mixed" : cardStatusOf(card.items, open),
    } satisfies PlanBoardCard;
  });

  const thisMonth = selectThisMonthJobs(cards);
  const thisMonthKeys = new Set(thisMonth.map((card) => card.key));
  const selected = cards.map((card) => {
    const chosen = thisMonthKeys.has(card.key);
    const why = chosen
      ? `One of the first open jobs in plan order${card.segmentName ? ` for ${card.segmentName}` : ""}. The monthly review will pick this month's jobs later.`
      : null;
    return { ...card, thisMonth: chosen, thisMonthWhy: why };
  });
  const byKey = new Map(selected.map((card) => [card.key, card]));
  const chosen = thisMonth.map((card) => byKey.get(card.key)!).filter(Boolean);
  const rest = selected.filter((card) => card.open && !card.thisMonth);
  const finished = selected.filter((card) => !card.open);

  return {
    ...base,
    cards: selected,
    thisMonth: chosen,
    rest,
    finished,
    outsideCards: opportunities.get("outside") ?? [],
  };
}

export type AcceptedPlanQueueEntry = {
  order: number;
  cardKey: string;
  cardKind: PlanBoardCard["kind"];
  cardTitle: string;
  jobSlug: string | null;
  segment: string | null;
  segmentName: string | null;
  role: string | null;
  step: PlanLadderStepKey;
  stepTitle: string;
  actionType: string;
  action: string;
  target: {
    planItemKey: string;
    jobSlug: string | null;
    targetUrl: string | null;
    newPage: boolean;
    pagePaths: string[];
  };
  doneCheck: PlanDoneCheck & { plain: string };
  planItemId: string | null;
  status: "accepted";
  acceptedBy: string | null;
  acceptedAt: string | null;
};

export type AcceptedPlanQueue = {
  siteReason: string | null;
  reasonCode: PlanReasonCode | null;
  generatedAt: string;
  entries: AcceptedPlanQueueEntry[];
};

/**
 * The agent queue: accepted cards only, in board order. An agent acts only on
 * accepted cards; proposed cards stay on the board for a person to accept.
 */
export function buildAcceptedPlanQueue(board: PlanBoard): AcceptedPlanQueue {
  const entries: AcceptedPlanQueueEntry[] = [];
  for (const card of board.cards) {
    // A card only exposes its first unfinished step; an agent works the card
    // only when that step is accepted (never a collapsed later step).
    const step = card.activeStep;
    if (!step) continue;
    for (const entry of step.items) {
      if (entry.item.status !== "accepted") continue;
      entries.push({
        order: entries.length,
        cardKey: card.key,
        cardKind: card.kind,
        cardTitle: card.title,
        jobSlug: card.jobSlug ?? entry.item.jobSlug ?? null,
        segment: entry.item.segment ?? card.segment,
        segmentName: entry.item.segmentName ?? card.segmentName,
        role: entry.item.role ?? card.role,
        step: step.key,
        stepTitle: step.title,
        actionType: entry.actionType,
        action: entry.ownerAction,
        target: {
          planItemKey: entry.item.key,
          jobSlug: entry.item.jobSlug ?? card.jobSlug ?? null,
          targetUrl: entry.item.targetUrl,
          newPage: entry.item.newPage,
          pagePaths: entry.item.pages.map((page) => page.path),
        },
        doneCheck: {
          ...entry.doneCheck,
          plain: entry.doneCheckPlain,
        },
        planItemId: entry.item.id,
        status: "accepted",
        acceptedBy: entry.item.decidedBy,
        acceptedAt: entry.item.decidedAt,
      });
    }
  }
  return {
    siteReason: board.reason,
    reasonCode: board.reasonCode,
    generatedAt: board.generatedAt,
    entries,
  };
}
