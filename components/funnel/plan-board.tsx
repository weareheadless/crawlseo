import type { ReactNode } from "react";

import type {
  PlanBoard,
  PlanBoardCard,
  PlanBoardOpportunityGroup,
  PlanBoardTask,
} from "@/lib/plan/board";
import {
  buildPlanBoard,
  ownerOpportunityFlag,
  ownerOpportunityStatus,
} from "@/lib/plan/board";
import type { PlanItemView, PlanReadResult } from "@/lib/plan/types";
import { PlanItemDecisionBar } from "@/components/funnel/plan-item-decision-bar";
import { cn } from "@/lib/utils";

/**
 * The site board (SPEC §5): one list of tasks grouped by segment in
 * CrawlSEO's plan order. A job shows only its next task; the other steps are a
 * five-mark progress line. Owner text comes from CrawlSEO's own data (pages,
 * hub, demand, evidence). Opportunities are evidence folded onto the matching
 * step's task, never a second decision. Closed-only proposals are not shown.
 */

function stateChipClass(state: string): string {
  if (state === "in_progress" || state === "done") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  if (state === "waiting_for_owner") return "border-amber-500/30 bg-amber-500/10 text-amber-200";
  if (state === "approved") return "border-primary/30 bg-primary/10 text-primary";
  return "border-border bg-background/60 text-muted-foreground";
}

function ProgressLine({ card }: { card: PlanBoardCard }) {
  return (
    <ol className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]" aria-label="Progress through the steps">
      {card.progress.map((entry) => (
        <li
          key={entry.key}
          className={cn(
            "inline-flex items-center gap-1",
            entry.state === "current" ? "font-medium text-foreground" : "text-muted-foreground"
          )}
        >
          <span aria-hidden="true">{entry.state === "done" ? "✓" : entry.state === "current" ? "●" : "○"}</span>
          <span>{entry.title}</span>
          <span className="sr-only">
            {entry.state === "done" ? "done" : entry.state === "current" ? "now" : "open"}
          </span>
        </li>
      ))}
    </ol>
  );
}

function EvidenceItem({ group }: { group: PlanBoardOpportunityGroup }) {
  const card = group.keeper;
  const flags = card.flags.map(ownerOpportunityFlag);
  return (
    <li className="rounded-md border border-border bg-background/50 px-2.5 py-1.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="break-words font-medium text-foreground">{card.title ?? "Untitled"}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[10px]", stateChipClass(card.status === "detected" ? "proposed" : card.status === "accepted" ? "approved" : "in_progress"))}>
          {ownerOpportunityStatus(card.status)}
        </span>
        {flags.map((flag) => (
          <span key={flag} className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">
            {flag}
          </span>
        ))}
      </div>
      {card.summary ? <p className="mt-0.5 break-words text-foreground/80">{card.summary}</p> : null}
      {card.targetPath ? <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{card.targetPath}</p> : null}
      {group.duplicates.length > 0 ? (
        <p className="mt-0.5 text-[10px] text-muted-foreground">
          {group.duplicates.length} duplicate{group.duplicates.length === 1 ? "" : "s"} folded under this one
        </p>
      ) : null}
    </li>
  );
}

function TaskBlock({ task, siteId, card }: { task: PlanBoardTask; siteId: string; card: PlanBoardCard }) {
  return (
    <div className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">Next: {task.title}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[10px]", stateChipClass(task.state))}>
          {task.stateLabel}
        </span>
      </div>
      <p className="break-words text-[11px] text-foreground/90">{task.action}</p>
      {task.question && task.lane === "owner_question" ? (
        <p className="break-words rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-100">
          <span className="font-medium">Question for you: </span>
          {task.question}
        </p>
      ) : null}
      {task.evidence.length > 0 ? (
        <div className="mt-1">
          <p className="text-[10px] uppercase tracking-[0.12em] text-muted-foreground">Evidence</p>
          <ul className="mt-1 space-y-1">
            {task.evidence.map((group) => (
              <EvidenceItem key={group.keeper.id} group={group} />
            ))}
          </ul>
        </div>
      ) : null}
      <p className="break-words text-[11px] text-foreground/85">
        <span className="text-muted-foreground">Who does it: </span>
        {task.who}
      </p>
      <p className="break-words text-[11px] text-foreground/85">
        <span className="text-muted-foreground">Done when: </span>
        {task.doneWhen}
      </p>
      {task.progress ? <p className="text-[11px] text-muted-foreground">{task.progress}</p> : null}
      {task.state === "proposed" ||
      task.state === "approved" ||
      task.state === "in_progress" ||
      task.state === "waiting_for_owner" ? (
        <PlanItemDecisionBar
          siteId={siteId}
          itemId={task.planItemId}
          cardKey={task.planItemId ? null : task.cardKey}
          opportunityIds={task.planItemId ? undefined : task.opportunityIds}
          status={task.state === "proposed" ? "proposed" : "accepted"}
          keyName={card.title}
        />
      ) : null}
    </div>
  );
}

