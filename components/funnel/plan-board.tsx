import type {
  PlanBoard,
  PlanBoardCard,
  PlanBoardItem,
  PlanBoardOpportunityGroup,
  PlanBoardStep,
} from "@/lib/plan/board";
import type { PlanItemView, PlanReadResult } from "@/lib/plan/types";
import { buildPlanBoard } from "@/lib/plan/board";
import { PlanItemDecisionBar } from "@/components/funnel/plan-item-decision-bar";
import { cn } from "@/lib/utils";

/**
 * The site board (SPEC §5, phase 4): one ordered queue in CrawlSEO's plan
 * order. One card per job (plus segment-level items and pages with no job),
 * the first unfinished ladder step open, later steps collapsed, Opportunity
 * cards under their job, This month at the top and Outside the plan folded.
 * The board never re-ranks; it renders the order the plan read computes.
 */

const STATUS_LABELS: Record<string, string> = {
  proposed: "Proposed",
  accepted: "Accepted",
  dismissed: "Dismissed",
  done: "Done",
  closed: "Closed — no longer detected",
};

function formatMeasureValue(measure: string, value: number | null): string {
  if (value === null) return "—";
  if (measure === "wrong_audience_share") return `${(value * 100).toFixed(1)}%`;
  return String(value);
}

function windowLabel(window: { start: string; end: string } | null): string {
  if (!window) return "no dated window";
  return window.start === window.end ? window.start : `${window.start} → ${window.end}`;
}

function statusChipClass(status: string): string {
  if (status === "accepted") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  if (status === "done") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-200";
  if (status === "closed") return "border-amber-500/30 bg-amber-500/10 text-amber-200";
  if (status === "dismissed") return "border-border bg-background/60 text-muted-foreground";
  return "border-primary/30 bg-primary/10 text-primary";
}

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

function cardStatusLabel(status: PlanBoardCard["status"]): string {
  if (status === "open") return "Open";
  if (status === "done") return "Done";
  if (status === "closed") return "Closed — no longer detected";
  if (status === "dismissed") return "Dismissed";
  return "Mixed";
}

