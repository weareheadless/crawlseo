import { describe, expect, it, vi } from "vitest";

import {
  buyerVoiceKind,
  buyerVoiceQueries,
  fetchBuyerVoiceSources,
  type BuyerVoiceQuestion,
} from "@/lib/research/providers/buyer-voice";

function question(overrides: Partial<BuyerVoiceQuestion> & Pick<BuyerVoiceQuestion, "id">): BuyerVoiceQuestion {
  return {
    id: overrides.id,
    lens: overrides.lens ?? "voice",
    question: overrides.question ?? `Question ${overrides.id}?`,
    sources: overrides.sources ?? ["community"],
    queries: overrides.queries ?? [],
  };
}

function searchResponse(results: unknown[]): Response {
  return new Response(JSON.stringify({ results }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("buyer-voice source classification", () => {
  it("labels reviews, Q&A, forums and Reddit, and refuses an unknown page", () => {
    expect(buyerVoiceKind("https://www.trustpilot.com/review/acme")).toBe("review");
    expect(buyerVoiceKind("https://es.quora.com/que-es")).toBe("qa");
    expect(buyerVoiceKind("https://forum.example.org/thread/1")).toBe("forum");
    expect(buyerVoiceKind("https://www.reddit.com/r/tulum/comments/1/x")).toBe("community");
    expect(buyerVoiceKind("https://acme-agency.example/services")).toBeNull();
  });

  it("uses one planned query per buyer-voice question and names the cap", () => {
    const input = {
      questions: [
        question({ id: "q1", queries: ["web design tulum"] }),
        question({ id: "q2", lens: "competitor", sources: ["competitor"], queries: ["agency pricing"] }),
        question({ id: "q3", sources: ["community"], queries: ["wix site not found"] }),
      ],
      maxSearches: 1,
    };
    expect(buyerVoiceQueries(input).map((item) => item.question.id)).toEqual(["q1"]);
  });
});

describe("buyer-voice provider", () => {
  it("keeps review and Q&A text, keeps Reddit as a pointer, and reports drops", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(searchResponse([
        {
          url: "https://www.trustpilot.com/review/acme#reviews",
          title: "Acme is rated Excellent",
          content: "<p>Great agency, they answered every question.</p>",
          published_at: "2026-10-01T12:00:00Z",
        },
        {
          url: "https://www.reddit.com/r/tulum/comments/1/agency",
          title: "Anyone used a local agency?",
          content: "The whole thread text, which must not be stored.",
        },
        {
          url: "https://www.designrush.com/agency/profile/acme",
          title: "Acme profile",
          content: "Acme builds sites for hotels.",
        },
        { url: "https://acme-agency.example/services", title: "Acme", content: "Not buyer voice." },
      ]))
      .mockResolvedValueOnce(searchResponse([
        { url: "https://es.quora.com/por-que-no-me-encuentra-mi-web", title: "¿Por qué no me encuentran?", content: "Porque el sitio no tiene páginas locales." },
        // The same review ranked for a second question: one source, not two.
        { url: "https://www.trustpilot.com/review/acme", title: "Acme is rated Excellent", content: "Duplicate." },
      ]));

    const result = await fetchBuyerVoiceSources({
      questions: [
        question({ id: "q1", queries: ["web design tulum"] }),
        question({ id: "q2", queries: ["wix site not found"] }),
      ],
      language: "en",
      market: "Mexico",
      ownDomain: "weareheadless.com",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.searched).toBe(2);
    expect(result.dropped).toBe(2);
    expect(result.sources).toHaveLength(4);

    const review = result.sources.find((source) => source.url.includes("trustpilot"))!;
    expect(review.metadata).toMatchObject({
      source_kind: "review",
      access_method: "search_content",
      question_id: "q1",
      date_source: "published",
    });
    expect(review.excerpt).toContain("Great agency");
    expect(review.publishedAt).toBe("2026-10-01T12:00:00.000Z");

    const reddit = result.sources.find((source) => source.url.includes("reddit"))!;
    expect(reddit.metadata).toMatchObject({
      source_kind: "community",
      access_method: "search_result",
      question_id: "q1",
    });
    // The search API returned the page text; a Reddit result must not store it.
    expect(reddit.excerpt).toBeUndefined();
    expect(reddit.publishedAt).toBeTruthy();

    const qa = result.sources.find((source) => source.url.includes("quora"))!;
    expect(qa.metadata).toMatchObject({ source_kind: "qa", question_id: "q2" });
    expect(qa.language).toBe("en");
  });

  it("reports a failed search but keeps the evidence from the others", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(searchResponse([
        { url: "https://www.trustpilot.com/review/acme", title: "Acme", content: "Fine." },
      ]));

    const result = await fetchBuyerVoiceSources({
      questions: [
        question({ id: "q1", queries: ["first"] }),
        question({ id: "q2", queries: ["second"] }),
      ],
      language: "en",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.sources).toHaveLength(1);
    expect(result.failed).toBe(1);
    expect(result.notes.join(" ")).toContain("1 of 2 searches failed");
  });

  it("runs the dispatch guard before each fetch and propagates a failed guard without continuing", async () => {
    const fetchMock = vi.fn().mockResolvedValue(searchResponse([]));
    const beforeDispatch = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("lease lost"));
    await expect(fetchBuyerVoiceSources({
      questions: [
        question({ id: "q1", queries: ["first"] }),
        question({ id: "q2", queries: ["second"] }),
        question({ id: "q3", queries: ["third"] }),
      ],
      language: "en",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      beforeDispatch,
    })).rejects.toThrow("lease lost");
    expect(beforeDispatch).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("reports omitted and shortened queries, questions, and excerpts at their named limits", async () => {
    const onTruncation = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(searchResponse([
      { url: "https://www.trustpilot.com/review/acme", title: "Acme", content: "x".repeat(210) },
    ]));
    const longQuery = "q".repeat(130);
    await fetchBuyerVoiceSources({
      questions: [
        question({ id: "q1", question: "p".repeat(130), queries: [longQuery, "second"] }),
      ],
      maxSearches: 1,
      excerptChars: 200,
      language: "en",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      onTruncation,
    });
    expect(onTruncation).toHaveBeenCalledWith("voiceQueriesOmitted", 1);
    expect(onTruncation).toHaveBeenCalledWith("voiceQueriesShortened", 10);
    expect(onTruncation).toHaveBeenCalledWith("voiceQuestionsShortened", 2);
    expect(onTruncation).toHaveBeenCalledWith("voiceExcerptsShortened", 10);
  });

  it("fails loudly when the host has no DeepSeek research key", async () => {
    await expect(fetchBuyerVoiceSources({
      questions: [question({ id: "q1", queries: ["web design"] })],
      language: "en",
      apiKey: "",
    })).rejects.toThrow("DEEPSEEK_API_KEY is not set");
  });
});
