import type { ReactNode } from "react";

import type {
  PlanBoard,
  PlanBoardCard,
  PlanBoardItem,
  PlanBoardOpportunityGroup,
  PlanBoardStep,
} from "@/lib/plan/board";
import {
  buildPlanBoard,
  ownerDoneWhen,
  ownerMeasureLabel,
  ownerMeasureValue,
  ownerOpportunityFlag,
  ownerOpportunityStatus,
  ownerPlanStatus,
} from "@/lib/plan/board";
import type { PlanCardView, PlanItemView, PlanReadResult } from "@/lib/plan/types";
import { PlanItemDecisionBar } from "@/components/funnel/plan-item-decision-bar";
import { cn } from "@/lib/utils";

/**
 * The site board (SPEC §5, phase 4): one ordered queue in CrawlSEO's plan
 * order. Owner-facing text is plain words only (card title, the first step,
 * what to do, done when, now vs baseline, pages, opportunity title and state).
 * Machine strings live behind one collapsed "Details for agents" per card;
 * the same structured fields stay in the accepted agent queue.
 */

function statusChipClass(status: string): string {
  if (status === "accepted") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  if (status === "done") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-200";
  if (status === "closed") return "border-amber-500/30 bg-amber-500/10 text-amber-200";
  if (status === "dismissed") return "border-border bg-background/60 text-muted-foreground";
  return "border-primary/30 bg-primary/10 text-primary";
}

function ownerCardStatus(status: PlanBoardCard["status"]): string {
  if (status === "open") return "Open";
  if (status === "done") return "Done";
  if (status === "closed") return "Closed — no longer seen";
  if (status === "dismissed") return "Dismissed";
  return "Finished";
}

function ownerTargetLabel(item: PlanItemView, card: PlanBoardCard): string {
  if (item.newPage) {
    if (card.kind === "segment" || item.key.includes(":segment:")) {
      return "A new page offering this to this audience";
    }
    return "A new page for this job";
  }
  if (item.targetUrl) {
    const page = item.pages.find((entry) => entry.url === item.targetUrl) ?? item.pages[0];
    return page?.path ?? item.targetUrl;
  }
  return card.kind === "job" ? "This job's pages" : card.title;
}

function plainPageLabel(path: string): string {
  return path || "/";
}

function PageList({ item }: { item: PlanItemView }) {
  if (item.pages.length === 0) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer break-words text-[11px] text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
        {item.pages.length} {item.pages.length === 1 ? "page" : "pages"}
      </summary>
      <ul className="mt-1 space-y-0.5">
        {item.pages.map((page) => (
          <li key={page.url} className="break-all font-mono text-[10px] text-foreground/75">
            {plainPageLabel(page.path)}
          </li>
        ))}
      </ul>
    </details>
  );
}

function ownerDoneLine(item: PlanItemView): string {
  const rule = ownerDoneWhen(item);
  return `Done when ${rule.charAt(0).toLowerCase()}${rule.slice(1)}.`;
}

function ownedNumbers(item: PlanItemView): string {
  return `Now: ${ownerMeasureValue(item.measure, item.currentValue)} · When added: ${ownerMeasureValue(item.measure, item.baseline.value)} · What is counted: ${ownerMeasureLabel(item)}`;
}

function BoardItem({ entry, siteId, card }: { entry: PlanBoardItem; siteId: string; card: PlanBoardCard }) {
  const item = entry.item;
  return (
    <li className="rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(item.status))}>
          {ownerPlanStatus(item.status)}
        </span>
        <span className="break-words text-foreground/90">{ownerTargetLabel(item, card)}</span>
      </div>
      <p className="mt-1 break-words text-foreground/90">{ownerDoneLine(item)}</p>
      <p className="mt-0.5 break-words text-[11px] text-muted-foreground">{ownedNumbers(item)}</p>
      <PageList item={item} />
      {item.decidedBy ? (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {ownerPlanStatus(item.status)} by {item.decidedBy}
          {item.decidedAt ? ` · ${item.decidedAt.slice(0, 10)}` : ""}
        </p>
      ) : null}
      {item.id ? (
        <PlanItemDecisionBar siteId={siteId} itemId={item.id} status={item.status} keyName={card.title} />
      ) : null}
    </li>
  );
}