function itemTargetLabel(item: PlanItemView): string {
  if (item.newPage) {
    if (item.jobSlug) return `new page for job ${item.jobSlug}`;
    if (item.key.startsWith("missing_page:segment:")) return `new offer page for segment ${item.segment ?? item.key.slice("missing_page:segment:".length)}`;
    return "new page";
  }
  if (item.jobSlug) return `job ${item.jobSlug}`;
  if (item.targetUrl) return item.targetUrl;
  return item.key.replace(/^[^:]+:/, "");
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
            {page.path}
            {page.status ? <span className="ml-1.5 font-sans text-muted-foreground">· {page.status}</span> : null}
            {page.role ? <span className="ml-1 font-sans text-muted-foreground">· {page.role}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

function BoardItem({ entry, siteId }: { entry: PlanBoardItem; siteId: string }) {
  const item = entry.item;
  return (
    <li className="rounded-md border border-border bg-background/60 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(item.status))}
        >
          {statusLabel(item.status)}
        </span>
        <span className="break-words text-foreground/90">{itemTargetLabel(item)}</span>
        {item.segmentName ? (
          <span className="text-[11px] text-muted-foreground">{item.segmentName}</span>
        ) : null}
      </div>
      <p className="mt-1 break-words text-foreground/90">{entry.doneCheckPlain}</p>
      <p className="mt-0.5 break-words text-[11px] text-muted-foreground">
        Action type <span className="font-mono">{entry.actionType}</span>
        {" · "}Baseline {formatMeasureValue(item.measure, item.baseline.value)} ({windowLabel(item.baseline.window)}; {item.baseline.source})
        {" · "}Now {formatMeasureValue(item.measure, item.currentValue)}
      </p>
      <PageList item={item} />
      <p className="mt-1 break-all font-mono text-[10px] text-muted-foreground">{item.key}</p>
      {item.decidedBy ? (
        <p className="mt-0.5 text-[11px] text-muted-foreground">
          {statusLabel(item.status)} by {item.decidedBy}
          {item.decidedAt ? ` · ${item.decidedAt.slice(0, 10)}` : ""}
        </p>
      ) : null}
      {item.id ? (
        <PlanItemDecisionBar siteId={siteId} itemId={item.id} status={item.status} keyName={item.key} />
      ) : null}
    </li>
  );
}

function StepBlock({
  step,
  siteId,
  collapsed,
}: {
  step: PlanBoardStep;
  siteId: string;
  collapsed?: boolean;
}) {
  return (
    <div className={collapsed ? "space-y-1.5" : "mt-2 space-y-1.5"}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">{step.title}</span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
          {step.actionType}
        </span>
        {step.open ? (
          <span className="rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
            {step.items.some((entry) => entry.item.status === "accepted") ? "Accepted work" : "Open"}
          </span>
        ) : null}
      </div>
      {!collapsed ? <p className="break-words text-[11px] text-foreground/85">{step.ownerAction}</p> : null}
      <ul className="space-y-1.5">
        {step.items.map((entry) => (
          <BoardItem key={entry.item.key} entry={entry} siteId={siteId} />
        ))}
      </ul>
    </div>
  );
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
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[11px] font-semibold text-primary break-all">{card.type}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(card.status))}>
          {statusLabel(card.status)}
        </span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[10px] text-muted-foreground">
          {outside ? "Outside the plan" : `job ${card.jobSlug ?? "(none)"}`}
        </span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[10px] text-muted-foreground">
          {card.actionKind}
        </span>
        {card.flags.map((flag) => (
          <span
            key={flag}
            className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300"
          >
            {flag}
          </span>
        ))}
      </div>
      <p className="mt-1 break-words text-foreground/90">{card.title}</p>
      {card.targetPath ? (
        <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{card.targetPath}</p>
      ) : null}
      {outside && card.reasons.length > 0 ? (
        <p className="mt-1 break-words text-[11px] text-foreground/85">
          <span className="text-muted-foreground">Reason: </span>
          {card.reasons[0]}
        </p>
      ) : null}
      {duplicates.length > 0 ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-[11px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
            {duplicates.length} duplicate{duplicates.length === 1 ? "" : "s"} folded under this card
          </summary>
          <ul className="mt-1 space-y-1">
            {duplicates.map((duplicate) => (
              <li key={duplicate.id} className="break-words text-[11px] text-muted-foreground">
                {duplicate.title ?? duplicate.id}
                {duplicate.flags.length > 0 ? ` · ${duplicate.flags.join(", ")}` : ""}
              </li>
            ))}
          </ul>
        </details>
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
          {cardStatusLabel(card.status)}
        </span>
        {card.segmentName ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-foreground/85">
            {card.segmentName}
          </span>
        ) : null}
        {card.role ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
            role {card.role}
          </span>
        ) : null}
        {card.newPage ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
            new page
          </span>
        ) : null}
        {card.kind !== "job" ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[10px] text-muted-foreground">
            {card.kind}
          </span>
        ) : null}
      </div>
      {card.subtitle && card.subtitle !== card.title ? (
        <p className="mt-0.5 break-words text-[11px] text-muted-foreground">{card.subtitle}</p>
      ) : null}
      {card.targetUrl ? (
        <p className="mt-0.5 break-all font-mono text-[10px] text-muted-foreground">{card.targetUrl}</p>
      ) : null}
      {card.pagePaths.length > 0 ? (
        <p className="mt-0.5 break-all text-[10px] text-muted-foreground">
          Pages: {card.pagePaths.join(" · ")}
        </p>
      ) : null}
      {card.thisMonth && card.thisMonthWhy ? (
        <p className="mt-1 break-words text-[11px] text-foreground/80">
          <span className="text-muted-foreground">Why this month: </span>
          {card.thisMonthWhy}
        </p>
      ) : null}

      {card.activeStep ? (
        <StepBlock step={card.activeStep} siteId={siteId} />
      ) : (
        <p className="mt-2 break-words text-[11px] text-muted-foreground">
          {card.status === "done"
            ? "Done: the accepted work's check passes."
            : card.status === "closed"
              ? "Closed — no longer detected: the hole is gone and nobody accepted this item."
              : card.status === "dismissed"
                ? "Dismissed by the owner."
                : card.steps.length === 0
                  ? "No plan step; open cards attached to this job are listed below."
                  : "No open step."}
        </p>
      )}

      {card.opportunities.length > 0 ? (
        <div className="mt-3">
          <p className="text-[11px] font-medium text-foreground/85">
            Open Opportunity cards · {card.opportunities.length}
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
              <StepBlock key={step.key} step={step} siteId={siteId} collapsed />
            ))}
          </div>
        </details>
      ) : null}

      <p className="mt-1.5 break-all font-mono text-[10px] text-muted-foreground">{card.key}</p>
    </li>
  );
}

function OutsideItem({ item, siteId }: { item: PlanItemView; siteId: string }) {
  const reason = item.pages.find((page) => page.reason)?.reason ?? null;
  return (
    <li className="rounded-md border border-border bg-background/50 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[11px] text-primary break-all">{item.hole ?? item.key}</span>
        <span className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(item.status))}>
          {statusLabel(item.status)}
        </span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          Outside the plan
        </span>
      </div>
      <p className="mt-1 break-words text-foreground/90">{item.targetUrl ?? item.key}</p>
      {reason ? (
        <p className="mt-0.5 break-words text-[11px] text-foreground/80">
          <span className="text-muted-foreground">Reason: </span>
          {reason}
        </p>
      ) : null}
      <p className="mt-0.5 break-words text-[11px] text-muted-foreground">
        {item.measureLabel} · now {formatMeasureValue(item.measure, item.currentValue)} · done when {item.doneWhen}
      </p>
      {item.id ? (
        <PlanItemDecisionBar siteId={siteId} itemId={item.id} status={item.status} keyName={item.key} />
      ) : null}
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
  children: React.ReactNode;
  id: string;
}) {
  if (defaultOpen) {
    return (
      <section aria-labelledby={id} className="mt-4">
        <h3 id={id} className="font-heading text-base font-semibold text-foreground">
          {title}
          {typeof count === "number" ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">· {count}</span> : null}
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

export function PlanBoard({ siteId, plan, board: provided }: { siteId: string; plan: PlanReadResult; board?: PlanBoard }) {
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
        One card per job in CrawlSEO&apos;s plan order. Each card shows the first unfinished step only; later steps stay folded.
        Accepting records the decision only; it creates no task.
      </p>
      <p className="mt-1 break-words text-xs text-muted-foreground">
        Link coverage: {board.linkCoverage.pagesWithSegments} pages with segments · {board.linkCoverage.complete} complete ·{" "}
        {board.linkCoverage.linksNotStored} links not stored · {board.linkCoverage.linksOutsideCrawl} links to pages outside the crawl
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
