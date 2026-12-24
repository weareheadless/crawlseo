import type { PlanItemView, PlanReadResult } from "@/lib/plan/types";
import { PlanItemDecisionBar } from "@/components/funnel/plan-item-decision-bar";
import { cn } from "@/lib/utils";

/**
 * The plan section on the opportunities page (SPEC §3, phase 2 minimal).
 *
 * Items are listed in the plan order computed by the read: segment priority in
 * the current story order, role, demand, urgency, key. Off-story items collapse
 * under "Outside the plan" with their count and the page's attribution reason.
 * Phase 4 folds this into the slot board.
 */

const STATUS_LABELS: Record<string, string> = {
  proposed: "Proposed",
  accepted: "Accepted",
  dismissed: "Dismissed",
  done: "Done",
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

function targetLabel(item: PlanItemView): string {
  if (item.newPage) {
    if (item.jobSlug) return `job ${item.jobSlug} · new page`;
    if (item.key.startsWith("missing_page:segment:")) return `segment ${item.segment ?? item.key.slice("missing_page:segment:".length)} · new page`;
    return "new page";
  }
  if (item.jobSlug) return `job ${item.jobSlug}`;
  if (item.targetUrl) return item.targetUrl;
  return item.key.replace(/^[^:]+:/, "");
}

function demandText(item: PlanItemView): string {
  if (item.demand.value === null) return "absent";
  return `${item.demand.value.toLocaleString("en-US")} (${item.demand.label})`;
}

function statusChipClass(status: string): string {
  if (status === "accepted") return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  if (status === "done") return "border-border bg-background/60 text-muted-foreground";
  if (status === "dismissed") return "border-border bg-background/60 text-muted-foreground";
  return "border-primary/30 bg-primary/10 text-primary";
}

function ItemCard({ item, siteId, outside }: { item: PlanItemView; siteId: string; outside?: boolean }) {
  const reason = item.pages.find((page) => page.reason)?.reason ?? null;
  return (
    <li className="rounded-lg border border-border bg-background/50 px-3 py-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[11px] font-semibold text-primary break-all">{item.hole ?? item.key}</span>
        <span
          className={cn("rounded-full border px-2 py-0.5 text-[11px]", statusChipClass(item.status))}
        >
          {STATUS_LABELS[item.status] ?? item.status}
        </span>
        {item.segment ? (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-foreground/85">
            segment {item.segmentName ?? item.segment}
            {item.segmentName && item.segmentName !== item.segment ? (
              <span className="ml-1 font-mono text-muted-foreground">{item.segment}</span>
            ) : null}
          </span>
        ) : (
          <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
            {outside ? "Outside the plan" : "No segment"}
          </span>
        )}
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          role {item.role}
        </span>
        <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground">
          source {item.source}
        </span>
      </div>

      <p className="mt-1.5 break-words text-foreground/90">
        <span className="text-muted-foreground">Target: </span>
        {targetLabel(item)}
      </p>

      {item.pages.length > 0 ? (
        <details className="mt-1.5">
          <summary className="cursor-pointer break-words text-foreground/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
            {item.pages.length} {item.pages.length === 1 ? "page" : "pages"}
          </summary>
          <ul className="mt-1 space-y-1">
            {item.pages.map((page) => (
              <li key={page.url} className="break-all font-mono text-[11px] text-foreground/80">
                {page.path}
                {page.status ? <span className="ml-1.5 font-sans text-muted-foreground">· {page.status}</span> : null}
                {page.role ? <span className="ml-1 font-sans text-muted-foreground">· {page.role}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {outside ? (
        <p className="mt-1.5 break-words text-foreground/85">
          <span className="text-muted-foreground">Reason: </span>
          {reason ?? "no reason recorded"}
        </p>
      ) : null}

      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">Measure</dt>
          <dd className="break-words text-foreground/85">{item.measureLabel}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">Baseline</dt>
          <dd className="break-words text-foreground/85">
            {formatMeasureValue(item.measure, item.baseline.value)}
            {" · "}
            {windowLabel(item.baseline.window)}
            {" · "}
            <span className="font-mono text-[11px] text-muted-foreground">{item.baseline.source}</span>
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">Current value</dt>
          <dd className="break-words text-foreground/85">
            {formatMeasureValue(item.measure, item.currentValue)}
            <span className="ml-1.5 text-muted-foreground">· done when {item.doneWhen}</span>
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">Demand / urgency</dt>
          <dd className="break-words text-foreground/85">
            <span title={item.demand.label === "estimate" ? "Estimated from stored keyword volume; no Search Console data" : undefined}>
              demand {demandText(item)}
            </span>
            <span className="ml-1.5 text-muted-foreground">· click loss {item.urgency}</span>
          </dd>
        </div>
      </dl>

      <p className="mt-1.5 break-all font-mono text-[10px] text-muted-foreground">{item.key}</p>
      {item.decidedBy ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {item.status === "accepted" ? "Accepted" : item.status === "dismissed" ? "Dismissed" : "Decided"} by {item.decidedBy}
          {item.decidedAt ? ` · ${item.decidedAt.slice(0, 10)}` : ""}
        </p>
      ) : null}
      {item.id ? (
        <PlanItemDecisionBar siteId={siteId} itemId={item.id} status={item.status} keyName={item.key} />
      ) : null}
    </li>
  );
}

export function PlanSection({ siteId, plan }: { siteId: string; plan: PlanReadResult }) {
  return (
    <section aria-labelledby="plan-heading" className="panel mb-6 px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="plan-heading" className="font-heading text-lg font-semibold text-foreground">
          Plan
        </h2>
        {!plan.reason ? (
          <p className="text-xs text-muted-foreground">
            {plan.plan.length} in plan · {plan.outside.length} outside
          </p>
        ) : null}
      </div>

      {plan.reason ? (
        <p role="status" className="mt-2 break-words text-sm text-muted-foreground">
          {plan.reason}
        </p>
      ) : (
        <>
          <p className="mt-1 break-words text-xs text-muted-foreground">
            Holes between a segment and a working path from search to the offer to the action, in plan order.
            Accepting records the decision only; it creates no task.
          </p>
          <p className="mt-1 break-words text-xs text-muted-foreground">
            Link coverage: {plan.linkCoverage.pagesWithSegments} pages with segments ·{" "}
            {plan.linkCoverage.complete} complete · {plan.linkCoverage.linksNotStored} links not stored ·{" "}
            {plan.linkCoverage.linksOutsideCrawl} links to pages outside the crawl
          </p>

          {plan.plan.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">No holes in the plan for the current story map.</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {plan.plan.map((item) => (
                <ItemCard key={item.key} item={item} siteId={siteId} />
              ))}
            </ul>
          )}

          {plan.outside.length > 0 ? (
            <details className="mt-4">
              <summary className="cursor-pointer text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
                Outside the plan · {plan.outside.length}
              </summary>
              <ul className="mt-2 space-y-2">
                {plan.outside.map((item) => (
                  <ItemCard key={item.key} item={item} siteId={siteId} outside />
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </section>
  );
}
