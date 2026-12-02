"use client";

import { useMemo, useState } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

export type VitalsTrendPoint = {
  date: string;
  url: string;
  perfScore: number | null;
  lcp: number | null;
  cls: number | null;
  ttfb: number | null;
};

type Metric = "perfScore" | "lcp" | "cls" | "ttfb";

const METRICS: Array<{ key: Metric; label: string; unit: string; good: number; warning: number }> = [
  { key: "perfScore", label: "Performance score", unit: "", good: 90, warning: 50 },
  { key: "lcp", label: "LCP", unit: "s", good: 2.5, warning: 4 },
  { key: "cls", label: "CLS", unit: "", good: 0.1, warning: 0.25 },
  { key: "ttfb", label: "TTFB", unit: "s", good: 0.8, warning: 1.8 },
];

const COLORS = ["#A78BFA", "#34D399", "#60A5FA", "#FBBF24", "#F87171", "#22D3EE"];

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/" ? parsed.hostname : parsed.pathname.replace(/\/$/, "");
  } catch {
    return url;
  }
}

function dayOf(date: string): string {
  return date.slice(0, 10);
}

function formatDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function formatValue(metric: Metric, value: number): string {
  if (metric === "perfScore") return String(Math.round(value));
  if (metric === "cls") return value.toFixed(3);
  return `${value.toFixed(2)}s`;
}

/**
 * Performance over time, one line per tested URL.
 *
 * A single point per URL per day: a manual re-run on the same day replaces the
 * earlier value instead of drawing a vertical zig-zag. The URLs are the pages
 * the vitals sync actually tests, so the legend names the page, not a run.
 */
export function VitalsTrendChart({ points }: { points: VitalsTrendPoint[] }) {
  const [metric, setMetric] = useState<Metric>("perfScore");

  const { data, urls } = useMemo(() => {
    const byDay = new Map<string, Record<string, number | string>>();
    const urlSet = new Set<string>();
    for (const point of points) {
      const value = point[metric];
      if (value == null || !Number.isFinite(value)) continue;
      const day = dayOf(point.date);
      const row = byDay.get(day) ?? { date: day };
      row[point.url] = value;
      byDay.set(day, row);
      urlSet.add(point.url);
    }
    return {
      data: [...byDay.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))),
      urls: [...urlSet].slice(0, COLORS.length),
    };
  }, [points, metric]);

  if (data.length < 2) {
    return (
      <div className="panel flex h-64 flex-col items-center justify-center gap-2 p-5">
        <p className="font-heading text-atom-subheader font-medium text-foreground">
          The trend needs a second run
        </p>
        <p className="text-atom-body text-muted-foreground">
          The first speed test is stored. Run another (or wait for the daily check) and the
          evolution appears here.
        </p>
      </div>
    );
  }

  const axis = "#71717A";
  const grid = "rgba(255,255,255,0.06)";

  return (
    <div className="panel p-5 sm:p-6">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="font-heading text-atom-subheader font-semibold text-foreground">
            Speed over time
          </h3>
          <p className="text-atom-caption text-muted-foreground">
            Mobile PageSpeed Insights · one point per page per day
          </p>
        </div>
        <label className="flex items-center gap-2 text-atom-caption text-muted-foreground">
          Metric
          <select
            className="rounded-md border border-border/60 bg-background px-2 py-1 text-atom-caption text-foreground"
            value={metric}
            onChange={(event) => setMetric(event.target.value as Metric)}
          >
            {METRICS.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <ResponsiveContainer width="100%" height={300}>
        <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid stroke={grid} strokeDasharray="4 6" vertical={false} />
          <XAxis
            dataKey="date"
            tickFormatter={formatDate}
            tick={{ fill: axis, fontSize: 11 }}
            axisLine={false}
            tickLine={false}
            minTickGap={24}
          />
          <YAxis
            tick={{ fill: axis, fontSize: 11 }}
            axisLine={false}
            tickLine={false}
            width={44}
            domain={metric === "perfScore" ? [0, 100] : ["auto", "auto"]}
            tickFormatter={(value) => formatValue(metric, Number(value))}
          />
          <Tooltip
            contentStyle={{
              background: "#18181B",
              border: "1px solid rgba(255,255,255,0.08)",
              borderRadius: 8,
              fontSize: 12,
            }}
            labelFormatter={(value) => formatDate(String(value))}
            formatter={(value, name) => [formatValue(metric, Number(value)), shortUrl(String(name))]}
          />
          <Legend
            formatter={(value) => shortUrl(String(value))}
            wrapperStyle={{ fontSize: 11, color: axis, paddingTop: 8 }}
          />
          {urls.map((url, index) => (
            <Line
              key={url}
              type="monotone"
              dataKey={url}
              name={url}
              stroke={COLORS[index % COLORS.length]}
              strokeWidth={2}
              dot={{ r: 2 }}
              connectNulls
            />
          ))}
        </LineChart>
      </ResponsiveContainer>

      <p className="mt-3 text-atom-caption text-muted-foreground">
        Good thresholds: performance score ≥ 90, LCP &lt; 2.5s, CLS &lt; 0.1, TTFB &lt; 0.8s.
      </p>
    </div>
  );
}
