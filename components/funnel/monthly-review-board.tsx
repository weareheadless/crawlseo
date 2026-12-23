import type { OpportunityRow } from "@/lib/funnel/views";
import type {
  BoardInitiative,
  BoardIntervention,
  BoardSupportingSignal,
  MonthlyReviewBoard,
} from "@/lib/reports/monthly-review-board";
import type { ReviewClaim } from "@/lib/reports/monthly-review-analyst";
import { OpportunityCard } from "@/components/funnel/opportunity-card";
import { MonthlyInitiativeDecisionBar } from "@/components/funnel/monthly-initiative-decision-bar";
import { WorkAdvicePanel } from "@/components/funnel/work-advice-panel";
import { sb7ElementLabel, SB7_ELEMENTS } from "@/lib/brandscript/story";
import { cn } from "@/lib/utils";

/**
 * The monthly review as a board (§3 of docs/opportunities-improvement-plan.md).
 *
 * The review is read top to bottom the way a person reads it: what happened and
 * why, then the initiatives as work with attached cards beneath each, then the
 * ideas and cards it deliberately set aside. The lane is a label on the cards,
 * never a column: the initiative is the unit of work here, and one initiative
 * can touch pages that belong to different lanes.
 *
 * Validated page-level interventions split the initiative clearly in two:
 * - implementable proposals are the ordinary opportunity cards the store
 *   materialised, rendered once with no second action for the same work;
 * - investigate and monitor records show their target, question, rationale,
 *   missing facts and dated measure, and never offer an accept.
 * Cards named as `card_ids` are supporting signals (evidence only), not rows to
 * accept. A legacy initiative group has no validated interventions, so it is
 * kept as history and never offered for group acceptance.
 */

const DECISION_LABELS = {
  pending: "Waiting for your decision",
  accepted: "Accepted",
  parked: "Parked",
  rejected: "Rejected",
} as const;

const DISPOSITION_LABELS = {
  implement: "Implement",
  investigate: "Investigate",
  monitor: "Monitor",
} as const;

function day(value: Date | null | undefined): string {
  return value ? value.toISOString().slice(0, 10) : "—";
}

function period(board: MonthlyReviewBoard): string {
  if (!board.periodStart || !board.periodEnd) return board.cutoff ? `up to ${day(board.cutoff)}` : "";
  return `${day(board.periodStart)} → ${day(board.periodEnd)}`;
}

