"use client";

import { useState, useTransition } from "react";

import {
  decideOpportunityTaskAction,
  decidePlanItemAction,
} from "@/app/(dashboard)/sites/[siteId]/opportunities/actions";

/**
 * The one owner verb: Approve (and Not this).
 *
 * Approving creates the work now through the existing dispatch: a site agent
 * task, an editorial brief, or an owner question by action type. Nothing
 * publishes before the owner confirms the prepared change. Not this keeps the
 * item dismissed and never re-proposes it.
 */
export function PlanItemDecisionBar({
  siteId,
  itemId,
  cardKey,
  opportunityIds,
  status,
  keyName,
}: {
  siteId: string;
  itemId?: string | null;
  cardKey?: string | null;
  opportunityIds?: string[];
  status: string;
  keyName?: string;
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  if (status !== "proposed" && status !== "accepted") return null;

  const decide = (decision: "accepted" | "dismissed") =>
    startTransition(async () => {
      try {
        const result = itemId
          ? await decidePlanItemAction(siteId, itemId, decision)
          : await decideOpportunityTaskAction(siteId, cardKey ?? "", opportunityIds ?? [], decision);
        setMessage(result.message);
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : "The decision could not be saved.");
      }
    });

  return (
    <div className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {status === "proposed" ? (
          <>
            <button
              type="button"
              disabled={pending}
              onClick={() => decide("accepted")}
              aria-label={keyName ? `Approve ${keyName}` : "Approve task"}
              className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition hover:bg-[var(--a-info-800)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
            >
              {pending ? "Working…" : "Approve"}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => decide("dismissed")}
              aria-label={keyName ? `Not this: ${keyName}` : "Not this"}
              className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
            >
              Not this
            </button>
          </>
        ) : null}
        {status === "accepted" ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => decide("dismissed")}
            aria-label={keyName ? `Not this: ${keyName}` : "Not this"}
            className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
          >
            Not this
          </button>
        ) : null}
      </div>
      {message ? <p className="text-[11px] text-foreground/80">{message}</p> : null}
    </div>
  );
}
