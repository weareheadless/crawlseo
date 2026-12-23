import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_NEWS_TAKES_PER_RUN,
  MAX_TAKEAWAY_CHARS,
  collectNewsTakeCandidates,
  parseNewsTakeResponse,
  selectNewsForTakes,
  synthesizeNewsTakes,
  trimTakeaway,
  type NewsTakeCandidate,
} from "@/lib/research/news-takes";
import { parseBrief, synthesizeResearch } from "@/lib/research/synthesizer";
import type { SiteBrief } from "@/lib/site/brief";

/**
 * E1: the engine fields the owner-facing research feed reads. The model writes
 * the owner's sentences; code only bounds their shape and counts what the bound
 * did. A finding is never dropped because its brief is missing, long or cites a
 * source index, and a news row is never given a sentence code wrote.
 */

function brief(overrides: Partial<SiteBrief> = {}): SiteBrief {
  return {
    siteId: "site-1", projectId: "project-1", domain: "northline.example",
    language: "en", country: "US", market: null, audienceMarket: null, audienceCountry: null,
    audience: null, topics: [], goals: [], facts: [], unconfirmedFacts: [], withheldFields: [],
    ...overrides,
  };
}

const sources = [{
  provider: "google_news_rss",
  url: "https://news.example/freeze",
  title: "Freeze warning for the hill country",
  community: null,
  publishedAt: new Date("2026-12-01T12:00:00Z"),
  excerpt: "Temperatures are expected to fall below freezing for three nights.",
}];

function completion(payload: unknown) {
  return new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(payload) } }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function finding(briefText: string) {
  return {
    type: "TREND",
    theme: "Freeze-driven call burst",
    summary: "A freeze event produces a short, sharp burst of burst-pipe calls.",
    confidence: 70,
    source_indexes: [0],
    brief: briefText,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("finding brief", () => {
  it("keeps whole leading sentences of an over-long brief, ending on a full stop without an ellipsis", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const first = "Freezing nights in January send homeowners looking for a plumber before the ice thaws and the morning queue starts.";
    const second = "Most of those calls arrive in the first two days, so the businesses that answer early win the job and the follow-up work.";
    const third = "A page that says same-day arrival inside Austin and a written price before work starts is what turns that spike into booked calls.";
    const long = `${first} ${second} ${third}`;
    expect(long.length).toBeGreaterThan(280);
    expect(`${first} ${second}`.length).toBeLessThanOrEqual(280);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion({
      findings: [finding(long)],
      actions: [],
    })));

    const result = await synthesizeResearch({
      brief: brief({ topics: ["emergency plumbing"] }),
      title: "Winter demand",
      questions: [],
      sources,
      candidatePages: [],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].brief).toBe(`${first} ${second}`);
    expect(result.findings[0].brief!.endsWith(".")).toBe(true);
    expect(result.findings[0].brief).not.toContain("\u2026");
    expect(result.briefs.trimmed).toBe(1);
    expect(result.briefs.missing).toBe(0);
  });

  it("falls back to a word-boundary cut with an ellipsis when no single sentence fits", () => {
    const sentence = "Freezing nights send homeowners looking for a plumber before the ice thaws, and the queue of burst-pipe calls that follows is the single busiest week of the winter for every plumbing business in the city, which is why the phone has to be answered before the ice melts and why the first two days decide the season.";
    expect(sentence.length).toBeGreaterThan(280);
    const parsed = parseBrief(sentence);

    expect(parsed.trimmed).toBe(true);
    expect(parsed.brief!.length).toBeLessThanOrEqual(280);
    expect(parsed.brief!.endsWith("\u2026")).toBe(true);
    expect(parsed.brief).not.toBe(sentence);
  });

  it("leaves a brief that fits untouched and does not count a trim", () => {
    const sentence = "Freeze warnings drive a burst of burst-pipe calls. Owners book within a day.";
    const parsed = parseBrief(sentence);

    expect(parsed.brief).toBe(sentence);
    expect(parsed.trimmed).toBe(false);
    expect(parsed.brief).not.toContain("\u2026");
  });

  it("removes a source-number citation instead of passing it to the owner", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion({
      findings: [finding("Freeze warnings drive a burst of burst-pipe calls (source 0). Owners book within a day.")],
      actions: [],
    })));

    const result = await synthesizeResearch({
      brief: brief({ topics: ["emergency plumbing"] }),
      title: "Winter demand",
      questions: [],
      sources,
      candidatePages: [],
    });

    expect(result.findings[0].brief).toBe("Freeze warnings drive a burst of burst-pipe calls. Owners book within a day.");
    expect(result.findings[0].brief).not.toMatch(/source\s*\d/i);
    expect(result.briefs.sourceReferencesRemoved).toBe(1);
    expect(result.briefs.dropped).toBe(0);
  });

  it("drops an analyst-flavoured brief sentence by sentence, keeping the finding and reporting it", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion({
      findings: [finding("Source 0 shows that burst pipes follow a freeze.")],
      actions: [],
    })));

    const result = await synthesizeResearch({
      brief: brief({ topics: ["emergency plumbing"] }),
      title: "Winter demand",
      questions: [],
      sources,
      candidatePages: [],
    });

    // Nothing owner-facing remained, so the field is null; the finding stays.
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].brief).toBeUndefined();
    expect(result.briefs.dropped).toBe(1);
    expect(result.briefs.sourceReferencesRemoved).toBe(1);
  });

  it("counts a missing brief without dropping the finding and adds no substitute text", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const row = finding("ignored");
    delete (row as { brief?: string }).brief;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(completion({ findings: [row], actions: [] })));

    const result = await synthesizeResearch({
      brief: brief({ topics: ["emergency plumbing"] }),
      title: "Winter demand",
      questions: [],
      sources,
      candidatePages: [],
    });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].brief).toBeUndefined();
    expect(result.briefs.missing).toBe(1);
  });

  it("keeps parseBrief independent of the model for the shape bound", () => {
    expect(parseBrief("   ").brief).toBeNull();
    expect(parseBrief(42).brief).toBeNull();
    const bounded = parseBrief("x".repeat(400));
    expect(bounded.brief!.length).toBeLessThanOrEqual(280);
    expect(bounded.trimmed).toBe(true);
  });
});

