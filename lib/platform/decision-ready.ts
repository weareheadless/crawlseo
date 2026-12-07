/**
 * Whether a customer can act on a row today.
 *
 * This is a contract check, not a judgement: it asks whether the fields a prompt needs are
 * present, not whether the opportunity is a good idea. The model decided the action and the
 * measure; code only checks that both exist and that the row has a page to change.
 */
export function decisionReady(row: {
  status: string;
  pageUrl: string | null;
  newPage: boolean | null;
  action: string | null;
  successMeasure: string | null;
}): boolean {
  const actionable = row.status === "detected" || row.status === "accepted";
  const hasPage = Boolean(row.pageUrl) || row.newPage === true;
  return actionable && hasPage && Boolean(row.action?.trim()) && Boolean(row.successMeasure?.trim());
}
