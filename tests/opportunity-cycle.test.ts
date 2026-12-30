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

it("runs independent specialists, retries only a failed reviewer and leaves completed days alone", () => {
  const root = mkdtempSync(join(tmpdir(), "private-gateway-"));
  const cutoff = new Date().toISOString();
  const cycle = join(root, cutoff.slice(0, 10));
  const site = join(cycle, "001");
  const mock = join(root, "gateway.cjs");
  const run = (fail: string) => spawnSync(process.execPath, ["--import", "tsx", "scripts/opportunity-cycle.ts", root, "run"], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require="${mock}"`, FAIL_REVIEW: fail,
      AI_GATEWAY_URL: "https://gateway.invalid", AI_GATEWAY_TOKEN: "fixture" },
  });
  try {
    mkdirSync(site, { recursive: true, mode: 0o700 });
    writeFileSync(join(cycle, "manifest.json"), JSON.stringify({ cutoff, sites: 1 }));
    writeFileSync(join(site, "context.json"), JSON.stringify({ formatVersion: 2, cutoff, investigationHistoryVersion: 1,
      brief: { projectId: "p", siteId: "s", domain: "example.invalid" },
      inventoryVersion: 1, pages: 1, search: 0, ga4: 0, work: 0, research: 0, competition: 0, totals: 0, crawlChanges: 0 }));
    const pointers = join(site, "crawlChanges.json");
    writeFileSync(pointers, "[]");
    writeFileSync(join(site, "pages.json"), JSON.stringify([{ id: "page", url: "/current" }]));
    for (const k of ["search", "ga4", "work", "research", "competition", "totals"]) writeFileSync(join(site, k + ".json"), "[]");
    writeFileSync(mock, `
      global.fetch = async (_, init) => {
        const model = JSON.parse(init.body).model;
        require("node:fs").appendFileSync(__dirname + "/calls", model + "\\n");
        const review = model.endsWith("sol");
        if (review && process.env.FAIL_REVIEW === "1") return new Response("invalid request", {status:400});
        const content = JSON.stringify(model.endsWith("luna") ? { findings: [], notes: "No coverage", resumeAfterPageId: "page" } :
          review ? { priorities: [], assessment: "Agree" } : { opportunities: [], notes: "Hold" });
        const chunk = JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] });
        return new Response("data: " + chunk + "\\n\\ndata: [DONE]\\n\\n");
      };`);
    expect(run("1").status).toBe(1);
    expect(existsSync(join(site, "astra.json"))).toBe(true);
    expect(existsSync(join(cycle, "astra-history.json"))).toBe(false);
    writeFileSync(pointers, "[ ]");
    expect(run("0").status).toBe(1);
    writeFileSync(pointers, "[]");
    expect(run("0").status).toBe(0);
    const [history] = JSON.parse(readFileSync(join(cycle, "astra-history.json"), "utf8"));
    expect(Object.keys(history.investigations)).toEqual([
      "competition", "market", "analytics", "search", "website", "brand", "copywriting", "social",
    ]);
    expect(history.investigations.market).toEqual({ findings: [], notes: "No coverage", resumeAfterPageId: "page" });
    expect(history.bookmarks.market).toBe("/current");
    expect(run("0").status).toBe(0);
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(s => s.split("-").pop())).toEqual([
      ...Array(8).fill("luna"), "astra", "sol", "sol",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
