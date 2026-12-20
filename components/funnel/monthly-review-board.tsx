import type { OpportunityRow } from "@/lib/funnel/views";
import type { BoardInitiative, MonthlyReviewBoard } from "@/lib/reports/monthly-review-board";
import type { ReviewClaim } from "@/lib/reports/monthly-review-analyst";
import { OpportunityCard } from "@/components/funnel/opportunity-card";
import { MonthlyInitiativeDecisionBar } from "@/components/funnel/monthly-initiative-decision-bar";
import { cn } from "@/lib/utils";

/**
 * The monthly review as a board (§3 of docs/opportunities-improvement-plan.md).
 *
 * The review is read top to bottom the way a person reads it: what happened and
 * why, then the initiatives as work with attached cards beneath each, then the
 * ideas and cards it deliberately set aside. The lane is a label on the cards,
 * never a column: the initiative is the unit of work here, and one initiative
 * can touch pages that belong to different lanes.
 */

const DECISION_LABELS = {
  pending: "Waiting for your decision",
  accepted: "Accepted",
  parked: "Parked",
  rejected: "Rejected",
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
            <span className="text-[11px] text-muted-foreground">
              {cards.length} {cards.length === 1 ? "card" : "cards"} under it · review {day(initiative.reviewDate)}
            </span>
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
        </div>
      </div>

      <div className="mt-3 border-t border-border pt-3">
        <MonthlyInitiativeDecisionBar
          siteId={siteId}
          initiativeId={initiative.id}
          decision={initiative.decision}
          agentTaskId={initiative.agentTaskId}
        />
      </div>

      {cards.length > 0 ? (
        <ul className="mt-3 space-y-2">
          {cards.map((row) => (
            <li key={row.id}>
              <OpportunityCard siteId={siteId} row={row} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-xs text-muted-foreground">
          No detected card is attached to this initiative. Accepting it still creates the one task, from the
          outcome above.
        </p>
      )}
    </li>
  );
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
  const pending = board.initiatives.filter((initiative) => initiative.decision === "pending").length;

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