describe("news takeaway and kind", () => {
  const sent: NewsTakeCandidate[] = Array.from({ length: MAX_NEWS_TAKES_PER_RUN }, (_, index) => ({
    id: `news-${index}`,
    url: `https://news.example/${index}`,
    title: `Headline ${index}`,
    publisher: "Example Wire",
    publishedAt: new Date("2026-11-20T00:00:00Z"),
    excerpt: "Freeze warnings are issued for the region.",
    questionTitles: [],
    findingThemes: ["Freeze-driven call burst"],
  }));

  it("rejects a kind outside the set, keeps the sentence, and reports the rejection", () => {
    const parsed = parseNewsTakeResponse({
      takes: [{
        item_id: "news-0",
        takeaway: "A freeze week means burst-pipe calls arrive before the thaw.",
        kind: "weather",
      }],
    }, sent);

    expect(parsed.takes).toHaveLength(1);
    expect(parsed.takes[0].kind).toBeNull();
    expect(parsed.takes[0].takeaway).toBe("A freeze week means burst-pipe calls arrive before the thaw.");
    expect(parsed.rejectedKinds).toEqual([{ sourceId: "news-0", title: "Headline 0", kind: "weather" }]);
    // The eleven items the model did not answer are counted, not assumed.
    expect(parsed.missing).toBe(MAX_NEWS_TAKES_PER_RUN - 1);
  });

  it("trims a takeaway over 200 characters and reports the trim", () => {
    const long = "Freeze warnings mean burst pipes, and homeowners call before the thaw, ".repeat(4);
    const parsed = parseNewsTakeResponse({
      takes: [{ item_id: "news-0", takeaway: long, kind: "news" }],
    }, sent);

    expect(parsed.trimmed).toBe(1);
    expect(parsed.takes[0].takeaway.length).toBeLessThanOrEqual(MAX_TAKEAWAY_CHARS);
    expect(parsed.takes[0].takeaway.endsWith("\u2026")).toBe(true);
    expect(trimTakeaway("short").trimmed).toBe(false);
  });

  it("rejects a row that names no item that was sent", () => {
    const parsed = parseNewsTakeResponse({
      takes: [{ item_id: "news-99", takeaway: "A sentence.", kind: "news" }],
    }, sent);

    expect(parsed.takes).toEqual([]);
    expect(parsed.rejected).toEqual([{ itemId: "news-99", reason: "the row names no item that was sent" }]);
  });

  it("keeps only rows a finding or the plan links to, and orders cited rows first", () => {
    const rows = [
      { id: "cited-old", url: "https://news.example/1", title: "Cited, older", excerpt: "A", publishedAt: new Date("2026-11-01T00:00:00Z"), metadata: {}, takeaway: null },
      { id: "planned-new", url: "https://news.example/2", title: "Planned, newest", excerpt: "B", publishedAt: new Date("2026-11-30T00:00:00Z"), metadata: { query: "freeze warning" }, takeaway: null },
      { id: "question", url: "https://news.example/3", title: "Question-linked", excerpt: "C", publishedAt: new Date("2026-11-10T00:00:00Z"), metadata: { question_id: "q1" }, takeaway: null },
      { id: "done", url: "https://news.example/4", title: "Already written", excerpt: "D", publishedAt: new Date("2026-11-29T00:00:00Z"), metadata: { query: "freeze warning" }, takeaway: "Already has a sentence." },
      { id: "unlinked", url: "https://news.example/5", title: "Unlinked", excerpt: "E", publishedAt: new Date("2026-11-28T00:00:00Z"), metadata: {}, takeaway: null },
    ];
    const { candidates, alreadyWritten } = collectNewsTakeCandidates({
      rows,
      findingsBySource: new Map([["cited-old", ["Freeze-driven call burst"]]]),
      questionTitles: new Map([["q1", "What happens during a freeze?"]]),
      plannedQueries: ["freeze warning"],
    });

    expect(alreadyWritten).toBe(1);
    // The cited row leads the cap order even though it is the oldest; then the
    // newest planned row; then the question-linked row. The unlinked row is out.
    expect(candidates.map((item) => item.id)).toEqual(["cited-old", "planned-new", "question"]);
    expect(candidates[2].questionTitles).toEqual(["What happens during a freeze?"]);
    expect(candidates[0].findingThemes).toEqual(["Freeze-driven call burst"]);
  });

  it("names the cap: at most 12 items a run, the rest counted", () => {
    const fifteen = Array.from({ length: 15 }, (_, index) => ({ id: `news-${index}` }));
    const { selected, overCap } = selectNewsForTakes(fifteen);
    expect(selected).toHaveLength(MAX_NEWS_TAKES_PER_RUN);
    expect(overCap).toBe(3);
  });

  it("sends only the capped items and reports the ones it did not send", async () => {
    vi.stubEnv("CONTENT_LLM_API_KEY", "test-key");
    vi.stubEnv("CONTENT_LLM_BASE_URL", "https://llm.test/v1");
    vi.stubEnv("CONTENT_LLM_MODEL", "test-model");
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return completion({
        takes: sent.slice(0, 2).map((item) => ({
          item_id: item.id,
          takeaway: "Freeze nights bring burst-pipe calls the same week.",
          kind: "data",
        })),
      });
    }));
    const candidates: NewsTakeCandidate[] = Array.from({ length: 15 }, (_, index) => ({
      ...sent[0],
      id: `news-${index}`,
      url: `https://news.example/${index}`,
    }));

    const outcome = await synthesizeNewsTakes({
      context: {
        domain: "northline.example", language: "en", audience: "Austin homeowners",
        market: "United States", topics: ["emergency plumbing"], goals: ["more booked calls"],
      },
      candidates,
    });

    expect(outcome.sent).toBe(MAX_NEWS_TAKES_PER_RUN);
    expect(outcome.considered).toBe(15);
    expect(outcome.overCap).toBe(3);
    expect(outcome.takes).toHaveLength(2);
    expect(outcome.missing).toBe(MAX_NEWS_TAKES_PER_RUN - 2);
    // Items past the cap never reach the prompt.
    expect(bodies[0]).toContain("news-11");
    expect(bodies[0]).not.toContain("news-12");
  });
});
