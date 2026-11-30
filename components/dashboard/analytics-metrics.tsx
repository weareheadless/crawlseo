import { cn } from "@/lib/utils";
import type { Ga4SiteMetrics } from "@/lib/analytics/ga4-dashboard";

/** Percent from a nullable delta, without pretending a missing base is 0%. */
export function formatAnalyticsDelta(value: number | null, suffix = "%"): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (Math.abs(value) < 0.05) return `0${suffix}`;
  // A new property going from a couple of sessions to hundreds is a real jump
  // but "+4971%" reads as broken. Above 10x, report the multiple instead.
  if (suffix === "%" && Math.abs(value) >= 900) {
    const multiple = (100 + value) / 100;
    return `×${multiple >= 100 ? Math.round(multiple) : multiple.toFixed(0)}`;
  }
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}${suffix}`;
}

export function formatAnalyticsRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${(value * 100).toFixed(1)}%`;
}

export function formatAnalyticsCount(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return value.toLocaleString();
}

export function analyticsGoodwill(value: number | null, invert = false): boolean | undefined {
  if (value === null || !Number.isFinite(value) || Math.abs(value) < 0.05) return undefined;
  return invert ? value < 0 : value > 0;
}

export function AnalyticsStat({
  label,
  value,
  delta,
  deltaInvert = false,
  hint,
  compact = false,
}: {
  label: string;
  value: string;
  delta?: string;
  deltaInvert?: boolean;
  hint?: string;
  compact?: boolean;
}) {
  const positive = delta === undefined
    ? undefined
    : analyticsGoodwill(Number(delta.replace(/[^0-9.-]/g, "")), deltaInvert);

  return (
    <div
      className={cn(
        "rounded-lg border border-border/60 bg-panel/80",
        compact ? "px-3 py-2" : "px-4 py-3"
      )}
    >
      <p className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </p>
      <div className="mt-1 flex items-baseline justify-between gap-2">
        <p
          className={cn(
            "font-data font-semibold text-foreground",
            compact ? "text-base" : "font-heading text-xl"
          )}
        >
          {value}
        </p>
        {delta !== undefined && (
          <span
            className={cn(
              "font-data text-[11px] font-medium",
              positive === undefined && "text-muted-foreground",
              positive === true && "text-signal",
              positive === false && "text-danger"
            )}
          >
            {delta}
          </span>
        )}
      </div>
      {hint && <p className="mt-0.5 truncate text-[10px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * One honest line about what the GA4 figures cover and whether they are old.
 * Kept in the same file as the cards so a page cannot show the numbers without
 * the caveat.
 */
export function analyticsSourceNote(metrics: Ga4SiteMetrics): { tone: "neutral" | "warning" | "error"; text: string } {
  if (metrics.status === "missing") {
    return { tone: "neutral", text: "No GA4 property is connected to this site." };
  }
  if (metrics.status === "invalid") {
    return { tone: "error", text: "The saved GA4 snapshot could not be read." };
  }
  const parts: string[] = [];
  if (metrics.mode === "daily" && metrics.window) {
    const { current, complete, requestedDays } = metrics.window;
    if (!complete) {
      parts.push(`${current.days} of ${requestedDays} requested days (history starts ${current.startDate})`);
    } else {
      parts.push(`${current.days} days of saved rows`);
    }
    if (current.recordedDays < current.days) {
      // Not a gap in the data: GA4 omits days with no activity.
      parts.push(`${current.days - current.recordedDays} with no activity`);
    }
    if (!metrics.window.previous) {
      parts.push("no comparable previous window");
    }
  } else if (metrics.mode === "weekly" && metrics.coverage) {
    parts.push(
      `weekly totals for ${metrics.coverage.startDate} → ${metrics.coverage.endDate}; no daily history in this snapshot`
    );
  }
  if (metrics.capturedAt) {
    const captured = new Date(metrics.capturedAt).toISOString().slice(0, 10);
    parts.push(`captured ${captured}`);
  }
  if (metrics.sync?.errorCode) parts.push(`last sync failed (${metrics.sync.errorCode})`);
  if (metrics.stale) parts.push("stale — GA4 has not reported in over a week");
  return {
    tone: metrics.stale || metrics.sync?.errorCode ? "warning" : "neutral",
    text: parts.join(" · "),
  };
}
