"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { FixGroupView } from "@/lib/crawler/health";

const SEVERITY_STYLES: Record<string, string> = {
  CRITICAL: "bg-danger/15 text-danger",
  WARNING: "bg-warning/15 text-warning",
  INFO: "bg-muted text-muted-foreground",
};

function GroupCard({
  group,
  index,
  tone,
}: {
  group: FixGroupView;
  index?: number;
  tone: "fix" | "setup" | "crawl";
}) {
  const [open, setOpen] = useState(false);

  return (
    <li className="panel p-4">
      <div className="flex items-start gap-3">
        {index != null && (
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-muted font-data text-[10px] font-semibold text-muted-foreground">
            {index}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium text-foreground">{group.title}</p>
            {tone === "fix" && (
              <span
                className={cn(
                  "rounded-md px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                  SEVERITY_STYLES[group.severity] ?? SEVERITY_STYLES.INFO,
                )}
              >
                {group.severity}
              </span>
            )}
            <span className="font-data text-[11px] text-muted-foreground">
              {group.pagesTotal} pages · {group.affectedPct}%
            </span>
            {tone === "fix" && (
              <span className="font-data text-[11px] font-semibold text-danger">
                −{group.penalty} pts
              </span>
            )}
            {tone === "setup" && (
              <span className="rounded-md bg-info/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-info">
                setup
              </span>
            )}
            {tone === "crawl" && (
              <span className="rounded-md bg-warning/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-warning">
                not audited
              </span>
            )}
          </div>

          <p className="mt-1 text-xs leading-5 text-muted-foreground">{group.howToFix}</p>

          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            className="mt-2 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
          >
            {open
              ? "Hide URLs"
              : group.pagesTotal > group.pages.length
                ? `Preview ${group.pages.length} of ${group.pagesTotal} URLs`
                : `Show ${group.pagesTotal} URL${group.pagesTotal === 1 ? "" : "s"}`}
          </button>

          {open && (
            <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto rounded-lg bg-muted/20 p-2">
              {group.pages.map((page) => (
                <li key={page.url} className="text-[11px] leading-5">
                  <span className="break-all font-data text-foreground/80">{page.url}</span>
                  {page.evidence && (
                    <span className="ml-1 text-muted-foreground">{page.evidence}</span>
                  )}
                  {page.action === "recrawl" && (
                    <span className="ml-1 rounded bg-warning/10 px-1 text-[10px] font-semibold uppercase tracking-wide text-warning">
                      not audited
                    </span>
                  )}
                  {page.action === "setup" && (
                    <span className="ml-1 rounded bg-info/10 px-1 text-[10px] font-semibold uppercase tracking-wide text-info">
                      setup
                    </span>
                  )}
                </li>
              ))}
              {group.pagesTotal > group.pages.length && (
                <li className="pt-1 text-[11px] text-muted-foreground">
                  Showing {group.pages.length} of {group.pagesTotal}. Download the JSON brief
                  for every URL.
                </li>
              )}
            </ul>
          )}
        </div>
      </div>
    </li>
  );
}

export function CrawlFixQueue({
  fixes,
  setupGaps,
  crawlGaps,
  pagesAudited,
}: {
  fixes: FixGroupView[];
  setupGaps: FixGroupView[];
  crawlGaps: FixGroupView[];
  pagesAudited: number;
}) {
  return (
    <div className="space-y-6">
      <section className="panel overflow-hidden">
        <div className="border-b border-border/60 px-5 py-4">
          <h2 className="font-heading text-lg font-semibold">Fix queue</h2>
          <p className="text-sm text-muted-foreground">
            Ordered by the points each problem costs. Every group lists the URLs it affects and the fix to apply.
          </p>
        </div>
        {fixes.length === 0 ? (
          <p className="px-5 py-8 text-sm text-muted-foreground">
            {pagesAudited === 0
              ? "No pages were audited in this crawl. Re-run it to get a fix queue."
              : "No page-level problems found. The site is clean on every check this crawl runs."}
          </p>
        ) : (
          <ul className="space-y-3 p-4">
            {fixes.map((group, index) => (
              <GroupCard key={`${group.type}:${group.guidance}`} group={group} index={index + 1} tone="fix" />
            ))}
          </ul>
        )}
      </section>

      {setupGaps.length > 0 && (
        <section className="panel overflow-hidden">
          <div className="border-b border-border/60 px-5 py-4">
            <h2 className="font-heading text-lg font-semibold">Setup gaps</h2>
            <p className="text-sm text-muted-foreground">
              Checks CrawlSEO could not run. These are configuration fixes, not page edits.
            </p>
          </div>
          <ul className="space-y-3 p-4">
            {setupGaps.map((group) => (
              <GroupCard key={`${group.type}:${group.guidance}`} group={group} tone="setup" />
            ))}
          </ul>
        </section>
      )}

      {crawlGaps.length > 0 && (
        <section className="panel overflow-hidden">
          <div className="border-b border-border/60 px-5 py-4">
            <h2 className="font-heading text-lg font-semibold">Not audited</h2>
            <p className="text-sm text-muted-foreground">
              Pages the crawl could not reach. Re-crawl them; they are not site defects.
            </p>
          </div>
          <ul className="space-y-3 p-4">
            {crawlGaps.map((group) => (
              <GroupCard key={`${group.type}:${group.guidance}`} group={group} tone="crawl" />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
