import { expect, it, vi, afterEach } from "vitest";
import { checkInvestigation, excerpt, monthlyClickRange, opportunitySession, type Snapshot } from "@/lib/research/opportunity-session";

afterEach(() => vi.unstubAllEnvs());
it("computes monthly click extremes from the entire series, excluding partial months and preserving ties", () => {
  const site = [200, 4, 0, 0, 5, 300].map((clicks, i) => ({ month: `2026-0${i + 1}`, clicks, impressions: 400 }));
  const record = { id: "r", cutoff: "2026-06-12", status: "valid", pack: {
    period: { start: "2026-01-03", end: "2026-06-12", first_month_partial: true, last_month_partial: true },
    trends: { site },
  } };
  expect(monthlyClickRange(record)).toMatchObject({ source: "monthly:r", calendarMonths: 4,
    lowest: [site[2], site[3]], highest: [site[4]] });
  expect(monthlyClickRange({ ...record, status: "invalid" })).toBeUndefined();
  expect(monthlyClickRange(undefined)).toBeUndefined();
});
it("paginates historical context but requires original site observations for specialist claims", () => {
  const priorReviews = [{ notes: "A".repeat(15000) }, { notes: "B" }];
  const input = { ...snapshot, context: { ...snapshot.context, priorReviews } };
  const first = excerpt(input, { collection: "priorReviews", offset: 0 });
  const next = excerpt(input, { collection: "priorReviews", offset: first.content.length });
  expect(first.content + next.content).toBe(priorReviews.map(r => JSON.stringify(r)).join("\n"));
  const finding = (source: string) => checkInvestigation({ notes: "History", findings: [
    { observation: "Before", implication: "Unknown", uncertainty: "Sparse", sources: [source] },
  ] }, new Set(["context", "previousPages:local"]));
  expect(finding("previousPages:local").findings).toHaveLength(1);
  for (const source of ["previousPages:sibling", "context", "crawlChanges:local", "priorReviews:local"]) {
    expect(() => finding(source)).toThrow("Unknown observation");
  }
});
it("retains the original defect and permits one contract correction", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const record = vi.fn();
  const infer = vi.fn().mockResolvedValue({ notes: "Missing output" });
  await expect(opportunitySession(snapshot, undefined, record, infer)).rejects.toThrow();
  expect(infer).toHaveBeenCalledTimes(2);
  expect(record.mock.calls[0][0]).toMatchObject({ output: { notes: "Missing output" } });
  expect(record.mock.calls[1][0].correction).toBeTruthy();
});
const snapshot: Snapshot = {
  context: { pages: 1, search: 0, competition: 0, research: 0, work: 0, totals: 0, ga4: 0 },
  pages: [{ id: "p", text: "abc".repeat(5000) }], search: [], competition: [], research: [], work: [], totals: [], ga4: [],
};
it("shows cited originals once across windows and counts oversized rows left available by ID", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const infer = vi.fn().mockResolvedValue({ notes: "Hold", opportunities: [] });
  const search = [{ id: "a", impressions: 5, clicks: 1 }, { id: "uncited" }];
  const earlierSearch = [{ id: "big", query: "x".repeat(13000) }, { id: "a", position: 8.75 }];
  await opportunitySession({ ...snapshot, search, earlierSearch,
    context: { ...snapshot.context, search: 2, earlierSearch: 2 } }, undefined, vi.fn(), infer,
    { specialists: { analytics: { notes: "Review", findings: [{
      observation: "131 impressions", implication: "Unknown", uncertainty: "Check",
      sources: ["search:a", "search:a", "earlierSearch:big", "earlierSearch:a"],
    }] } } });
  expect(JSON.parse(infer.mock.calls[0][0].messages[1].content).citedSearch).toEqual({
    rows: { "search:a": search[0], "earlierSearch:a": earlierSearch[1] }, omitted: 1,
  });
});