function BoardCard({ card, siteId }: { card: PlanBoardCard; siteId: string }) {
  return (
    <li className="rounded-lg border border-border bg-background/40 px-3 py-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
        <h4 className="font-heading text-sm font-semibold text-foreground">{card.title}</h4>
        {card.thisMonth ? (
          <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-[0.12em] text-primary">
            This month
          </span>
        ) : null}
      </div>
      {card.subtitle ? <p className="mt-0.5 break-words text-[11px] italic text-muted-foreground">&ldquo;{card.subtitle}&rdquo;</p> : null}
      {card.hubPath || card.hubTitle ? (
        <p className="mt-1 break-words text-[11px] text-foreground/85">
          <span className="text-muted-foreground">Your page: </span>
          {card.hubTitle ? `${card.hubTitle} ` : ""}
          {card.hubPath ? <span className="font-mono text-[10px] text-muted-foreground">({card.hubPath})</span> : null}
        </p>
      ) : null}
      {card.thisMonth && card.thisMonthWhy ? (
        <p className="mt-1 break-words text-[11px] text-foreground/85">{card.thisMonthWhy}</p>
      ) : null}
      {card.open ? <ProgressLine card={card} /> : null}
      {card.task ? (
        <TaskBlock task={card.task} siteId={siteId} card={card} />
      ) : card.open ? (
        <p className="mt-2 break-words text-[11px] text-muted-foreground">
          {card.activeStep ? "Nothing is open on this step." : "No plan step."}
        </p>
      ) : (
        <p className="mt-2 break-words text-[11px] text-muted-foreground">
          {card.status === "done"
            ? "Done: the approved work passed its check."
            : card.status === "dismissed"
              ? "Dismissed by you."
              : "Finished."}
        </p>
      )}
    </li>
  );
}

function OutsideItem({ item }: { item: PlanItemView }) {
  const reason = item.pages.find((page) => page.reason)?.reason ?? null;
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-1.5 text-[11px]">
      <span className="break-words text-foreground/90">{item.pages[0]?.title ?? item.pages[0]?.path ?? item.targetUrl ?? item.key}</span>
      {item.pages[0]?.path ? <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">{item.pages[0].path}</span> : null}
      {reason ? (
        <p className="mt-0.5 break-words text-foreground/80">
          <span className="text-muted-foreground">Why: </span>
          {reason}
        </p>
      ) : null}
    </li>
  );
}

function OutsideCard({ group }: { group: PlanBoardOpportunityGroup }) {
  const card = group.keeper;
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-1.5 text-[11px]">
      <span className="break-words text-foreground/90">{card.title ?? "Untitled"}</span>
      {card.targetPath ? <span className="ml-1.5 font-mono text-[10px] text-muted-foreground">{card.targetPath}</span> : null}
      {card.reasons[0] ? (
        <p className="mt-0.5 break-words text-foreground/80">
          <span className="text-muted-foreground">Why: </span>
          {card.reasons[0]}
        </p>
      ) : null}
      {group.duplicates.length > 0 ? (
        <p className="mt-0.5 text-[10px] text-muted-foreground">
          {group.duplicates.length} duplicate{group.duplicates.length === 1 ? "" : "s"} folded under this one
        </p>
      ) : null}
    </li>
  );
}

function FoldedSection({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
        {title}
        {typeof count === "number" ? ` · ${count}` : ""}
      </summary>
      {children}
    </details>
  );
}

export function PlanBoard({
  siteId,
  plan,
  board: provided,
}: {
  siteId: string;
  plan: PlanReadResult;
  board?: PlanBoard;
}) {
  const board = provided ?? buildPlanBoard(plan);
  if (board.reason) {
    return (
      <section aria-labelledby="board-heading" className="panel mb-6 px-4 py-4">
        <h2 id="board-heading" className="font-heading text-lg font-semibold text-foreground">
          {board.reasonCode === "no_trusted_story" ? "Your story is not accepted yet" : "Board"}
        </h2>
        {board.reasonCode === "no_trusted_story" ? (
          <p role="status" className="mt-2 break-words text-sm text-foreground/90">
            Accept your story in WAH Settings to build the plan. Until then CrawlSEO proposes no plan.
          </p>
        ) : null}
        <p role="status" className="mt-1 break-words text-xs text-muted-foreground">
          {board.reason}
        </p>
      </section>
    );
  }

  const outsideCount = board.outside.length + board.outsideCards.length;
  return (
    <section aria-labelledby="board-heading" className="panel mb-6 px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="board-heading" className="font-heading text-lg font-semibold text-foreground">
          Board
        </h2>
      </div>
      <p className="mt-1 break-words text-xs text-muted-foreground">
        One task per job, grouped by customer segment in CrawlSEO&apos;s plan order. Approving creates the work; nothing
        publishes until you check the prepared change.
      </p>

      {board.sections.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">No open task in the plan.</p>
      ) : (
        board.sections.map((section) => (
          <section key={section.segment ?? "other"} aria-labelledby={`board-segment-${section.segment ?? "other"}`} className="mt-4">
            <h3
              id={`board-segment-${section.segment ?? "other"}`}
              className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground"
            >
              {section.segmentName ?? "Other"}
            </h3>
            <ul className="mt-2 space-y-2">
              {section.cards.map((card) => (
                <BoardCard key={card.key} card={card} siteId={siteId} />
              ))}
            </ul>
          </section>
        ))
      )}

      <FoldedSection title="Done" count={board.finished.length}>
        {board.finished.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nothing finished yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {board.finished.map((card) => (
              <BoardCard key={card.key} card={card} siteId={siteId} />
            ))}
          </ul>
        )}
      </FoldedSection>

      <FoldedSection title="Not for your customers" count={outsideCount}>
        {board.outside.length > 0 ? (
          <ul className="mt-2 space-y-1.5">
            {board.outside.map((item) => (
              <OutsideItem key={item.key} item={item} />
            ))}
          </ul>
        ) : null}
        {board.outsideCards.length > 0 ? (
          <ul className="mt-2 space-y-1.5">
            {board.outsideCards.map((group) => (
              <OutsideCard key={group.keeper.id} group={group} />
            ))}
          </ul>
        ) : null}
        {outsideCount === 0 ? <p className="mt-2 text-sm text-muted-foreground">Nothing outside your customers.</p> : null}
      </FoldedSection>
    </section>
  );
}