function Claims({ claims }: { claims: ReviewClaim[] }) {
  if (claims.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1">
      {claims.map((claim, index) => (
        <li key={`${claim.cite}-${index}`} className="text-xs text-muted-foreground">
          {claim.statement}
          <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">
            {claim.cite} = {String(claim.value)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Compact story metadata: which segment and SB7 element an intervention fixes. */
function StoryMeta({ intervention }: { intervention: BoardIntervention }) {
  const segmentKey = intervention.segmentKey ?? null;
  const sb7Element = intervention.sb7Element ?? null;
  const checklistScore = intervention.checklistScore ?? null;
  if (!segmentKey && !sb7Element && checklistScore == null) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
      {segmentKey ? (
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-foreground/85">
          segment <span className="font-mono">{segmentKey}</span>
        </span>
      ) : null}
      {sb7Element ? (
        <span
          className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-primary"
          title={SB7_ELEMENTS.find((row) => row.key === sb7Element)?.question}
        >
          SB7: {sb7ElementLabel(sb7Element)}
        </span>
      ) : null}
      {checklistScore != null ? (
        <span
          className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-muted-foreground"
          title="Score on the 7-row SB7 checklist for this page"
        >
          checklist {checklistScore}/{SB7_ELEMENTS.length}
        </span>
      ) : null}
    </div>
  );
}

function RationaleLine({ intervention }: { intervention: BoardIntervention }) {
  if (!intervention.rationale) {
    return <span className="text-muted-foreground">no cited rationale recorded</span>;
  }
  return (
    <>
      {intervention.rationale.statement}
      <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">
        {intervention.rationale.cite} = {String(intervention.rationale.value)}
      </span>
    </>
  );
}

function BaselineLine({ intervention }: { intervention: BoardIntervention }) {
  const baseline = intervention.baseline;
  if (!baseline) return <span className="text-muted-foreground">no dated baseline recorded</span>;
  return (
    <>
      {String(baseline.value)}
      <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">{baseline.cite}</span>
      <span className="ml-1.5 text-muted-foreground">· measured {baseline.window}</span>
    </>
  );
}

function SupportingSignals({
  intervention,
  cardsById,
}: {
  intervention: BoardIntervention;
  cardsById: Map<string, OpportunityRow>;
}) {
  const signals: BoardSupportingSignal[] =
    intervention.supportingSignals ?? intervention.cardIds.map((id) => ({ id, title: null, status: null }));
  if (signals.length === 0) {
    return (
      <p className="mt-2 text-xs text-muted-foreground">
        No supporting card recorded; this work has no detector card.
      </p>
    );
  }
  return (
    <div className="mt-2">
      <p className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
        Supporting signals — evidence only, not separate actions
      </p>
      <ul className="mt-1 space-y-1">
        {signals.map((signal) => {
          const row = cardsById.get(signal.id);
          const title = signal.title ?? row?.title ?? null;
          const status = signal.status ?? row?.status ?? null;
          return (
            <li key={signal.id} className="text-xs text-foreground/80">
              <span>{title ?? signal.id}</span>
              {title && title !== signal.id ? (
                <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">{signal.id}</span>
              ) : null}
              {status ? <span className="ml-1.5 text-muted-foreground">· {status}</span> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function NonExecutableIntervention({
  intervention,
  cardsById,
}: {
  intervention: BoardIntervention;
  cardsById: Map<string, OpportunityRow>;
}) {
  const isInvestigation = intervention.disposition === "investigate";
  return (
    <li className="rounded-lg border border-border bg-background/50 px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            "rounded-full border px-2 py-0.5 text-[11px]",
            isInvestigation
              ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
              : "border-sky-500/30 bg-sky-500/10 text-sky-300"
          )}
        >
          {DISPOSITION_LABELS[intervention.disposition]}
        </span>
        <span className="font-mono text-xs text-foreground/85">{intervention.targetPage}</span>
        <span className="text-[11px] text-muted-foreground">not executable · review-only</span>
      </div>
      <StoryMeta intervention={intervention} />

      <dl className="mt-2 grid gap-1.5 text-xs sm:grid-cols-2">
        <div className="sm:col-span-2">
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">
            {isInvestigation ? "Question to investigate" : "What to monitor"}
          </dt>
          <dd className="text-foreground/90">{intervention.question || "not stated"}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Rationale</dt>
          <dd className="text-foreground/85">
            <RationaleLine intervention={intervention} />
          </dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Missing facts</dt>
          <dd className="text-foreground/85">
            {intervention.missingFacts.length > 0 ? (
              <ul className="space-y-0.5">
                {intervention.missingFacts.map((fact, index) => (
                  <li key={`${fact}-${index}`}>{fact}</li>
                ))}
              </ul>
            ) : (
              <span className="text-muted-foreground">none recorded</span>
            )}
          </dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Done when</dt>
          <dd className="text-foreground/85">{intervention.doneWhen || "not stated"}</dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Measure</dt>
          <dd className="text-foreground/85">{intervention.measure || "not stated"}</dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Dated baseline</dt>
          <dd className="text-foreground/85">
            <BaselineLine intervention={intervention} />
          </dd>
        </div>
      </dl>

      <SupportingSignals intervention={intervention} cardsById={cardsById} />
    </li>
  );
}

function ImplementableDetails({
  intervention,
  showTarget,
}: {
  intervention: BoardIntervention;
  showTarget: boolean;
}) {
  return (
    <div className="mt-1.5 rounded-lg border border-border/60 bg-background/40 px-3 py-2">
      <StoryMeta intervention={intervention} />
      <dl className="mt-1.5 grid gap-1.5 text-xs sm:grid-cols-2">
        {showTarget ? (
          <div>
            <dt className="uppercase tracking-[0.12em] text-muted-foreground">Target</dt>
            <dd className="font-mono text-foreground/85">{intervention.targetPage}</dd>
          </div>
        ) : null}
        <div className={showTarget ? "" : "sm:col-span-2"}>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Change</dt>
          <dd className="text-foreground/85">{intervention.change || "not stated"}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Rationale</dt>
          <dd className="text-foreground/85">
            <RationaleLine intervention={intervention} />
          </dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Done when</dt>
          <dd className="text-foreground/85">{intervention.doneWhen || "not stated"}</dd>
        </div>
        <div>
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Measure</dt>
          <dd className="text-foreground/85">{intervention.measure || "not stated"}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="uppercase tracking-[0.12em] text-muted-foreground">Dated baseline</dt>
          <dd className="text-foreground/85">
            <BaselineLine intervention={intervention} />
          </dd>
        </div>
      </dl>
    </div>
  );
}

function LegacyCardList({ siteId, cards }: { siteId: string; cards: OpportunityRow[] }) {
  if (cards.length === 0) return null;
  return (
    <div className="mt-3 border-t border-border pt-3">
      <p className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
        Attached cards kept from this legacy review
      </p>
      <ul className="mt-2 space-y-2">
        {cards.map((row) => (
          <li key={row.id}>
            <OpportunityCard siteId={siteId} row={row} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function InitiativeCard({
  siteId,
  initiative,
  cards,
}: {
  siteId: string;
  initiative: BoardInitiative;
  cards: OpportunityRow[];
}) {
  const decided = initiative.decision !== "pending";
  const cardsById = new Map(cards.map((row) => [row.id, row]));
  const interventions = initiative.interventions ?? [];
  const executableInterventions = interventions.filter((entry) => entry.disposition === "implement");
  const nonExecutableInterventions = interventions.filter((entry) => entry.disposition !== "implement");
  const supportingIds = new Set(executableInterventions.flatMap((entry) => entry.cardIds));

  // One actionable row per implement intervention: its materialised ordinary
  // opportunity card. A card is never rendered twice, and supporting signals
  // never become a second action.
  const usedActionableCardIds = new Set<string>();
  const actionable = executableInterventions.map((intervention) => {
    let row =
      intervention.opportunityId != null
        ? cards.find((candidate) => candidate.id === intervention.opportunityId)
        : undefined;
    if (!row && intervention.title) {
      row = cards.find(
        (candidate) =>
          !usedActionableCardIds.has(candidate.id) &&
          !supportingIds.has(candidate.id) &&
          candidate.detectedBy === "monthly-review" &&
          candidate.title === intervention.title
      );
    }
    if (row) usedActionableCardIds.add(row.id);
    return { intervention, row };
  });

  const displayedSupportIds = new Set<string>();
  for (const intervention of interventions) {
    const signals =
      intervention.supportingSignals ?? intervention.cardIds.map((id) => ({ id, title: null, status: null }));
    for (const signal of signals) displayedSupportIds.add(signal.id);
  }
  const otherSignals =
    interventionIsLegacy(initiative)
      ? []
      : cards.filter((row) => !usedActionableCardIds.has(row.id) && !displayedSupportIds.has(row.id));

  const hasExecutableWork = executableInterventions.length > 0;

  return (
    <li className={cn("panel px-4 py-4", decided && "opacity-90")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-heading text-base font-semibold text-foreground">{initiative.title}</h3>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px]",
                initiative.decision === "pending" && "border-primary/40 bg-primary/10 text-primary",
                initiative.decision === "accepted" && "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
                initiative.decision === "parked" && "border-amber-500/30 bg-amber-500/10 text-amber-300",
                initiative.decision === "rejected" && "border-border bg-background/60 text-muted-foreground"
              )}
            >
              {DECISION_LABELS[initiative.decision]}
            </span>
            <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-foreground">
              {initiative.size || "size not stated"}
            </span>
            {interventionIsLegacy(initiative) ? (
              <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                legacy record
              </span>
            ) : (
              <span className="text-[11px] text-muted-foreground">
                {executableInterventions.length} implementable · {nonExecutableInterventions.length} investigate/monitor
              </span>
            )}
            <span className="text-[11px] text-muted-foreground">review {day(initiative.reviewDate)}</span>
          </div>

          {/* The outcome is the point of the initiative; the cards underneath are
              how it is reached. It reads first for that reason. */}
          <p className="mt-2 text-sm text-foreground/90">{initiative.outcome}</p>

          {initiative.priority ? (
            <p className="mt-1.5 text-xs text-muted-foreground">
              <span className="uppercase tracking-[0.12em]">First because </span>
              {initiative.priority}
            </p>
          ) : null}

          <dl className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
            <div>
              <dt className="uppercase tracking-[0.12em] text-muted-foreground">Done when</dt>
              <dd className="text-foreground/85">{initiative.doneWhen || "not stated"}</dd>
            </div>
            <div>
              <dt className="uppercase tracking-[0.12em] text-muted-foreground">Success measure</dt>
              <dd className="text-foreground/85">{initiative.successMeasure || "not stated"}</dd>
            </div>
          </dl>

          {initiative.pages.length > 0 ? (
            <p className="mt-2 flex flex-wrap gap-1.5">
              {initiative.pages.map((page) => (
                <span
                  key={page}
                  className="rounded border border-border bg-background/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground/80"
                >
                  {page}
                </span>
              ))}
            </p>
          ) : null}

          <Claims claims={initiative.evidence} />

          {initiative.decisionReason ? (
            <p className="mt-2 text-xs text-[var(--a-warning-700)]">Parked: {initiative.decisionReason}</p>
          ) : null}

          {initiative.advice && initiative.advice.length > 0 ? (
            <div className="mt-2">
              <WorkAdvicePanel siteId={siteId} advice={initiative.advice} />
            </div>
          ) : null}
        </div>
      </div>

      {!interventionIsLegacy(initiative) ? (
        <div className="mt-3 border-t border-border pt-3">
          {initiative.decision === "pending" && !hasExecutableWork ? (
            <p className="text-xs text-muted-foreground">
              Investigation and monitoring only — there is nothing executable to accept for this initiative.
            </p>
          ) : (
            <>
              <MonthlyInitiativeDecisionBar
                siteId={siteId}
                initiativeId={initiative.id}
                decision={initiative.decision}
                agentTaskId={initiative.agentTaskId}
              />
              {initiative.decision === "pending" && nonExecutableInterventions.length > 0 ? (
                <p className="mt-1.5 text-[11px] text-muted-foreground">
                  Accepting covers the implementable proposals below. Investigations and monitoring stay review-only.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          Legacy record — this initiative predates validated page-level interventions and cannot be accepted as an
          executable group.
        </p>
      )}

      {!interventionIsLegacy(initiative) ? (
        <>
          {actionable.length > 0 ? (
            <div className="mt-3">
              <p className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                Implementable proposals
              </p>
              <ul className="mt-1.5 space-y-3">
                {actionable.map(({ intervention, row }, index) => (
                  <li key={`${intervention.targetPage}-${intervention.type ?? "implement"}-${index}`}>
                    {row ? (
                      <OpportunityCard siteId={siteId} row={row} />
                    ) : (
                      <div className="panel px-4 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
                            Implementable intervention
                          </span>
                          <span className="font-mono text-xs text-foreground/85">{intervention.targetPage}</span>
                        </div>
                        {intervention.title ? (
                          <p className="mt-1.5 font-heading text-base font-semibold text-foreground">
                            {intervention.title}
                          </p>
                        ) : null}
                        <p className="mt-1 text-xs text-muted-foreground">
                          Its opportunity card is not in this open view; nothing can be accepted from this record.
                        </p>
                      </div>
                    )}
                    <ImplementableDetails intervention={intervention} showTarget={Boolean(row)} />
                    <div className="px-3 pb-1">
                      <SupportingSignals intervention={intervention} cardsById={cardsById} />
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {nonExecutableInterventions.length > 0 ? (
            <div className="mt-3">
              <p className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                Investigations and monitoring — separate from executable proposals
              </p>
              <ul className="mt-1.5 space-y-2">
                {nonExecutableInterventions.map((intervention, index) => (
                  <NonExecutableIntervention
                    key={`${intervention.targetPage}-${intervention.disposition}-${index}`}
                    intervention={intervention}
                    cardsById={cardsById}
                  />
                ))}
              </ul>
            </div>
          ) : null}

          {otherSignals.length > 0 ? (
            <div className="mt-3 border-t border-border pt-3">
              <p className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                Other attached signals — not separate actions
              </p>
              <ul className="mt-1 space-y-1">
                {otherSignals.map((row) => (
                  <li key={row.id} className="text-xs text-foreground/80">
                    <span>{row.title}</span>
                    <span className="ml-1.5 font-mono text-[10px] text-muted-foreground/70">{row.id}</span>
                    <span className="ml-1.5 text-muted-foreground">· {row.status}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : (
        <LegacyCardList siteId={siteId} cards={cards} />
      )}
    </li>
  );
}

function interventionIsLegacy(initiative: BoardInitiative): boolean {
  return initiative.legacy === true || (initiative.interventions?.length ?? 0) === 0;
}

export function MonthlyReviewBoardSection({
  siteId,
  board,
  cardsByInitiative,
}: {
  siteId: string;
  board: MonthlyReviewBoard;
  /** Attached cards, grouped by initiative id. Read from the board's own rows. */
  cardsByInitiative: Map<string, OpportunityRow[]>;
}) {
  if (!board.reviewId) return null;
  const diagnosis = board.diagnosis;
  const pending = board.initiatives.filter(
    (initiative) =>
      initiative.decision === "pending" &&
      !interventionIsLegacy(initiative) &&
      (initiative.interventions ?? []).some((entry) => entry.disposition === "implement")
  ).length;
  const legacy = board.legacy === true;

  return (
    <section aria-label="Monthly review" className="mb-8 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">The month in review</p>
          <h2 className="font-heading text-xl font-semibold text-foreground">{period(board)}</h2>
        </div>
        <p className="text-xs text-muted-foreground">
          {board.initiatives.length} {board.initiatives.length === 1 ? "initiative" : "initiatives"}
          {pending > 0 ? ` · ${pending} awaiting your decision` : ""}
        </p>
      </div>

      {legacy ? (
        <div className="panel px-4 py-3">
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">Legacy review</p>
          <p className="mt-1 text-xs text-foreground/85">
            This stored review has no validated page-level interventions. Its initiatives and cards are kept as
            history; no initiative group is presented as executable work.
          </p>
        </div>
      ) : null}

      {board.lastMonthVerdict ? (
        <div className="panel px-4 py-3">
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">Last month</p>
          <p className="mt-1 text-sm text-foreground/85">{board.lastMonthVerdict}</p>
        </div>
      ) : null}

      {diagnosis ? (
        <div className="panel px-4 py-4">
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">Diagnosis</p>
          <p className="mt-1 text-sm text-foreground/90">{diagnosis.happened}</p>
          <p className="mt-1.5 text-xs text-foreground/85">{diagnosis.year}</p>
          <p className="mt-1.5 text-xs text-muted-foreground">
            <span className="uppercase tracking-[0.12em]">Attributed to </span>
            {diagnosis.attribution}
          </p>
          <p className="mt-2 text-sm text-foreground/85">{diagnosis.cause}</p>
          <Claims claims={diagnosis.claims} />
        </div>
      ) : null}

      {board.advice && board.advice.length > 0 ? (
        <div className="panel px-4 py-4">
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">
            Analyst advice on accepted work
          </p>
          <div className="mt-2 space-y-2">
            {board.advice.map((entry) => (
              <div key={entry.id}>
                <p className="text-xs text-foreground/85">
                  {entry.targetTitle ?? `Initiative ${entry.targetId}`}
                </p>
                <div className="mt-1">
                  <WorkAdvicePanel siteId={siteId} advice={[entry]} />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {board.initiatives.length > 0 ? (
        <ul className="space-y-3">
          {board.initiatives.map((initiative) => (
            <InitiativeCard
              key={initiative.id}
              siteId={siteId}
              initiative={initiative}
              cards={cardsByInitiative.get(initiative.id) ?? []}
            />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">This review proposed no initiative.</p>
      )}

      {board.notNow.length > 0 || board.closed.length > 0 ? (
        <div className="panel px-4 py-4">
          <p className="text-atom-caption uppercase tracking-[0.12em] text-muted-foreground">Not now</p>
          {board.notNow.length > 0 ? (
            <ul className="mt-2 space-y-2">
              {board.notNow.map((entry, index) => (
                <li key={`${entry.idea}-${index}`} className="text-xs">
                  <p className="text-foreground/85">{entry.idea}</p>
                  <p className="text-muted-foreground">{entry.reason}</p>
                </li>
              ))}
            </ul>
          ) : null}
          {board.closed.length > 0 ? (
            <>
              <p className="mt-3 text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                Cards closed by this review
              </p>
              <ul className="mt-1 space-y-1.5">
                {board.closed.map((card) => (
                  <li key={card.id} className="text-xs">
                    <span className="text-foreground/85">{card.title}</span>
                    <span className="text-muted-foreground"> — {card.reason}</span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
