"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { db } from "@/lib/db";
import { getUserIdFromCookies } from "@/lib/session-helper";
import { requireSiteAccess } from "@/lib/site/require-access";
import { refreshFunnelForSite } from "@/lib/funnel/backfill";
import { recordAgentPreparation, confirmHumanStep } from "@/lib/funnel/join";
import { acceptOpportunityForSite } from "@/lib/funnel/accept";
import { decideOpportunity } from "@/lib/funnel/opportunity";
import {
  acceptMonthlyInitiativeForSite,
  decideMonthlyInitiativeForSite,
  type MonthlyInitiativeAcceptResult,
} from "@/lib/funnel/monthly-initiative-accept";
import { decideMonthlyWorkAdvice } from "@/lib/reports/monthly-work-advice";
import { prepareOpportunityWithAgent } from "@/lib/agent-tasks/opportunity-task";
import { decidePlanItem } from "@/lib/plan/decide";


/**
 * Funnel actions. Detection is automatic; these are the human decisions the
 * spec reserves for a person (docs/SPEC.md, "From acceptance to outcome"):
 * refresh evidence, accept/park an opportunity, and confirm execution steps.
 * None of them spends money or calls a paid provider.
 */

export async function refreshFunnelAction(siteId: string) {
  await requireSiteAccess(siteId);
  await refreshFunnelForSite(db as never, siteId, { detectedBy: "funnel-refresh" });
  revalidatePath(`/sites/${siteId}/opportunities`);
  revalidatePath(`/sites/${siteId}`);
  revalidatePath(`/sites/${siteId}/demand`);
  revalidatePath(`/sites/${siteId}/evidence`);
}

export async function decideOpportunityAction(
  siteId: string,
  opportunityId: string,
  decision: "accepted" | "parked" | "rejected",
  reason?: string
) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  const site = await requireSiteAccess(siteId);
  const opportunity = await db.opportunity.findFirst({ where: { id: opportunityId, projectId: site.projectId } });
  if (!opportunity) throw new Error("Opportunity does not belong to this site's project");
  if (decision === "accepted") throw new Error("Accept this opportunity through the task-creation gate");
  if (!["detected", "parked"].includes(opportunity.status)) throw new Error("Active work cannot be parked or rejected");
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const decidedBy = user?.name || user?.email || userId;
  await decideOpportunity(db, opportunityId, decision, decidedBy, reason,
    { projectId: site.projectId, expectedUpdatedAt: opportunity.updatedAt });
  revalidatePath(`/sites/${siteId}/opportunities`);
  revalidatePath(`/sites/${siteId}/opportunities/${opportunityId}`);
  revalidatePath(`/sites/${siteId}/work`);
}

/** The single task-creation gate: a task exists only by accepting an opportunity. */
export async function acceptOpportunityAction(
  siteId: string,
  opportunityId: string,
  expectedDecisionId?: string | null
) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  await requireSiteAccess(siteId);
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const executor = user?.name || user?.email || userId;
  const taskId = await acceptOpportunityForSite(db as never, {
    siteId,
    opportunityId,
    assignedTo: executor,
    expectedDecisionId: expectedDecisionId ?? null,
  });
  revalidatePath(`/sites/${siteId}/opportunities/${opportunityId}`);
  revalidatePath(`/sites/${siteId}/work`);
  redirect(`/sites/${siteId}/opportunities/${opportunityId}?task=${taskId}`);
}

/**
 * Accept a monthly initiative: its cards, and one task for the whole outcome.
 *
 * The decision is the owner's, so it records who made it. It does not throw
 * when the agent task cannot be created — the decision and the cards are saved
 * either way, and a site whose work is managed elsewhere says so in the result.
 */
export async function acceptMonthlyInitiativeAction(
  siteId: string,
  initiativeId: string,
): Promise<MonthlyInitiativeAcceptResult> {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  await requireSiteAccess(siteId);
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const decidedBy = user?.name || user?.email || userId;
  const result = await acceptMonthlyInitiativeForSite(db as never, { siteId, initiativeId, decidedBy });
  revalidatePath(`/sites/${siteId}/opportunities`);
  revalidatePath(`/sites/${siteId}/work`);
  return result;
}

/**
 * Park or reject an initiative. This decides the proposal only: the cards the
 * review attached keep their own state and stay on the board.
 */
export async function decideMonthlyInitiativeAction(
  siteId: string,
  initiativeId: string,
  decision: "parked" | "rejected",
  reason?: string,
) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  await requireSiteAccess(siteId);
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const decidedBy = user?.name || user?.email || userId;
  await decideMonthlyInitiativeForSite(db, { siteId, initiativeId, decision, decidedBy, reason });
  revalidatePath(`/sites/${siteId}/opportunities`);
}

/**
 * Accept or dismiss a monthly analyst proposal about owner-accepted work.
 * Saving a review never applies advice; this explicit owner decision does.
 */
