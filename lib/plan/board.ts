import type {
  PlanBaseline,
  PlanCardView,
  PlanItemView,
  PlanJobSummary,
  PlanLinkCoverage,
  PlanReadMeta,
  PlanReadResult,
  PlanReasonCode,
  PlanWorkLane,
  PlanWorkView,
  PlanReviewPick,
} from "@/lib/plan/types";

/**
 * The board (SPEC §5): one list of tasks, grouped by segment in CrawlSEO's
 * plan order. Every card is a job (or a segment-level item / a page with no
 * job). A job exposes only its next task: the first unfinished ladder step.
 * The other steps are a five-mark progress line, not more proposals.
 *
 * One owner verb: Approve. Approving a task dispatches its work through the
 * existing task gates (site agent, editorial brief, or an owner question), and
 * accepts the opportunities folded onto that step as evidence. Nothing
 * publishes before the owner confirms the prepared change.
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
  /** Who prepares the work (fixed by action type, same for every tenant). */
  lane: PlanWorkLane;
  /** Plain words for the owner: who does it and when they check it. */
  who: string;
};

export const PLAN_LADDER: Record<PlanLadderStepKey, PlanLadderStepDef> = {
  findable: {
    key: "findable",
    title: "Can be found",
    actionType: "make_findable",
    ownerAction: "Link the job's pages from its main page and make sure search engines can index them.",
    lane: "site_agent",
    who: "the site agent makes the change; you check it before it goes live.",
  },
  exists: {
    key: "exists",
    title: "Has a page",
    actionType: "create_page",
    ownerAction: "Create a page that answers this job.",
    lane: "editorial",
    who: "an editorial brief drafts the page; you confirm it before it goes live.",
  },
  right_audience: {
    key: "right_audience",
    title: "Right audience",
    actionType: "fix_audience",
    ownerAction: "Rewrite the page for the people this job is about.",
    lane: "editorial",
    who: "an editorial brief drafts the rewrite; you confirm it before it goes live.",
  },
  leads_to_offer: {
    key: "leads_to_offer",
    title: "Leads to contact",
    actionType: "add_next_step",
    ownerAction: "Add a link from this page to the next step toward the offer or contact.",
    lane: "site_agent",
    who: "the site agent adds the link; you check it before it goes live.",
  },
  ranks: {
    key: "ranks",
    title: "Ranks",
    actionType: "improve_ranking",
    ownerAction: "Improve the page so it ranks for the searches this job is about.",
    lane: "editorial",
    who: "an editorial brief updates the page; you confirm it before it goes live.",
  },
};

export const WORK_LANE_BY_ACTION: Record<string, PlanWorkLane> = {
  make_findable: "site_agent",
  add_next_step: "site_agent",
  create_page: "editorial",
  fix_audience: "editorial",
  improve_ranking: "editorial",
};

export function workLaneForActionType(actionType: string): PlanWorkLane {
  return WORK_LANE_BY_ACTION[actionType] ?? "editorial";
}

/** Plain owner-facing words for plan item states. */
export const OWNER_PLAN_STATUS: Record<string, string> = {
  proposed: "Proposed",
  accepted: "Approved",
  dismissed: "Dismissed",
  done: "Done",
  closed: "No longer seen",
};

export function ownerPlanStatus(status: string): string {
  return OWNER_PLAN_STATUS[status] ?? status;
}

export type PlanBoardTaskState = "proposed" | "approved" | "in_progress" | "waiting_for_owner" | "done";

export const OWNER_TASK_STATE: Record<PlanBoardTaskState, string> = {
  proposed: "Proposed",
  approved: "Approved",
  in_progress: "In progress",
  waiting_for_owner: "Waiting for you",
  done: "Done",
};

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
  unlinked_product_pages: "Pages not reachable from the job's main page",
  wrong_audience_share: "Share of searches that match the page's audience",
  off_story_clicks_28d: "Clicks on pages outside the plan",
  demand_query_impressions_28d: "Searches for this job (impressions)",
  segment_offer_pages: "Pages offering this to this audience",
  no_next_step_pages: "Pages with no next step",
};

export function ownerMeasureLabel(item: Pick<PlanItemView, "measure" | "measureLabel">): string {
  return OWNER_MEASURE_LABELS[item.measure] ?? item.measureLabel;
}

