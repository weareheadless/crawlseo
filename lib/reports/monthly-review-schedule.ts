/**
 * When the monthly site review runs and what period it covers.
 *
 * The review is a calendar-month stage: on or after the 2nd of the site's local
 * month it reviews the previous calendar month, whose cutoff is the last day of
 * that month at 23:59:59.999 UTC. The 2nd leaves room for the month's data to
 * settle and for the daily crawl/research stages to run first; the month key is
 * the cycle month so a site gets one review per calendar month.
 */
import { localDate } from "@/lib/research/schedule";

export const MONTHLY_REVIEW_EARLIEST_DAY = 2;

/**
 * The first month the schedule reviews. Turning the stage on must not backfill
 * months before it for every site at once; the first scheduled run is
 * 2027-01-02, reviewing December 2026.
 */
export const MONTHLY_REVIEW_FIRST_MONTH = "2026-12";

export type MonthlyReviewWindow = {
  /** The calendar month the cycle is running in (YYYY-MM), in the site's timezone. */
  cycleMonth: string;
  /** The calendar month being reviewed (the previous month, YYYY-MM), in the site's timezone. */
  reviewedMonth: string;
  /** First instant of the reviewed month (UTC). */
  reviewedMonthStart: Date;
  /** Last instant of the reviewed month (UTC): the review's cutoff. */
  cutoff: Date;
  /** Local calendar date in the site's timezone, YYYY-MM-DD. */
  localDate: string;
  /** True on or after the 2nd local day of the cycle month. */
  eligible: boolean;
};

function monthLabel(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function monthlyReviewWindow(now: Date, timeZone: string): MonthlyReviewWindow {
  const local = localDate(now, timeZone);
  const cycleMonth = monthLabel(local.year, local.month);
  const cutoff = new Date(Date.UTC(local.year, local.month - 1, 0, 23, 59, 59, 999));
  const previous = new Date(Date.UTC(local.year, local.month - 2, 1));
  const reviewedMonth = monthLabel(previous.getUTCFullYear(), previous.getUTCMonth() + 1);
  const reviewedMonthStart = new Date(Date.UTC(previous.getUTCFullYear(), previous.getUTCMonth(), 1));
  return {
    cycleMonth,
    reviewedMonth,
    reviewedMonthStart,
    cutoff,
    localDate: `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`,
    eligible: local.day >= MONTHLY_REVIEW_EARLIEST_DAY,
  };
}

/** Idempotency key for the stage's job row; the retry is a second bounded key. */
export function monthlyReviewJobKey(cycleMonth: string): string {
  return `cycle:${cycleMonth}:monthly-review`;
}