function StepBlock({
  step,
  siteId,
  card,
  collapsed,
}: {
  step: PlanBoardStep;
  siteId: string;
  card: PlanBoardCard;
  collapsed?: boolean;
}) {
  const stepState = step.items.some((entry) => entry.item.status === "accepted") ? "Accepted" : "New";
  return (
    <div className={collapsed ? "space-y-1.5" : "mt-2 space-y-1.5"}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">{step.title}</span>
        {step.open ? (
          <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
            {stepState}
          </span>
        ) : null}
      </div>
      {!collapsed ? (
        <p className="break-words text-[11px] text-foreground/85">
          <span className="text-muted-foreground">What to do: </span>
          {step.ownerAction}
        </p>
      ) : null}
      <ul className="space-y-1.5">
        {step.items.map((entry) => (
          <BoardItem key={entry.item.key} entry={entry} siteId={siteId} card={card} />
        ))}
      </ul>
    </div>
  );
}

function agentOpportunity(card: PlanCardView): Record<string, unknown> {
  return {
    id: card.id,
    title: card.title,
    type: card.type,
    status: card.status,
    placement: card.placement,
    state: card.state,
    jobSlug: card.jobSlug,
    segment: card.segment,
    targetUrl: card.targetUrl,
    targetPath: card.targetPath,
    actionKind: card.actionKind,
    duplicateOf: card.duplicateOf,
    mergedCardIds: card.mergedCardIds,
    flags: card.flags,
    expiresAt: card.expiresAt,
    reasons: card.reasons,
  };
}

function cardAgentDetails(card: PlanBoardCard): Record<string, unknown> {
  return {
    cardKey: card.key,
    kind: card.kind,
    jobSlug: card.jobSlug,
    segment: card.segment,
    role: card.role,
    status: card.status,
    targetUrl: card.targetUrl,
    newPage: card.newPage,
    items: card.steps.flatMap((step) =>
      step.items.map((entry) => ({
        key: entry.item.key,
        id: entry.item.id,
        hole: entry.item.hole,
        step: entry.step,
        actionType: entry.actionType,
        role: entry.item.role,
        status: entry.item.status,
        source: entry.item.source,
        measure: entry.item.measure,
        doneWhen: entry.item.doneWhen,
        baseline: entry.item.baseline,
        currentValue: entry.item.currentValue,
        targetUrl: entry.item.targetUrl,
        newPage: entry.item.newPage,
        jobSlug: entry.item.jobSlug,
        decidedBy: entry.item.decidedBy,
        decidedAt: entry.item.decidedAt,
        pages: entry.item.pages,
      }))
    ),
    opportunities: card.opportunities.map((group) => ({
      keeper: agentOpportunity(group.keeper),
      duplicates: group.duplicates.map(agentOpportunity),
    })),
  };
}

function AgentDetails({ label, payload }: { label?: string; payload: unknown }) {
  return (
    <details className="mt-2">
      <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
        Details for agents{label ? ` · ${label}` : ""}
      </summary>
      <pre className="mt-1 max-h-72 overflow-auto break-all whitespace-pre-wrap rounded-md border border-border bg-background/70 p-2 font-mono text-[10px] text-foreground/80">
        {JSON.stringify(payload, null, 2)}
      </pre>
    </details>
  );
}

function opportunityFlags(card: PlanCardView): string[] {
  return card.flags.map((flag) => ownerOpportunityFlag(flag));
}