export function ownerDoneWhen(item: Pick<PlanItemView, "hole" | "key" | "measure" | "doneWhen" | "pages">): string {
  const hole = item.hole ?? item.key.split(":")[0] ?? "";
  if (hole === "missing_page" && item.key.startsWith("missing_page:segment:")) {
    return "At least one page offers this to this audience";
  }
  switch (hole) {
    case "unlinked_product": {
      const listings = item.pages.length > 0 && item.pages.every((page) => page.pageType === "product");
      return `Every ${listings ? "listing" : "page"} can be found and is linked from the job's main page`;
    }
    case "missing_page":
      return "A page on your site answers this job";
    case "wrong_audience":
      return "The searches reaching the page match the audience it is written for";
    case "no_next_step":
      return "Every page links to the next step";
    case "not_ranking":
      return "The pages rank for the searches this job is about";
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

function ownerCountLine(item: PlanItemView): string {
  const measure = item.measure;
  if (item.currentValue === null) return "not measured yet";
  if (measure === "wrong_audience_share") {
    return `${(item.currentValue * 100).toFixed(0)}% of searches match`;
  }
  if (measure === "segment_offer_pages") {
    return `${item.currentValue} offer ${item.currentValue === 1 ? "page" : "pages"}, goal 1`;
  }
  return `${item.currentValue} left`;
}

export function ownerDoneCheckPlain(item: PlanItemView): string {
  const rule = ownerDoneWhen(item);
  if (item.status === "proposed") {
    return `Done when ${rule.charAt(0).toLowerCase()}${rule.slice(1)}. ${ownerCountLine(item)}.`;
  }
  const before = item.baseline.value === null ? null : ownerMeasureValue(item.measure, item.baseline.value);
  const now = ownerMeasureValue(item.measure, item.currentValue);
  const compare = before !== null ? ` Was ${before} when added, now ${now}.` : ` Now ${now}.`;
  return `Done when ${rule.charAt(0).toLowerCase()}${rule.slice(1)}.${compare}`;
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
  if (PLAN_HOLE_STEP[resolved]) return PLAN_HOLE_STEP[resolved]!;
  const opportunity = /^opportunity:(findable|exists|right_audience|leads_to_offer|ranks):/.exec(key);
  if (opportunity) return opportunity[1] as PlanLadderStepKey;
  return null;
}

/** The action type for a plan item row (hole first, then review measure). */
export function actionTypeForItem(item: {
  key: string;
  hole: string | null;
  measure?: string;
}): string {
  const step = planStepForHole(item.hole, item.key);
  if (step) return PLAN_LADDER[step].actionType;
  switch (item.measure) {
    case "unlinked_product_pages":
      return "make_findable";
    case "segment_offer_pages":
    case "demand_query_impressions_28d":
      return "create_page";
    case "wrong_audience_share":
      return "fix_audience";
    case "no_next_step_pages":
      return "add_next_step";
    default:
      return "improve_ranking";
  }
}

function stepRank(step: PlanLadderStepKey): number {
  return PLAN_LADDER_ORDER.indexOf(step);
}

function isLadderStep(value: unknown): value is PlanLadderStepKey {
  return typeof value === "string" && (PLAN_LADDER_ORDER as readonly string[]).includes(value);
}

export type PlanDoneCheck = {
  measure: string;
  measureLabel: string;
  doneWhen: string;
  currentValue: number | null;
  baseline: PlanBaseline;
  passes: boolean;
};

export type PlanBoardItem = {
  item: PlanItemView;
  step: PlanLadderStepKey;
  actionType: string;
  ownerAction: string;
  ownerDoneWhen: string;
  ownerMeasureLabel: string;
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

export type PlanBoardProgressState = "done" | "current" | "open";

export type PlanBoardProgressEntry = {
  key: PlanLadderStepKey;
  title: string;
  state: PlanBoardProgressState;
};

export type PlanBoardTask = {
  key: string;
  cardKey: string;
  planItemId: string | null;
  item: PlanItemView | null;
  jobSlug: string | null;
  segment: string | null;
  step: PlanLadderStepKey;
  stepTitle: string;
  actionType: string;
  lane: PlanWorkLane;
  state: PlanBoardTaskState;
  stateLabel: string;
  /** One owner sentence naming the pages and the hub. */
  title: string;
  /** What is true and why it matters, from the crawl's own facts. */
  action: string;
  /** Who prepares it and what the owner does before publish. */
  who: string;
  /** One line with the check and what is left. */
  doneWhen: string;
  /** Before/after only once approved; null on a proposal. */
  progress: string | null;
  question: string | null;
  /** Opportunities folded onto this step as evidence (duplicates under keeper). */
  evidence: PlanBoardOpportunityGroup[];
  pages: PlanItemView["pages"];
  /** Structured fields for the API, agent queue and review. */
  ownerAction: string;
  ownerDoneWhen: string;
  ownerMeasureLabel: string;
  doneCheckPlain: string;
  doneCheck: PlanDoneCheck | null;
  open: boolean;
  opportunityOnly: boolean;
  /** Open opportunity ids folded as this task's evidence (all duplicates included). */
  opportunityIds: string[];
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
  hubTitle: string | null;
  hubPath: string | null;
  newPage: boolean;
  pagePaths: string[];
  steps: PlanBoardStep[];
  /** The first unfinished step; null when nothing is open. */
  activeStep: PlanBoardStep | null;
  /** The one task this card exposes: its next open step. */
  task: PlanBoardTask | null;
  /** The five-mark progress line: done, current, open. */
  progress: PlanBoardProgressEntry[];
  open: boolean;
  status: PlanBoardCardStatus;
  items: PlanItemView[];
  thisMonth: boolean;
  thisMonthWhy: string | null;
};

export type PlanBoardSection = {
  segment: string | null;
  segmentName: string | null;
  cards: PlanBoardCard[];
};

export type PlanBoard = {
  reason: string | null;
  reasonCode: PlanReasonCode | null;
  cards: PlanBoardCard[];
  /** Open cards grouped by story segment in plan order. */
  sections: PlanBoardSection[];
  /** The 3–5 tasks marked This month, in board order. */
  thisMonth: PlanBoardCard[];
  /** Open cards not in This month, in board order. */
  rest: PlanBoardCard[];
  /** Cards whose every step is done or dismissed (closed-only cards drop off). */
  finished: PlanBoardCard[];
  /** Off-story items, shown as information only, in plan order. */
  outside: PlanItemView[];
  /** Outside-placement cards with their duplicates folded under keeper. */
  outsideCards: PlanBoardOpportunityGroup[];
  linkCoverage: PlanLinkCoverage;
  meta: PlanReadMeta;
  storySegments: Array<{ key: string; name: string }>;
  jobs: PlanJobSummary[];
  generatedAt: string;
};

/** The monthly focus is 3–5 jobs; until the review names plan items we take up to 5 in board order. */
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
    doneCheckPlain: ownerDoneCheckPlain(item),
    doneCheck: planDoneCheck(item),
    open: isOpenStatus(item.status),
  };
}

function cardStatusOf(items: readonly PlanItemView[], open: boolean): PlanBoardCardStatus {
  if (open) return "open";
  const statuses = new Set(items.map((item) => item.status).filter((status) => status !== "closed"));
  if (statuses.size === 0) return "mixed";
  if (statuses.has("done")) return statuses.size === 1 ? "done" : "mixed";
  if (statuses.has("dismissed")) return statuses.size === 1 ? "dismissed" : "mixed";
  return "mixed";
}

/**
 * Select the "This month" tasks.
 *
 * When the latest valid review names plan items (planItemId / planItemKey),
 * that pick is the only source and produces their one-line why. An initiative
 * naming outside_plan or no item never appears. Until the review names plan
 * items, This month is the first 3–5 open tasks in board order.
 */
export function selectThisMonthJobs(
  cards: readonly PlanBoardCard[],
  picks: readonly PlanReviewPick[] = []
): PlanBoardCard[] {
  if (picks.length > 0) {
    const ids = new Set(picks.map((pick) => pick.planItemId).filter((value): value is string => Boolean(value)));
    const keys = new Set(picks.map((pick) => pick.planItemKey).filter((value): value is string => Boolean(value)));
    if (ids.size > 0 || keys.size > 0) {
      return cards.filter((card) => {
        const item = card.task?.item ?? card.items.find((entry) => isOpenStatus(entry.status)) ?? null;
        if (!item) return false;
        return (item.id !== null && ids.has(item.id)) || keys.has(item.key);
      });
    }
  }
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

function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

function smallWord(value: number): string {
  const words = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
  return words[value] ?? String(value);
}

function joinNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function pageName(ref: Pick<PlanItemView["pages"][number], "title" | "path" | "url">): string {
  const raw = ref.title || ref.path || ref.url;
  return raw.replace(/\s+([,.;:])/g, "$1").replace(/\s+/g, " ").trim();
}

function countPhrase(count: number, kind: { one: string; many: string }): string {
  return count === 1 ? `one ${kind.one}` : `${smallWord(count)} ${kind.many}`;
}

function pageKind(refs: PlanItemView["pages"]): { one: string; many: string; pronoun: string } {
  if (refs.length > 0 && refs.every((ref) => ref.pageType === "product")) {
    return { one: "listing", many: "listings", pronoun: "them" };
  }
  return { one: "page", many: "pages", pronoun: "them" };
}

function progressBeforeAfter(item: PlanItemView | null): string | null {
  if (!item) return null;
  if (item.status !== "accepted" && item.status !== "done") return null;
  if (item.baseline.value === null || item.currentValue === null) return null;
  if (item.measure === "wrong_audience_share") {
    return `Was ${(item.baseline.value * 100).toFixed(0)}% when added · now ${(item.currentValue * 100).toFixed(0)}%`;
  }
  return `Was ${ownerMeasureValue(item.measure, item.baseline.value)} when added · now ${ownerMeasureValue(item.measure, item.currentValue)}`;
}

function taskStateFor(item: PlanItemView, work: PlanWorkView | null): PlanBoardTaskState {
  if (item.status === "done") return "done";
  if (item.status !== "accepted") return "proposed";
  if (work?.lane === "owner_question" || work?.status === "waiting_for_owner") return "waiting_for_owner";
  if (work?.taskStatus && ["AWAITING_REVIEW", "AWAITING_TARGET"].includes(work.taskStatus)) return "waiting_for_owner";
  if (work?.status === "waiting_for_owner") return "waiting_for_owner";
  if (work?.taskStatus && ["RUNNING", "PREPARING", "READY", "QUEUED"].includes(work.taskStatus)) return "in_progress";
  if (work?.status && ["queued", "preparing", "in_progress", "running"].includes(work.status)) return "in_progress";
  return "approved";
}

function evidenceQuestion(evidence: readonly PlanBoardOpportunityGroup[]): string | null {
  for (const group of evidence) {
    const keeper = group.keeper;
    if (keeper.question) return keeper.question;
  }
  return null;
}

type TaskCopyInput = {
  item: PlanItemView | null;
  card: PlanBoardCard;
  stepKey: PlanLadderStepKey;
  actionType: string;
  lane: PlanWorkLane;
  evidence: PlanBoardOpportunityGroup[];
  question: string | null;
  state: PlanBoardTaskState;
};

function buildTaskCopy(input: TaskCopyInput): { title: string; action: string; who: string; doneWhen: string } {
  const { item, card, stepKey, lane, evidence, question, state } = input;
  const segment = card.segmentName ?? "this audience";
  const refs = item?.pages ?? [];
  const labels = refs.map(pageName);
  const kind = pageKind(refs);
  const rawHub = card.hubTitle ?? card.hubPath ?? "main";
  const hubLabel = rawHub.replace(/\s+page$/i, "").trim() || rawHub;
  const count = refs.length || Math.max(1, item?.currentValue ?? 1);
  const left = state === "proposed" && item ? ownerCountLine(item) : item ? ownerCountLine(item) : "";
  const who = PLAN_LADDER[stepKey].who;

  if (lane === "owner_question") {
    const subject = labels[0] ?? card.title;
    return {
      title: `Answer a question about ${subject}`,
      action: question ?? "One fact only you can confirm is needed before this change can be made.",
      who: "Only you can answer this; the task waits for your answer.",
      doneWhen: "Your answer is recorded and the page is updated.",
    };
  }

  if (stepKey === "findable") {
    const notIndexable = refs.filter((ref) => ref.reason === "not indexable");
    const notLinked = refs.filter((ref) => ref.reason !== "not indexable");
    if (notIndexable.length > 0 && notLinked.length === 0) {
      const verb = count === 1 ? "is" : "are";
      return {
        title: `Make ${countPhrase(count, kind)} indexable`,
        action: `${joinNames(labels)} ${verb} on your site but search engines can't index ${kind.pronoun}.`,
        who: "the site agent fixes the indexing; you check it before it goes live.",
        doneWhen: `${count === 2 ? "Both" : "All"} ${kind.many} are indexable (checked by the next crawl). ${left}.`,
      };
    }
    if (notIndexable.length > 0) {
      return {
        title: `Make ${countPhrase(count, kind)} reachable from your ${hubLabel} page`,
        action: `${joinNames(notLinked.map(pageName))} ${notLinked.length === 1 ? "is" : "are"} not linked from your ${hubLabel} page, and ${joinNames(notIndexable.map(pageName))} ${notIndexable.length === 1 ? "is" : "are"} not indexable.`,
        who: "the site agent fixes the links and indexing; you check them before they go live.",
        doneWhen: `Every ${kind.one} is linked and indexable (checked by the next crawl). ${left}.`,
      };
    }
    const verb = count === 1 ? "is" : "are";
    const subject = count === 2 ? "Both" : count === 1 ? "The" : "All";
    return {
      title: `Link ${countPhrase(count, kind)} from your ${hubLabel} page`,
      action: `${joinNames(labels)} ${verb} live, but your ${hubLabel} page doesn't link to ${kind.pronoun}, so visitors and Google can't reach ${kind.pronoun} from it.`,
      who: "the site agent adds the links; you check them before they go live.",
      doneWhen: `${subject} ${kind.many} ${count === 1 ? "is" : "are"} linked (checked by the next crawl). ${left}.`,
    };
  }

  if (stepKey === "exists") {
    if (item?.key.startsWith("missing_page:segment:")) {
      return {
        title: `Create a page offering this to ${segment}`,
        action: `${segment} has no page on your site that offers this.`,
        who: "an editorial brief drafts the page; you confirm it before it goes live.",
        doneWhen: `At least one page offers this to ${segment} (checked by the next crawl). 0 offer pages, goal 1.`,
      };
    }
    return {
      title: `Create a page for ${card.title}`,
      action: `Your site has no page answering "${card.subtitle ?? card.title}".`,
      who: "an editorial brief drafts the page; you confirm it before it goes live.",
      doneWhen: `A page on your site answers this job (checked by the next crawl). 0 pages, goal 1.`,
    };
  }

  if (stepKey === "right_audience") {
    const page = labels[0] ?? card.title;
    const share = item?.currentValue !== null && item?.currentValue !== undefined
      ? `${Math.round(item.currentValue * 100)}%`
      : null;
    return {
      title: `Rewrite ${page} for ${segment}`,
      action: share
        ? `Only ${share} of the searches reaching this page are from ${segment}; the rest are looking for something else. Rewrite it for the people you want.`
        : `The page does not speak to ${segment} yet. Rewrite it for the people you want.`,
      who: "an editorial brief drafts the rewrite; you confirm it before it goes live.",
      doneWhen: `The searches reaching ${page} match ${segment} (at least 25%; checked in Search Console).`,
    };
  }

  if (stepKey === "leads_to_offer") {
    const verb = count === 1 ? "doesn't link" : "don't link";
    return {
      title: `Add a next step to ${labels.length > 0 ? joinNames(labels) : card.title}`,
      action: `${labels.length > 0 ? joinNames(labels) : card.title} ${verb} visitors to the offer or contact.`,
      who: "the site agent adds the link; you check it before it goes live.",
      doneWhen: `Every ${kind.one} leads to the next step (checked by the next crawl). ${left}.`,
    };
  }

  // ranks
  const page = labels.length === 1 ? labels[0] : labels.length > 1 ? countPhrase(count, kind) : card.title;
  const subject = card.kind === "job" ? card.title : page;
  const evidenceTitle = evidence[0]?.keeper.title ?? null;
  return {
    title: `Improve ${subject} so it ranks for ${card.kind === "job" ? "the searches this job is about" : segment}`,
    action: evidenceTitle
      ? `${evidenceTitle}.${card.subtitle ? ` This job is: "${card.subtitle}"` : ""}`
      : item?.targetUrl
        ? `${pageName(refs.find((ref) => ref.url === item.targetUrl) ?? refs[0] ?? { url: item.targetUrl, path: item.targetUrl })} is not ranking for the searches this job is about yet.`
        : `${subject} is not ranking for the searches this job is about yet.`,
    who: "an editorial brief updates the page; you confirm it before it goes live.",
    doneWhen: `The ${kind.many} rank for the searches this job is about (checked in Search Console). ${left}.`,
  };
}

function demandWhy(
  card: PlanBoardCard,
  item: PlanItemView | null,
  storySegments: ReadonlyArray<{ key: string; name: string }>
): string {
  const segmentName = card.segmentName ?? "this customer group";
  const rank = card.segment ? storySegments.findIndex((segment) => segment.key === card.segment) : -1;
  if (item?.demand.value !== null && item?.demand.value !== undefined && item.demand.value > 0) {
    const suffix = rank === 0 ? ", the most for your top customer group" : ` for ${segmentName}`;
    const estimate = item.demand.label === "estimate" ? " (estimate)" : "";
    return `${formatCount(item.demand.value)} searches in the last 28 days${suffix}${estimate}.`;
  }
  return `One of the first open tasks in plan order for ${segmentName}.`;
}

function buildProgress(
  steps: readonly PlanBoardStep[],
  activeStep: PlanBoardStep | null,
  card: { targetUrl: string | null; pagePaths: string[] }
): PlanBoardProgressEntry[] {
  return PLAN_LADDER_ORDER.map((key) => {
    const step = steps.find((entry) => entry.key === key);
    if (step && step.items.length > 0) {
      if (activeStep?.key === key) return { key, title: PLAN_LADDER[key].title, state: "current" as const };
      const allDone = step.items.every((entry) =>
        entry.item.status === "done" || entry.item.status === "dismissed" || entry.item.status === "closed"
      );
      if (allDone) return { key, title: PLAN_LADDER[key].title, state: "done" as const };
      return { key, title: PLAN_LADDER[key].title, state: "open" as const };
    }
    if (key === "exists") {
      const hasHub = Boolean(card.targetUrl) || card.pagePaths.length > 0;
      return { key, title: PLAN_LADDER[key].title, state: hasHub ? "done" as const : "open" as const };
    }
    return { key, title: PLAN_LADDER[key].title, state: "done" as const };
  });
}

function progressForSynthetic(
  stepKey: PlanLadderStepKey,
  card: { targetUrl: string | null; pagePaths: string[] }
): PlanBoardProgressEntry[] {
  return PLAN_LADDER_ORDER.map((key) => {
    if (key === stepKey) return { key, title: PLAN_LADDER[key].title, state: "current" as const };
    if (key === "exists") {
      const hasHub = Boolean(card.targetUrl) || card.pagePaths.length > 0;
      return { key, title: PLAN_LADDER[key].title, state: hasHub ? "done" as const : "open" as const };
    }
    return { key, title: PLAN_LADDER[key].title, state: "open" as const };
  });
}

function workForItem(plan: PlanReadResult, item: PlanItemView | null): PlanWorkView | null {
  if (!item) return null;
  const work = plan.work;
  if (!work) return null;
  if (item.id && work[item.id]) return work[item.id]!;
  return work[item.key] ?? null;
}

function hubForCard(card: PlanBoardCard, jobs: ReadonlyMap<string, PlanJobSummary>): { hubTitle: string | null; hubPath: string | null } {
  const job = card.jobSlug ? jobs.get(card.jobSlug) : undefined;
  const hubPath = card.targetUrl ?? job?.page ?? null;
  if (!hubPath) return { hubTitle: null, hubPath: null };
  const ref = card.pagePaths.includes(hubPath)
    ? null
    : card.items.flatMap((item) => item.pages).find((page) => page.path === hubPath || page.url === hubPath);
  const hubTitle =
    ref?.title ??
    job?.pageTitle ??
    card.items.flatMap((item) => item.pages).find((page) => page.path === hubPath || page.url === hubPath)?.title ??
    null;
  return { hubTitle: hubTitle ?? null, hubPath };
}

export function buildPlanBoard(plan: PlanReadResult): PlanBoard {
  const base = {
    reason: plan.reason,
    reasonCode: plan.reasonCode,
    cards: [],
    sections: [],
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
    return base;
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
      hubTitle: null,
      hubPath: null,
      newPage: item.newPage,
      pagePaths: [],
      steps: [],
      activeStep: null,
      task: null,
      progress: [],
      open: false,
      status: "mixed",
      items: [],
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
  // card so the card becomes a task on its mapped ladder step. It has no plan
  // item and therefore no plan-order position; keep the job map's order after
  // the plan cards.
  const opportunityJobs = new Map<string, PlanBoardOpportunityGroup[]>();
  for (const [scope, groups] of opportunities) {
    if (!scope.startsWith("job:")) continue;
    const slug = scope.slice("job:".length);
    if (cardsByKey.has(scope)) continue;
    const job = jobBySlug.get(slug);
    if (!job || job.segments.length === 0) continue;
    const withStep = groups.filter((group) => isLadderStep(group.keeper.step));
    if (withStep.length === 0) continue;
    opportunityJobs.set(scope, withStep);
    const segment = job.segments[0] ?? null;
    if (!segment) continue;
    const firstStep = [...withStep]
      .map((group) => group.keeper.step!)
      .sort((left, right) => stepRank(left) - stepRank(right))[0]!;
    const card: PlanBoardCard = {
      key: scope,
      kind: "job",
      title: job.name || cleanTitleFromSlug(slug),
      subtitle: job.statement ?? null,
      jobSlug: slug,
      jobStatement: job.statement ?? null,
      segment,
      segmentName: segmentNames.get(segment) ?? segment,
      role: null,
      targetUrl: job.page ?? null,
      hubTitle: job.pageTitle ?? null,
      hubPath: job.page ?? null,
      newPage: false,
      pagePaths: job.page ? [job.page] : [],
      steps: [],
      activeStep: null,
      task: null,
      progress: [],
      open: false,
      status: "mixed",
      items: [],
      thisMonth: false,
      thisMonthWhy: null,
      // Stash the earliest mapped step key in role-free way via a temporary
      // field is avoided: the task builder reads opportunityJobs and picks it.
    };
    card.status = "open";
    (card as PlanBoardCard & { opportunityStep?: PlanLadderStepKey }).opportunityStep = firstStep;
    cardsByKey.set(scope, card);
    cardOrder.push(scope);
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

  const cardByKey = new Map<string, PlanBoardCard>();
  let cards: PlanBoardCard[] = cardOrder.map((key) => {
    const card = cardsByKey.get(key)!;
    const steps = buildSteps(card);
    const activeStep = steps.find((step) => step.open) ?? null;
    cardByKey.set(key, card);
    return card;
  });

  // Compute the one task each card exposes and its progress line.
  cards = cards.map((card) => {
    const steps = buildSteps(card);
    const activeStep = steps.find((step) => step.open) ?? null;
    const hub = hubForCard(card, jobBySlug);
    const jobGroups = opportunities.get(card.key) ?? [];
    let task: PlanBoardTask | null = null;
    let progress: PlanBoardProgressEntry[] = [];

    if (activeStep) {
      const primary =
        activeStep.items.find((entry) => entry.item.status === "accepted") ??
        activeStep.items.find((entry) => entry.open) ??
        activeStep.items[0]!;
      const item = primary.item;
      const work = workForItem(plan, item);
      const evidence = jobGroups.filter((group) => isLadderStep(group.keeper.step) && group.keeper.step === activeStep.key);
      const question = work?.question ?? evidenceQuestion(evidence);
      const lane: PlanWorkLane = question ? "owner_question" : work?.lane ?? workLaneForActionType(primary.actionType);
      const state = taskStateFor(item, work);
      const copy = buildTaskCopy({
        item,
        card: { ...card, hubTitle: hub.hubTitle, hubPath: hub.hubPath },
        stepKey: activeStep.key,
        actionType: primary.actionType,
        lane,
        evidence,
        question,
        state,
      });
      task = {
        key: item.key,
        cardKey: card.key,
        planItemId: item.id,
        item,
        jobSlug: card.jobSlug,
        segment: item.segment ?? card.segment,
        step: activeStep.key,
        stepTitle: activeStep.title,
        actionType: primary.actionType,
        lane,
        state,
        stateLabel: OWNER_TASK_STATE[state],
        title: copy.title,
        action: copy.action,
        who: copy.who,
        doneWhen: copy.doneWhen,
        progress: progressBeforeAfter(item),
        question: lane === "owner_question" ? question : null,
        evidence,
        pages: item.pages,
        ownerAction: primary.ownerAction,
        ownerDoneWhen: primary.ownerDoneWhen,
        ownerMeasureLabel: primary.ownerMeasureLabel,
        doneCheckPlain: primary.doneCheckPlain,
        doneCheck: primary.doneCheck,
        open: primary.open,
        opportunityOnly: false,
        opportunityIds: evidence.flatMap((group) => [group.keeper.id, ...group.duplicates.map((dup) => dup.id)]),
      };
      progress = buildProgress(steps, activeStep, card);
    } else if (jobGroups.length > 0) {
      const withStep = jobGroups.filter((group) => isLadderStep(group.keeper.step));
      if (withStep.length > 0) {
        const stepKey = [...withStep]
          .map((group) => group.keeper.step!)
          .sort((left, right) => stepRank(left) - stepRank(right))[0]!;
        const evidence = withStep.filter((group) => group.keeper.step === stepKey);
        const question = evidenceQuestion(evidence);
        const lane: PlanWorkLane = question ? "owner_question" : PLAN_LADDER[stepKey].lane;
        const actionType = PLAN_LADDER[stepKey].actionType;
        const copy = buildTaskCopy({
          item: null,
          card: { ...card, hubTitle: hub.hubTitle, hubPath: hub.hubPath },
          stepKey,
          actionType,
          lane,
          evidence,
          question,
          state: "proposed",
        });
        task = {
          key: `opportunity:${stepKey}:${card.key}`,
          cardKey: card.key,
          planItemId: null,
          item: null,
          jobSlug: card.jobSlug,
          segment: card.segment,
          step: stepKey,
          stepTitle: PLAN_LADDER[stepKey].title,
          actionType,
          lane,
          state: "proposed",
          stateLabel: OWNER_TASK_STATE.proposed,
          title: copy.title,
          action: copy.action,
          who: copy.who,
          doneWhen: copy.doneWhen,
          progress: null,
          question: lane === "owner_question" ? question : null,
          evidence,
          pages: [],
          ownerAction: PLAN_LADDER[stepKey].ownerAction,
          ownerDoneWhen: PLAN_LADDER[stepKey].ownerAction,
          ownerMeasureLabel: "",
          doneCheckPlain: copy.doneWhen,
          doneCheck: null,
          open: true,
          opportunityOnly: true,
          opportunityIds: evidence.flatMap((group) => [group.keeper.id, ...group.duplicates.map((dup) => dup.id)]),
        };
        progress = progressForSynthetic(stepKey, card);
      }
    }

    const open = task !== null && task.open;
    const nonClosed = card.items.some((item) => item.status !== "closed");
    const statusOpen = open || (card.items.length === 0 && task !== null);
    return {
      ...card,
      steps,
      activeStep,
      task,
      progress,
      hubTitle: hub.hubTitle,
      hubPath: hub.hubPath,
      open: statusOpen,
      status: card.items.length === 0 ? (statusOpen ? "open" : "mixed") : cardStatusOf(card.items, statusOpen),
    } satisfies PlanBoardCard;
  });

  // Auto-closed-only cards leave the owner board; they stay in the data and
  // the refresh is unchanged.
  cards = cards.filter((card) => {
    if (card.task?.opportunityOnly) return true;
    if (card.items.length === 0) return false;
    return card.items.some((item) => item.status !== "closed");
  });

  const picks = plan.thisMonthPicks ?? [];
  const chosen = selectThisMonthJobs(cards, picks);
  const thisMonthKeys = new Set(chosen.map((card) => card.key));
  const selected = cards.map((card) => {
    const isChosen = thisMonthKeys.has(card.key);
    if (!isChosen) return card;
    const pick = picks.find((entry) => {
      const item = card.task?.item ?? null;
      if (!item) return false;
      return (entry.planItemId !== null && entry.planItemId === item.id) || (entry.planItemKey !== null && entry.planItemKey === item.key);
    });
    const why = pick?.why ?? demandWhy(card, card.task?.item ?? null, plan.storySegments);
    return { ...card, thisMonth: true, thisMonthWhy: why };
  });

  const byKey = new Map(selected.map((card) => [card.key, card]));
  const orderedThisMonth = chosen.map((card) => byKey.get(card.key)!).filter(Boolean);
  const rest = selected.filter((card) => card.open && !card.thisMonth);
  const finished = selected.filter((card) => !card.open && card.items.some((item) => item.status === "done" || item.status === "dismissed"));

  const segmentOrder = plan.storySegments.map((segment) => segment.key);
  const sectionMap = new Map<string, PlanBoardSection>();
  for (const segment of plan.storySegments) {
    sectionMap.set(segment.key, { segment: segment.key, segmentName: segment.name, cards: [] });
  }
  const other: PlanBoardSection = { segment: null, segmentName: null, cards: [] };
  for (const card of selected) {
    if (!card.open) continue;
    const section = card.segment && sectionMap.has(card.segment) ? sectionMap.get(card.segment)! : other;
    section.cards.push(card);
  }
  const sections = [...segmentOrder.map((key) => sectionMap.get(key)!).filter((section) => section.cards.length > 0)];
  if (other.cards.length > 0) sections.push(other);

  const outside = plan.outside.filter((item) => item.status !== "closed");

  return {
    ...base,
    cards: selected,
    sections,
    thisMonth: orderedThisMonth,
    rest,
    finished,
    outside,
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
