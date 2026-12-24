"use client";

import { useState, useTransition } from "react";

import { decidePlanItemAction } from "@/app/(dashboard)/sites/[siteId]/opportunities/actions";

/**
 * Accept or dismiss one plan item.
 *
 * Accepting records the decision only: it creates no task. Work reaches the
 * site through the monthly review's initiatives and their cards (phase 3).
 */
export function PlanItemDecisionBar({
  siteId,
  itemId,
  status,
  keyName,
}: {
  siteId: string;
  itemId: string;
  status: string;
  keyName?: string;
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  if (status !== "proposed" && status !== "accepted") return null;

  const decide = (decision: "accepted" | "dismissed") =>
    startTransition(async () => {
      try {
        const result = await decidePlanItemAction(siteId, itemId, decision);
        setMessage(result.message);
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : "The decision could not be saved.");
      }
    });

  return (
    <div className="mt-2 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {status === "proposed" ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => decide("accepted")}
            aria-label={keyName ? `Accept ${keyName}` : "Accept plan item"}
            className="inline-flex h-8 items-center justify-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition hover:bg-[var(--a-info-800)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
          >
            Accept
          </button>
        ) : null}
        <button
          type="button"
          disabled={pending}
          onClick={() => decide("dismissed")}
          aria-label={keyName ? `Dismiss ${keyName}` : "Dismiss plan item"}
          className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 disabled:opacity-50"
        >
          Dismiss
        </button>
        <span className="text-[11px] text-muted-foreground">
          Accepting records the decision only; it creates no task.
        </span>
      </div>
      {message ? <p className="text-[11px] text-foreground/80">{message}</p> : null}
    </div>
  );
}