function OpportunityCard({
  group,
  outside,
}: {
  group: PlanBoardOpportunityGroup;
  outside?: boolean;
}) {
  const card = group.keeper;
  const duplicates = group.duplicates;
  const flags = opportunityFlags(card);
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-medium break-words text-foreground">{card.title ?? "Untitled"}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(card.status))}>
          {ownerOpportunityStatus(card.status)}
        </span>
        {flags.map((flag) => (
          <span
            key={flag}
            className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300"
          >
            {flag}
          </span>
        ))}
      </div>
      {card.targetPath ? (
        <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{card.targetPath}</p>
      ) : null}
      {outside && card.reasons.length > 0 ? (
        <p className="mt-1 break-words text-[11px] text-foreground/85">
          <span className="text-muted-foreground">Why it is outside: </span>
          {card.reasons[0]}
        </p>
      ) : null}
      {duplicates.length > 0 ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
            {duplicates.length} duplicate{duplicates.length === 1 ? "" : "s"} folded under this one
          </summary>
          <ul className="mt-1 space-y-1">
            {duplicates.map((duplicate) => (
              <li key={duplicate.id} className="break-words text-[11px] text-muted-foreground">
                {duplicate.title ?? "Untitled"}
                {duplicate.flags.length > 0 ? ` · ${opportunityFlags(duplicate).join(", ")}` : ""}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {outside ? (
        <AgentDetails
          label={card.title ?? undefined}
          payload={{ keeper: agentOpportunity(card), duplicates: duplicates.map(agentOpportunity) }}
        />
      ) : null}
    </li>
  );
}

function BoardCard({ card, siteId }: { card: PlanBoardCard; siteId: string }) {
  return (
    <li className="rounded-lg border border-border bg-background/40 px-3 py-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-heading text-sm font-semibold text-foreground">{card.title}</span>
        <span
          className={cn(
            "rounded-full border px-2 py-0.5 text-[11px]",
            card.status === "open"
              ? "border-primary/30 bg-primary/10 text-primary"
              : card.status === "done"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                : card.status === "closed"
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                  : "border-border bg-background/60 text-muted-foreground"
          )}
        >
          {ownerCardStatus(card.status)}
        </span>
        {card.segmentName ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-foreground/85">
            {card.segmentName}
          </span>
        ) : null}
        {card.newPage ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
            New page
          </span>
        ) : null}
      </div>
      {card.subtitle && card.subtitle !== card.title ? (
        <p className="mt-0.5 break-words text-[11px] text-muted-foreground">{card.subtitle}</p>
      ) : null}
      {card.pagePaths.length > 0 ? (
        <details className="mt-0.5">
          <summary className="cursor-pointer break-words text-[10px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
            Pages: {card.pagePaths.length}
          </summary>
          <p className="mt-0.5 break-all text-[10px] text-muted-foreground">{card.pagePaths.join(" · ")}</p>
        </details>
      ) : null}
      {card.thisMonth && card.thisMonthWhy ? (
        <p className="mt-1 break-words text-[11px] text-foreground/80">
          <span className="text-muted-foreground">Why this month: </span>
          {card.thisMonthWhy}
        </p>
      ) : null}

      {card.activeStep ? (
        <StepBlock step={card.activeStep} siteId={siteId} card={card} />
      ) : (
        <p className="mt-2 break-words text-[11px] text-muted-foreground">
          {card.status === "done"
            ? "Done: the accepted work is finished."
            : card.status === "closed"
              ? "Closed — no longer seen: nobody accepted this, and the gap is gone."
              : card.status === "dismissed"
                ? "Dismissed by the owner."
                : card.steps.length === 0
                  ? "No plan step; open ideas for this job are listed below."
                  : "Nothing is open here."}
        </p>
      )}

      {card.opportunities.length > 0 ? (
        <div className="mt-3">
          <p className="text-[11px] font-medium text-foreground/85">
            Open opportunities for this job · {card.opportunities.length}
          </p>
          <ul className="mt-1 space-y-1.5">
            {card.opportunities.map((group) => (
              <OpportunityCard key={group.keeper.id} group={group} />
            ))}
          </ul>
        </div>
      ) : null}

      {card.otherSteps.length > 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-[11px] font-medium text-foreground/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
            Other steps · {card.otherSteps.length}
          </summary>
          <div className="mt-1 space-y-2">
            {card.otherSteps.map((step) => (
              <StepBlock key={step.key} step={step} siteId={siteId} card={card} collapsed />
            ))}
          </div>
        </details>
      ) : null}

      <AgentDetails payload={cardAgentDetails(card)} />
    </li>
  );
}

