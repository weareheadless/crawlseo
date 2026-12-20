"use client";

import { useState, useTransition } from "react";

import {
  acceptMonthlyInitiativeAction,
  decideMonthlyInitiativeAction,
} from "@/app/(dashboard)/sites/[siteId]/opportunities/actions";

/**
 * The owner's decision on one initiative of the monthly review.
 *
 * Accepting is one decision for the whole initiative: its attached cards and one
 * task for the outcome (§3). It stays a decision, not a form, so it reuses the
 * existing propose → accept rule; the result is shown here because a site whose
 * work is delivered elsewhere, or a dispatch that failed, has to say so on the
 * board rather than vanish.
 */
export function MonthlyInitiativeDecisionBar({
  siteId,
  initiativeId,
  decision,
  agentTaskId,
}: {
  siteId: string;
  initiativeId: string;
  decision: "pending" | "accepted" | "parked" | "rejected";
  agentTaskId: string | null;
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      try {
        await fn();
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : "The decision could not be saved.");
      }
    });

  const accept = () =>
    startTransition(async () => {
      try {
        const result = await acceptMonthlyInitiativeAction(siteId, initiativeId);
        const accepted =
          result.cardsAccepted > 0
            ? `Accepted with ${result.cardsAccepted} ${result.cardsAccepted === 1 ? "card" : "cards"}.`
            : "Accepted.";
        setMessage(result.message ?? `${accepted} One task covers the whole initiative.`);
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : "The initiative could not be accepted.");
      }
    });

  if (decision !== "pending") {
    return (
      <p className="text-[11px] text-muted-foreground">
        {decision === "accepted"
          ? agentTaskId
            ? "Accepted. One task covers every card under it."
            : "Accepted. The task is delivered outside CrawlSEO."
          : decision === "parked"
            ? "Parked. The cards keep their own state."
            : "Rejected."}
      </p>
    );
  }

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={accept}
          className="inline-flex h-9 items-center justify-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition hover:bg-[var(--a-info-800)] disabled:opacity-50"
        >
          {pending ? "Working…" : "Accept the initiative"}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => run(() => decideMonthlyInitiativeAction(siteId, initiativeId, "parked", "parked by owner"))}
          className="inline-flex h-9 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:border-[var(--a-warning-700)]/50 disabled:opacity-50"
        >
          Park
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => run(() => decideMonthlyInitiativeAction(siteId, initiativeId, "rejected", "rejected by owner"))}
          className="inline-flex h-9 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-muted-foreground transition hover:border-[var(--a-danger-700)]/50 hover:text-foreground disabled:opacity-50"
        >
          Reject
        </button>
        <span className="text-[11px] text-muted-foreground">
          Accepting takes its cards as the same work and creates one task. Nothing is published automatically.
        </span>
      </div>
      {message ? <p className="text-[11px] text-foreground/80">{message}</p> : null}
    </div>
  );
}
