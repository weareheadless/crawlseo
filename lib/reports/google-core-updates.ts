/**
 * Google core updates, as one shared list.
 *
 * The monthly pack lays these dates over the trend so a fall can be read against
 * the update it happened in. It is a fact about Google, identical for every
 * tenant, so it lives in code rather than in tenant configuration or a model
 * prompt: a model asked for "core update dates" will invent a plausible one.
 *
 * Source: Google Search Status Dashboard (status.search.google.com), read
 * 2026-12-20. A pre-announced but unreleased update is not listed: the pack must
 * never claim a fall happened in an update that had not shipped by the cutoff.
 */
export type GoogleCoreUpdate = {
  name: string;
  /** First day Google began rolling the update out (UTC date). */
  startDate: string;
  /** Last day of the rollout (UTC date), inclusive. */
  endDate: string;
};

export const GOOGLE_CORE_UPDATES: GoogleCoreUpdate[] = [
  { name: "March 2026 core update", startDate: "2026-03-27", endDate: "2026-04-08" },
  { name: "May 2026 core update", startDate: "2026-05-21", endDate: "2026-06-02" },
  { name: "November 2026 core update", startDate: "2026-11-10", endDate: "2026-11-24" },
];

/** Core updates whose rollout overlaps the given day (UTC). */
export function coreUpdatesOn(day: string): GoogleCoreUpdate[] {
  const date = day.slice(0, 10);
  return GOOGLE_CORE_UPDATES.filter((update) => date >= update.startDate && date <= update.endDate);
}

/**
 * The updates that touched a calendar month, and whether the rollout covered the
 * whole month. A month an update ended in is "touched", not "covered": the fall
 * after a rollout is a different question from the fall during it.
 */
export function coreUpdatesInMonth(month: string): Array<GoogleCoreUpdate & { whole_month: boolean }> {
  const first = `${month}-01`;
  const [year, monthNumber] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const last = `${month}-${String(lastDay).padStart(2, "0")}`;
  return GOOGLE_CORE_UPDATES.filter((update) => update.startDate <= last && update.endDate >= first).map(
    (update) => ({ ...update, whole_month: update.startDate <= first && update.endDate >= last })
  );
}
