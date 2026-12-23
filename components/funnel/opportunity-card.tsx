import Link from "next/link";

import type { OpportunityRow } from "@/lib/funnel/views";
import { OPPORTUNITY_LABELS } from "@/lib/funnel/labels";
import { laneLabel } from "@/lib/funnel/proposal";
import { READINESS_LABELS } from "@/lib/funnel/decision";
import {
  CompletenessChip,
  DimensionChip,
  EvidenceClassBadge,
  ScoreBadge,
  StatusChip,
  relativeTime,
} from "@/components/funnel/badges";
import { WorkAdvicePanel } from "@/components/funnel/work-advice-panel";
import { cn } from "@/lib/utils";

/**
 * One opportunity as the board shows it.
 *
 * It lives here rather than inside the opportunities page because the monthly
 * review board renders the same row under its initiative (§3). One card, one
 * component: two copies would drift, and the reason line, score and evidence
 * class have to read identically wherever the card appears.
 */
export function OpportunityCard({ siteId, row }: { siteId: string; row: OpportunityRow }) {
  const label = OPPORTUNITY_LABELS[row.type];
  return (
    <div>
    <Link
      href={`/sites/${siteId}/opportunities/${row.id}`}
      className="panel group block px-4 py-3 transition hover:border-primary/40"
    >
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11px] font-semibold text-primary">{label.code}</span>
            <h3 className="font-heading text-base font-semibold text-foreground group-hover:text-primary">{row.title}</h3>
            <StatusChip status={row.status} />
            <span className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-foreground">
              {laneLabel(row.lane)}
            </span>
            {row.detectedBy === "phase3:topic-map" && (
              <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
                new proposal
              </span>
            )}
            {row.readiness && (
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px]",
                  row.readiness === "actionable" && "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
                  row.readiness === "needs_investigation" && "border-amber-500/30 bg-amber-500/10 text-amber-300",
                  row.readiness === "research_backlog" && "border-sky-500/30 bg-sky-500/10 text-sky-300",
                  row.readiness === "no_action" && "border-border bg-background/60 text-muted-foreground",
                  row.readiness === "rejected" && "border-red-500/30 bg-red-500/10 text-red-300"
                )}
                title={READINESS_LABELS[row.readiness as keyof typeof READINESS_LABELS]?.hint}
              >
                {READINESS_LABELS[row.readiness as keyof typeof READINESS_LABELS]?.label ?? row.readiness}
              </span>
            )}
            {row.measurement === "unquantified" && (
              <span className="text-[11px] text-muted-foreground">impact not quantified</span>
            )}
            {row.story?.label && (
              <span
                className="rounded-full border border-border bg-background/60 px-2 py-0.5 text-[11px] text-muted-foreground"
                title="Story label — information only, never a gate"
              >
                story: {row.story.label}
              </span>
            )}
          </div>

          {row.proposal && (
            <p className="mt-1.5 text-xs text-muted-foreground">
              Target: {row.proposal.target.url ?? (row.proposal.target.newAsset ? "new asset" : "no page")}
              {row.proposal.target.section ? ` · ${row.proposal.target.section}` : ""}
            </p>
          )}

          {/* The reason. Always visible, never behind a click. */}
          <p className="mt-1.5 text-sm text-foreground/85">
            {row.reason ? (
              <>
                <span className="text-muted-foreground">Because </span>
                {row.reason}
              </>
            ) : (
              <span className="text-[var(--a-warning-700)]">No supporting evidence recorded</span>
            )}
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <DimensionChip dimension={row.dimension} />
            <CompletenessChip completeness={row.completeness} />
            {row.clusterSlug && <span className="text-[11px] text-muted-foreground">cluster · {row.clusterSlug}</span>}
            <span className="text-[11px] text-muted-foreground">
              {row.evidenceCount} evidence {row.evidenceCount === 1 ? "record" : "records"} · detected {relativeTime(row.firstDetectedAt)}
            </span>
          </div>
        </div>

        <div className="shrink-0 text-right">
          <ScoreBadge score={row.score} />
          {/* D1: the board is ordered by evidence class before score, so the class sits
              beside the number. Without it the order looks arbitrary. */}
          <div className="mt-1 flex flex-col items-end gap-1">
            <EvidenceClassBadge evidenceClass={row.evidenceClass} />
            {/* D3: a candidate's demand is market size, not reach. Without this label the
                number beside it reads as an expected return. */}
            {row.demandResolution === "candidate" && (
              <span
                className="text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground"
                title="Market size, not measured reach: no page exists and no SERP has been bought for this topic. One SERP resolves it."
              >
                candidate
              </span>
            )}
          </div>
          {/* CMP-012: a score whose winnability was never looked at is not a fair fight.
              Measured 2026-11-24: `pageStrength` and `serpCompetition` were the literal
              0.5 on all 145 live rows, and the board gave no way to notice. */}
          {row.winnability.lowConfidence && (
            <p
              className="mt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[var(--a-warning-700)]"
              title="Nothing about this row's SERP has been measured: no difficulty, no referring-domain comparison and no crawled target page"
            >
              {`0/${row.winnability.measurable} winnability`}
            </p>
          )}
          {!row.winnability.lowConfidence && row.winnability.measured < row.winnability.measurable && (
            <p
              className="mt-1 text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
              title="Some winnability inputs are measured; the rest are not, and are never substituted with a default"
            >
              {`${row.winnability.measured}/${row.winnability.measurable} winnability`}
            </p>
          )}
          {/* CMP-011: a priority with unmeasured demand must say so. Showing a
              score without this is handing an SEO a fake ranking. */}
          {row.measurement === "unquantified" ? (
            <p
              className="mt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[var(--a-warning-700)]"
              title="No first-party impressions and no provider volume: the demand behind this score is unmeasured"
            >
              unmeasured
            </p>
          ) : row.measurement === "observed_baseline" ? (
            <p
              className="mt-1 text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
              title="Demand comes from impressions this site already earned, not from purchased volume"
            >
              reach
            </p>
          ) : null}
        </div>
      </div>
    </Link>
    {row.advice && row.advice.length > 0 ? (
      <div className="mt-1.5">
        <WorkAdvicePanel siteId={siteId} advice={row.advice} />
      </div>
    ) : null}
    </div>
  );
}