it("requires declared demand inventories and checks citations against the captured site", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const input = { ...snapshot, context: { ...snapshot.context, keywords: 1, findings: 1 },
    keywords: [{ id: "k" }], findings: [{ id: "f" }] };
  const infer = vi.fn().mockResolvedValue({ notes: "No action", opportunities: [] });
  const run = (data: Snapshot, source: string) => opportunitySession(data, undefined, vi.fn(), infer,
    { specialists: { market: { notes: "Review", findings: [
      { observation: "Measured", implication: "Unknown", uncertainty: "Sparse", sources: ["findings:f", source] },
    ] } } });
  await expect(run({ ...input, keywords: [] }, "keywords:k")).rejects.toThrow("Incomplete keywords");
  await expect(run({ ...input, findings: undefined }, "keywords:k")).rejects.toThrow("Incomplete findings");
  await expect(run(input, "keywords:other")).rejects.toThrow("Unknown observation");
  await run(input, "keywords:k");
  expect(infer).toHaveBeenCalledTimes(1);
});
it("resumes each specialist independently across missing URLs and wraps without dropping pages", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const pages = [{ id: "z", url: "/z" }, { id: "a", url: "/a" }, { id: "c", url: "/c" }];
  const priorReviews = [{ bookmarks: { website: "/b" } }, { bookmarks: { search: "/z" } }];
  const input = { ...snapshot, pages, context: { ...snapshot.context, pages: 3, inventoryVersion: 1, priorReviews } };
  for (const investigate of ["website", "market", "search"] as const) {
    const infer = vi.fn().mockResolvedValueOnce({ read: { collection: "pages", offset: 0 } })
      .mockResolvedValueOnce({ notes: "Hold", findings: [], resumeAfterPageId: "c" });
    await opportunitySession(input, undefined, vi.fn(), infer, { investigate });
    const rows = JSON.parse(infer.mock.calls[1][0].messages.at(-1).content).content.split("\n");
    expect(rows.map((line: string) => JSON.parse(line).id)).toEqual(investigate === "website" ? ["c", "z", "a"] : ["a", "c", "z"]);
  }
  expect(() => checkInvestigation({ notes: "Hold", findings: [], resumeAfterPageId: "old" },
    new Set(["previousPages:old"]))).toThrow("bookmark");
});
it("rejects incomplete and ambiguous previous observations before inference", async () => {
  const infer = vi.fn();
  for (const previousPages of [undefined, [], [null], [{ id: 2 }], [{ id: " " }], [{ id: "a" }, { id: "a" }]]) {
    const context = { ...snapshot.context, previousPages: previousPages?.length || 1 };
    await expect(opportunitySession({ ...snapshot, context, previousPages }, undefined, vi.fn(), infer))
      .rejects.toThrow(/(Invalid|Incomplete) previousPages/);
  }
  expect(infer).not.toHaveBeenCalled();
});
it("retrieves dated audit branches and checks older search references separately", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const input = { ...snapshot, context: { ...snapshot.context, monthly: 1, earlierSearch: 1 },
    earlierSearch: [{ id: "old" }], monthly: [{ id: "audit", pack: { citations: "x".repeat(50000),
      trends: { site: [{ clicks: 0 }] } }, review: { diagnosis: "Sparse" } }] };
  const part = excerpt(input, { collection: "monthly", fields: ["pack.trends.site", "review.diagnosis"], offset: 0 });
  expect(JSON.parse(part.content)).toEqual({ id: "audit", "pack.trends.site": [{ clicks: 0 }], "review.diagnosis": "Sparse" });
  const report = { notes: "Check dates", findings: [{ observation: "A", implication: "B", uncertainty: "C",
    sources: ["earlierSearch:old", "monthly:audit"] }] };
  const infer = vi.fn().mockResolvedValue(report);
  await expect(opportunitySession(input, undefined, vi.fn(), infer, { investigate: "analytics" })).resolves.toEqual(report);
  await expect(opportunitySession({ ...input, monthly: [] }, undefined, vi.fn(), infer)).rejects.toThrow("Incomplete monthly");
});
it("reconstructs the full original record across excerpt boundaries", () => {
  const first = excerpt(snapshot, { collection: "pages", contains: "ABC", offset: 0 });
  const second = excerpt(snapshot, { collection: "pages", contains: "ABC", offset: first.content.length });
  expect(first.remainingUnits).toBe(second.content.length);
  expect(JSON.parse(first.content + second.content)).toEqual(snapshot.pages[0]);
});
it("retrieves exact IDs together and distinguishes missing rows from text mismatches", () => {
  const search = [{ id: "ab", query: "b" }, { id: "a", query: "b" }, { id: "b", query: "c" }];
  const part = excerpt({ ...snapshot, search }, {
    collection: "search", ids: ["a", "a", "b", "missing"], contains: "query\":\"b", offset: 0,
  });
  expect(part).toMatchObject({ matches: 1, missingIds: ["missing"], content: JSON.stringify(search[1]) });
});
it("searches full copy before returning an optional paginated URL inventory", () => {
  const pages = Array.from({ length: 2501 }, (_, i) => ({ id: `p${i}`, url: `/${i}`, contentText: i % 2 ? "Other" : "Visible" }));
  const request = { collection: "pages" as const, fields: ["url"], contains: "visible" };
  let text = "";
  for (;;) {
    const part = excerpt({ ...snapshot, pages }, { ...request, offset: text.length });
    expect(part).toMatchObject({ records: 2501, matches: 1251, fields: ["url"] });
    text += part.content;
    if (!part.remainingUnits) break;
  }
  expect(text.split("\n").map(line => JSON.parse(line))).toEqual(
    pages.filter((_, i) => i % 2 === 0).map(({ id, url }) => ({ id, url })));
});
it("leaves reads optional, records coverage and separates a hold from failure", async () => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  const record = vi.fn();
  const hold = { notes: "Wait", opportunities: [] };
  const infer = vi.fn().mockResolvedValueOnce({ read: { collection: "pages", offset: 0 } })
    .mockResolvedValueOnce(hold).mockResolvedValueOnce({ priorities: [], assessment: "Agree" });
  expect(await opportunitySession(snapshot, undefined, record, infer)).toEqual(hold);
  expect(record.mock.calls[0][0].read.remainingUnits).toBeGreaterThan(0);
  expect(await opportunitySession(snapshot, hold, record, infer)).toMatchObject({ priorities: [] });
  expect(infer.mock.calls[2][0].messages).toHaveLength(2);
  expect(infer.mock.calls[2][0].chain[0].model).toBe("gpt-6.2-sol");
  await expect(opportunitySession(snapshot, undefined, record, vi.fn().mockRejectedValue(new Error("offline")))).rejects.toThrow("offline");
});