function OutsideItem({ item, siteId }: { item: PlanItemView; siteId: string }) {
  const reason = item.pages.find((page) => page.reason)?.reason ?? null;
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="break-words text-foreground/90">{item.pages[0]?.path ?? item.targetUrl ?? item.key}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(item.status))}>
          {ownerPlanStatus(item.status)}
        </span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          Outside the plan
        </span>
      </div>
      {reason ? (
        <p className="mt-1 break-words text-[11px] text-foreground/80">
          <span className="text-muted-foreground">Why it is outside: </span>
          {reason}
        </p>
      ) : null}
      <p className="mt-0.5 break-words text-[11px] text-foreground/85">{ownerDoneLine(item)}</p>
      <p className="mt-0.5 break-words text-[11px] text-muted-foreground">{ownedNumbers(item)}</p>
      {item.id ? (
        <PlanItemDecisionBar siteId={siteId} itemId={item.id} status={item.status} keyName={item.pages[0]?.path ?? item.key} />
      ) : null}
      <AgentDetails
        payload={{
          key: item.key,
          id: item.id,
          hole: item.hole,
          source: item.source,
          segment: item.segment,
          role: item.role,
          status: item.status,
          measure: item.measure,
          doneWhen: item.doneWhen,
          baseline: item.baseline,
          currentValue: item.currentValue,
          targetUrl: item.targetUrl,
          jobSlug: item.jobSlug,
          decidedBy: item.decidedBy,
          decidedAt: item.decidedAt,
          pages: item.pages,
        }}
      />
    </li>
  );
}

function Section({
  title,
  count,
  defaultOpen,
  children,
  id,
}: {
  title: string;
  count?: number;
  defaultOpen?: boolean;
  children: ReactNode;
  id: string;
}) {
  if (defaultOpen) {
    return (
      <section aria-labelledby={id} className="mt-4">
        <h3 id={id} className="font-heading text-base font-semibold text-foreground">
          {title}
          {typeof count === "number" ? (
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">· {count}</span>
          ) : null}
        </h3>
        {children}
      </section>
    );
  }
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
        <p className="text-xs text-muted-foreground">
          {board.cards.length} cards · {board.rest.length + board.thisMonth.length} open · {board.finished.length} finished
        </p>
      </div>
      <p className="mt-1 break-words text-xs text-muted-foreground">
        One card per job in CrawlSEO&apos;s plan order. Each card shows the first unfinished step; later steps stay folded.
        Accepting records your decision only.
      </p>
      <p className="mt-1 break-words text-xs text-muted-foreground">
        Link check: {board.linkCoverage.pagesWithSegments} pages in the plan · {board.linkCoverage.complete} fully checked ·{" "}
        {board.linkCoverage.linksNotStored} missing link records · {board.linkCoverage.linksOutsideCrawl} links to pages outside the check
      </p>

      <Section id="board-this-month" title="This month" count={board.thisMonth.length} defaultOpen>
        <p className="mt-1 break-words text-[11px] text-muted-foreground">
          The 3–5 jobs to work on now, taken in CrawlSEO&apos;s board order until the monthly review picks them.
        </p>
        {board.thisMonth.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">No open job in the plan.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {board.thisMonth.map((card) => (
              <BoardCard key={card.key} card={card} siteId={siteId} />
            ))}
          </ul>
        )}
      </Section>

      <Section id="board-rest" title="Rest of the board" count={board.rest.length}>
        {board.rest.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nothing else is open.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {board.rest.map((card) => (
              <BoardCard key={card.key} card={card} siteId={siteId} />
            ))}
          </ul>
        )}
      </Section>

      <Section id="board-finished" title="Done, closed or dismissed" count={board.finished.length}>
        {board.finished.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">Nothing finished yet.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {board.finished.map((card) => (
              <BoardCard key={card.key} card={card} siteId={siteId} />
            ))}
          </ul>
        )}
      </Section>

      <Section id="board-outside" title="Outside the plan" count={outsideCount}>
        {board.outside.length > 0 ? (
          <ul className="mt-2 space-y-2">
            {board.outside.map((item) => (
              <OutsideItem key={item.key} item={item} siteId={siteId} />
            ))}
          </ul>
        ) : null}
        {board.outsideCards.length > 0 ? (
          <ul className="mt-2 space-y-2">
            {board.outsideCards.map((group) => (
              <OpportunityCard key={group.keeper.id} group={group} outside />
            ))}
          </ul>
        ) : null}
        {outsideCount === 0 ? <p className="mt-2 text-sm text-muted-foreground">Nothing outside the plan.</p> : null}
      </Section>
    </section>
  );
}
