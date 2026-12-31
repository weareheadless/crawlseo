import { z } from "zod";
import { db } from "@/lib/db";
import { noStore } from "./internal-auth";
import { readMarketingScope } from "./marketing-strategy";

const day = 86_400_000;
const span = 28;
const query = z.object({
  url: z.string().max(2048).url().regex(/^https?:\/\//),
  verified: z.string().datetime(),
}).strict();

// GSC labels dates in Pacific time. Exclude the day of the readback.
export function pageWindows(verified: string, now: Date) {
  const label = (d: Date) => new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
  const anchor = Date.parse(label(new Date(verified)));
  const date = (offset: number) => new Date(anchor + offset * day).toISOString().slice(0, 10);
  return { before: { start: date(-span), end: date(-1) }, after: { start: date(1), end: date(span) },
    mature: label(now) > date(span) };
}

export function pagePeriod(window: { start: string; end: string },
  rows: { date: Date; clicks: number; impressions: number }[]) {
  const days = rows.filter(r => {
    const date = r.date.toISOString().slice(0, 10);
    return date >= window.start && date <= window.end;
  });
  const full = days.length === span && new Set(days.map(r => r.date.toISOString().slice(0, 10))).size === span;
  return { ...window, days: days.length,
    clicks: full ? days.reduce((n, r) => n + r.clicks, 0) : null,
    impressions: full ? days.reduce((n, r) => n + r.impressions, 0) : null };
}

export async function readPageImpact(req: Request, project: string) {
  const url = new URL(req.url);
  const params = url.searchParams;
  const input = query.safeParse({ url: params.get("url"), verified: params.get("verified") });
  if (!input.success || params.getAll("url").length !== 1 || params.getAll("verified").length !== 1 ||
    Date.parse(input.data.verified) > Date.now()) return noStore({ error: "Invalid measurement window" }, 400);
  params.delete("url");
  params.delete("verified");
  const { before, after, mature } = pageWindows(input.data.verified, new Date());
  return readMarketingScope(new Request(url, { method: req.method, headers: req.headers }), project, async scope => {
    const rows = await db.page.findMany({ where: {
      siteId: scope.site, url: input.data.url,
      date: { gte: new Date(before.start), lt: new Date(Date.parse(after.end) + day) },
    }, select: { date: true, clicks: true, impressions: true } });
    return { scope, ...input.data, before: pagePeriod(before, rows), after: pagePeriod(after, rows), mature };
  });
}
