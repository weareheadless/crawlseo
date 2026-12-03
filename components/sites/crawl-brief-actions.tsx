"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function CrawlBriefActions({
  endpoint,
  domain,
}: {
  endpoint: string;
  domain: string;
}) {
  const [status, setStatus] = useState<"idle" | "working" | "copied" | "failed">("idle");

  async function loadBrief(): Promise<string> {
    const res = await fetch(endpoint, { cache: "no-store" });
    if (!res.ok) throw new Error(`Brief request failed (${res.status})`);
    return res.text();
  }

  async function copy() {
    setStatus("working");
    try {
      await navigator.clipboard.writeText(await loadBrief());
      setStatus("copied");
      setTimeout(() => setStatus("idle"), 2000);
    } catch {
      setStatus("failed");
    }
  }

  async function download() {
    setStatus("working");
    try {
      const json = await loadBrief();
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${domain.replace(/[^a-z0-9.-]+/gi, "-")}-crawl-health.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <>
      <Button
        size="sm"
        onClick={copy}
        disabled={status === "working"}
        title="Copy the full machine-readable brief: score, every affected URL, and the fix for each"
      >
        {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : "Copy AI brief"}
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={download}
        disabled={status === "working"}
      >
        Download JSON
      </Button>
    </>
  );
}
