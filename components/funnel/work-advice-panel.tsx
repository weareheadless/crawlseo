"use client";

import { useState, useTransition } from "react";

import { decideWorkAdviceAction } from "@/app/(dashboard)/sites/[siteId]/opportunities/actions";
import type { WorkAdviceView } from "@/lib/reports/monthly-work-advice";

function headline(action: WorkAdviceView["action"], reason: string): string {
  return action === "change"
    ? `Analyst suggests changing: ${reason}`
    : `Analyst suggests stopping: ${reason}`;
}

/**
 * A monthly analyst proposal about work the owner already accepted or has in
 * flight. It is a proposal only: nothing on the card or initiative changes
 * until the owner accepts, and dismissing leaves the work untouched.
 */
export function WorkAdvicePanel({
  siteId,
  advice,
}: {
  siteId: string;
  advice: WorkAdviceView[];
}) {
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  if (!Array.isArray(advice) || advice.length === 0) return null;

  const decide = (adviceId: string, decision: "accepted" | "dismissed") =>
    startTransition(async () => {
      try {
        const result = await decideWorkAdviceAction(siteId, adviceId, decision);
        setMessage(result.message);
      } catch (error) {
        setMessage(error instanceof Error && error.message ? error.message : "The advice could not be saved.");
      }
    });

  return (
    <div className="space-y-2">
      {advice.map((entry) => (
        <div
          key={entry.id}
          data-work-advice={entry.action}
          className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground/90"
        >
          <p className="font-medium">{headline(entry.action, entry.reason)}</p>
          {entry.recommendedChange ? (
            <p className="mt-1 text-foreground/85">
              <span className="uppercase tracking-[0.12em] text-muted-foreground">Suggested change: </span>
              {entry.recommendedChange}
            </p>
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={pending}
              onClick={() => decide(entry.id, "accepted")}
              className="inline-flex h-7 items-center justify-center rounded-md border border-primary/40 bg-primary/15 px-2.5 text-[11px] font-medium text-primary transition hover:bg-primary/25 disabled:opacity-50"
            >
              Accept advice
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => decide(entry.id, "dismissed")}
              className="inline-flex h-7 items-center justify-center rounded-md border border-border bg-background px-2.5 text-[11px] font-medium text-foreground transition hover:border-foreground/40 disabled:opacity-50"
            >
              Dismiss
            </button>
            <span className="text-[11px] text-muted-foreground">Proposal only — state changes only if you accept.</span>
          </div>
        </div>
      ))}
      {message ? <p className="text-[11px] text-foreground/80">{message}</p> : null}
    </div>
  );
}
