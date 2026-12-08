"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { Ga4DailyPoint } from "@/lib/analytics/ga4-dashboard";

function formatAxisDate(value: string) {
  const d = new Date(`${value}T00:00:00Z`);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function AnalyticsTrafficChart({
  series,
  label,
}: {
  series: Ga4DailyPoint[];
  label: string;
}) {
  if (series.length === 0) {
    return (
      <div className="panel flex h-64 items-center justify-center">
        <p className="text-atom-body text-muted-foreground">No saved Analytics days in this window.</p>
      </div>
    );
  }

  const sessions = "#60A5FA";
  const views = "#34D399";
  const axis = "#71717A";
  const grid = "rgba(255,255,255,0.06)";

  return (
    <div className="panel p-5 sm:p-6">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="font-heading text-atom-subheader font-semibold text-foreground">
            On-site traffic
          </h3>
          <p className="text-atom-caption text-muted-foreground">
            GA4 sessions & page views · {label}
          </p>
        </div>
        <div className="flex gap-4 text-atom-caption">
          <span className="inline-flex items-center gap-2 text-muted-foreground">
            <span className="size-2 rounded-full" style={{ background: sessions }} /> Sessions
          </span>
          <span className="inline-flex items-center gap-2 text-muted-foreground">
            <span className="size-2 rounded-full" style={{ background: views }} /> Page views
          </span>
        </div>
      </div>

      <ResponsiveContainer width="100%" height={260}>
        <AreaChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="ga4SessionsFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={sessions} stopOpacity={0.28} />
              <stop offset="100%" stopColor={sessions} stopOpacity={0} />
            </linearGradient>
            <linearGradient id="ga4ViewsFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={views} stopOpacity={0.16} />
              <stop offset="100%" stopColor={views} stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke={grid} strokeDasharray="4 6" vertical={false} />
          <XAxis
            dataKey="date"
            tickFormatter={formatAxisDate}
            tick={{ fill: axis, fontSize: 11 }}
            axisLine={false}
            tickLine={false}
            minTickGap={28}
          />
          <YAxis tick={{ fill: axis, fontSize: 11 }} axisLine={false} tickLine={false} width={40} />
          <Tooltip
            contentStyle={{
              background: "#161618",
              border: "1px solid rgba(255,255,255,0.08)",
              borderRadius: 14,
              fontSize: 12,
              boxShadow: "0 16px 40px rgba(0,0,0,0.55)",
              color: "#F4F4F5",
            }}
            labelFormatter={(value) => formatAxisDate(String(value))}
            formatter={(value, name) => [
              typeof value === "number" ? value.toLocaleString() : value,
              name === "sessions" ? "Sessions" : "Page views",
            ]}
          />
          <Area
            type="monotone"
            dataKey="screenPageViews"
            stroke={views}
            fill="url(#ga4ViewsFill)"
            strokeWidth={2}
            isAnimationActive={false}
          />
          <Area
            type="monotone"
            dataKey="sessions"
            stroke={sessions}
            fill="url(#ga4SessionsFill)"
            strokeWidth={2}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
