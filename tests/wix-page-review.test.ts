import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  locales: null as unknown,
  variants: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/site-locales", () => ({
  getSiteLocales: vi.fn(async () => mocks.locales),
  localeVariants: vi.fn(() => mocks.variants),
  localeQuery: vi.fn((variant: { query?: { key: string; value: string } | null }) => variant.query ?? null),
}));

import { pageReview } from "@/lib/agent-tasks/wix-page-review";

const localeVariant = (code: string, route: string, isDefault: boolean) => ({
  code,
  route,
  url: `https://example.test${route}`,
  isDefault,
  query: null,
  excludeQuery: null,
  alternateRoute: null,
});

function makeTask() {
  return {
    id: "task-1",
    siteId: "site-1",
    route: "/about",
    draftId: "draft-1",
    actionId: "action-1",
    actionRevision: 4,
    site: { domain: "example.test" },
    action: {
      revision: 4,
      status: "DRAFT_READY",
      targetUrl: "https://example.test/about",
      projectId: "project-1",
    },
    draft: { updatedAt: new Date("2026-12-29T00:00:00.000Z") },
    artifacts: [
      { kind: "page_html", content: "<main>About</main>" },
      { kind: "navigation_edits", content: '{"edits":[{"find":"old","replace":"new"}]}' },
    ],
  };
}

describe("Wix page review digest", () => {
  beforeEach(() => {
    mocks.locales = null;
    mocks.variants = [];
  });

  it("is stable for identical browser and service review inputs", async () => {
    const input = makeTask();
    const browserReview = await pageReview(input);
    const serviceReview = await pageReview(structuredClone(input));
    expect(browserReview).toEqual(serviceReview);
    expect(browserReview.pageDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps route-less previews while withholding a publishable route", async () => {
    const review = await pageReview({ ...makeTask(), route: null });
    expect(review.variants).toMatchObject([
      { route: "", url: "", html: "<main>About</main>" },
    ]);
  });

  it("does not use the default HTML as a missing locale fallback", async () => {
    mocks.locales = { default: "en", locales: ["en", "es"] };
    mocks.variants = [
      localeVariant("en", "/about", true),
      localeVariant("es", "/es/about", false),
    ];
    const task = makeTask();
    const review = await pageReview(task);
    expect(review.variants.map((variant) => variant.html)).toEqual(["<main>About</main>", null]);
  });

  it.each([
    ["action", (task: ReturnType<typeof makeTask>) => { task.action!.targetUrl = "https://example.test/changed"; }],
    ["HTML", (task: ReturnType<typeof makeTask>) => { task.artifacts[0].content = "<main>Changed</main>"; }],
    ["navigation", (task: ReturnType<typeof makeTask>) => { task.artifacts[1].content = "different edits"; }],
    ["draft", (task: ReturnType<typeof makeTask>) => { task.draft!.updatedAt = new Date("2026-12-29T00:00:01.000Z"); }],
  ])("changes the digest when %s changes", async (_label, mutate) => {
    const baseline = makeTask();
    const changed = structuredClone(baseline);
    mutate(changed);
    expect((await pageReview(changed)).pageDigest).not.toBe((await pageReview(baseline)).pageDigest);
  });

  it("changes the digest when the locale set or its HTML changes", async () => {
    const task = makeTask();
    const baseline = await pageReview(task);
    mocks.locales = { default: "en", locales: ["en", "es"] };
    mocks.variants = [
      localeVariant("en", "/about", true),
      localeVariant("es", "/es/about", false),
    ];
    const changed = await pageReview(task);
    expect(changed.pageDigest).not.toBe(baseline.pageDigest);
    const spanish = { ...task, artifacts: [...task.artifacts, { kind: "page_html:es", content: "<main>Hola</main>" }] };
    expect((await pageReview(spanish)).pageDigest).not.toBe(changed.pageDigest);
  });
});