export async function decideWorkAdviceAction(
  siteId: string,
  adviceId: string,
  decision: "accepted" | "dismissed",
): Promise<{ ok: true; message: string }> {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  await requireSiteAccess(siteId);
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const decidedBy = user?.name || user?.email || userId;
  const advice = await decideMonthlyWorkAdvice(db as never, {
    siteId,
    adviceId,
    decision,
    decidedBy,
  });
  revalidatePath(`/sites/${siteId}/opportunities`);
  revalidatePath(`/sites/${siteId}/work`);
  return {
    ok: true,
    message:
      decision === "accepted"
        ? advice.action === "change"
          ? "Advice accepted. The work itself is unchanged until you edit it."
          : "Advice accepted. The work was stopped."
        : "Advice dismissed. The work is unchanged.",
  };
}

/**
 * Turn an accepted opportunity into a page or article task the agent can
 * prepare. The funnel task stays the human's record; this creates the action
 * and agent task that actually deliver.
 *
 * An article needs a draft written first, which can take a minute. The result
 * is returned instead of thrown so a failure shows as a message on the page
 * the person is reading, not as an error screen that replaces it.
 */
export async function prepareOpportunityWithAgentAction(
  siteId: string,
  opportunityId: string,
): Promise<{ ok: true; taskId: string } | { ok: false; error: string }> {
  await requireSiteAccess(siteId);
  try {
    const task = await prepareOpportunityWithAgent(opportunityId, siteId);
    revalidatePath(`/sites/${siteId}/opportunities/${opportunityId}`);
    revalidatePath(`/sites/${siteId}/work`);
    return { ok: true, taskId: task.id };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && error.message
        ? error.message
        : "The agent could not prepare this task. Try again.",
    };
  }
}

export async function confirmTaskStepAction(
  siteId: string,
  opportunityId: string,
  taskId: string,
  status: "in_progress" | "delivered" | "verified_outcome"
) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  const site = await requireSiteAccess(siteId);
  await confirmHumanStep(db, taskId, { status, confirmedBy: userId,
    expectedProjectId: site.projectId, opportunityId });
  revalidatePath(`/sites/${siteId}/opportunities/${opportunityId}`);
  revalidatePath(`/sites/${siteId}/work`);
}

export async function attachAgentPlanAction(siteId: string, opportunityId: string, taskId: string) {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  const site = await requireSiteAccess(siteId);
  const task = await db.task.findFirst({ where: { id: taskId, opportunityId, opportunity: { projectId: site.projectId } } });
  if (!task) throw new Error("Task does not belong to this site's opportunity");
  await recordAgentPreparation(db as never, taskId, {
    agentId: "crawlseo-agent",
    plan: { note: "Plan drafted by the funnel agent; awaiting human confirmation.", draftedAt: new Date().toISOString() },
  });
  revalidatePath(`/sites/${siteId}/opportunities/${opportunityId}`);
  revalidatePath(`/sites/${siteId}/work`);
}

/**
 * Approve or dismiss ("Not this") a plan item. Approving creates the work now
 * through the existing dispatch; nothing publishes until the owner confirms the
 * prepared change. Dismissing keeps the item dismissed and never re-proposes it.
 */
async function runPlanDecision(
  siteId: string,
  selector: { itemId?: string | null; cardKey?: string | null; opportunityIds?: string[] },
  decision: "accepted" | "dismissed",
): Promise<{ ok: true; message: string }> {
  const userId = await getUserIdFromCookies();
  if (!userId) redirect("/login");
  await requireSiteAccess(siteId);
  const user = await db.user.findUnique({ where: { id: userId }, select: { email: true, name: true } });
  const decidedBy = user?.name || user?.email || userId;
  const result = await decidePlanItem(db, { siteId, ...selector, decision, decidedBy });
  revalidatePath(`/sites/${siteId}/opportunities`);
  revalidatePath(`/sites/${siteId}`);
  revalidatePath(`/sites/${siteId}/work`);
  const message =
    decision === "accepted"
      ? result.work?.message
        ? `Approved. ${result.work.message}`
        : "Approved. The work was created; nothing publishes until you confirm the prepared change."
      : "Dismissed. It stays dismissed and will not be proposed again.";
  return { ok: true, message };
}

export async function decidePlanItemAction(
  siteId: string,
  itemId: string,
  decision: "accepted" | "dismissed",
): Promise<{ ok: true; message: string }> {
  return runPlanDecision(siteId, { itemId }, decision);
}

export async function decideOpportunityTaskAction(
  siteId: string,
  cardKey: string,
  opportunityIds: string[],
  decision: "accepted" | "dismissed",
): Promise<{ ok: true; message: string }> {
  return runPlanDecision(siteId, { cardKey, opportunityIds }, decision);
}
