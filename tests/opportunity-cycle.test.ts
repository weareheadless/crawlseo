import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("resumes incomplete reviews across UTC days and preserves a reviewed hold", () => {
  const root = mkdtempSync(join(tmpdir(), "private-cycle-"));
  const cycle = join(root, "2026-01-01");
  const save = (name: string, data: unknown) => writeFileSync(join(cycle, name + ".json"), JSON.stringify(data));
  const run = (stage: string) => spawnSync(process.execPath, ["--import", "tsx", ...(
    stage === "check" ? ["scripts/opportunity-review.ts", cycle, stage, "astra"] :
      ["scripts/opportunity-cycle.ts", root, stage]
  )], { encoding: "utf8" });
  try {
    mkdirSync(join(cycle, "001"), { recursive: true });
    const cutoff = "2026-01-01T01:00:00.000Z";
    save("manifest", { sites: 1, cutoff });
    save("001/context", { cutoff, formatVersion: 2, brief: { projectId: "p", siteId: "s", domain: "example.invalid" },
      pages: 0, search: 0, ga4: 0, work: 0, research: 0, competition: 0, totals: 0 });
    for (const name of ["pages", "search", "ga4", "work", "research", "competition", "totals"]) save(`001/${name}`, []);
    expect(JSON.parse(run("start").stdout).day).toBe("2026-01-01");
    save("001/astra", { notes: "Coverage insufficient", opportunities: [] });
    expect(run("check").status).toBe(0);
    expect(run("check").status).toBe(0);
    expect(run("finish").status).toBe(1);
    expect(existsSync(join(cycle, "astra-history.json"))).toBe(false);
    save("001/astra-sol", { priorities: [], assessment: "Wait" });
    expect(run("finish").status).toBe(0);
    expect(JSON.parse(readFileSync(join(cycle, "astra-history.json"), "utf8"))).toMatchObject([
      { projectId: "p", siteId: "s", cutoff, assessment: "Wait", proposals: [] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
