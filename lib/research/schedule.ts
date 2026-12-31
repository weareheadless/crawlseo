import type { Prisma } from "@prisma/client";
import type { ResearchCadence } from "@/lib/research/policy";

export type LocalDate = { year: number; month: number; day: number };

export function localDate(date: Date, timeZone: string): LocalDate {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  if (![year, month, day].every(Number.isInteger)) throw new Error("Research schedule date could not be read");
  return { year, month, day };
}

function localMidnightUtc(date: LocalDate, timeZone: string): Date {
  const target = Date.UTC(date.year, date.month - 1, date.day);
  let guess = target;
  const format = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" });
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = Object.fromEntries(format.formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second));
    guess += target - represented;
  }
  return new Date(guess);
}

function plusDays(date: LocalDate, days: number): LocalDate {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

function formatDate(date: LocalDate): string {
  return `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

export function researchCadenceWindow(cadence: ResearchCadence, now: Date, timeZone: string) {
  const current = localDate(now, timeZone);
  let start: LocalDate;
  let end: LocalDate;
  if (cadence === "daily") {
    start = current;
    end = plusDays(start, 1);
  } else if (cadence === "weekly") {
    const weekday = new Date(Date.UTC(current.year, current.month - 1, current.day)).getUTCDay();
    const daysSinceMonday = (weekday + 6) % 7;
    start = plusDays(current, -daysSinceMonday);
    end = plusDays(start, 7);
  } else if (cadence === "monthly") {
    start = { year: current.year, month: current.month, day: 1 };
    end = current.month === 12 ? { year: current.year + 1, month: 1, day: 1 }
      : { year: current.year, month: current.month + 1, day: 1 };
  } else {
    throw new Error("Manual research cadence has no scheduled window");
  }
  return { key: `${cadence}:${formatDate(start)}`, start: localMidnightUtc(start, timeZone), end: localMidnightUtc(end, timeZone) };
}

export function researchMonthBounds(now: Date, timeZone: string) {
  const { start, end } = researchCadenceWindow("monthly", now, timeZone);
  return { start, end };
}

// Only ordinary research tasks occupy these slots. The same table also holds
// derived reports, provider receipts and article lookups with separate limits.
export function researchTaskBudgetWhere(
  siteId: string, projectId: string | null, createdAt: Date, timeZone: string, throughRunId?: string,
): Prisma.ResearchRunWhereInput {
  const { start, end } = researchMonthBounds(createdAt, timeZone);
  return {
    projectId, siteId, promptVersion: "research-v1", kind: { in: ["MARKET", "MIXED", "SEO"] },
    createdAt: { gte: start, lt: end },
    // Dispatch checks this run's position, including itself. A later request
    // cannot displace a previously admitted task, even in a legacy backlog.
    ...(throughRunId && { OR: [
      { createdAt: { lt: createdAt } },
      { createdAt, id: { lte: throughRunId } },
    ] }),
  };
}

/**
 * The idempotency key of one site's monthly evidence bundle.
 *
 * It lives beside the other period keys so the scheduler and the bundle agree on
 * identity without the scheduler importing the paid collection module.
 */
export function bundleKey(siteId: string, month: string): string {
  return `monthly:${siteId}:${month}:bundle`;
}

/** Older receipts predate domain recording. Any recorded domain must agree. */
export function matchesBundleDomain(run: { report: unknown; brief: unknown }, domain: string): boolean {
  const report = run.report as { bundle?: { domain?: unknown } } | null;
  const brief = run.brief as { domain?: unknown } | null;
  return [report?.bundle?.domain, brief?.domain].every((value) => value === undefined || value === domain);
}
