import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chatJson, ChatError } from "@/lib/ai/chat";

const config = { apiKey: "k", baseUrl: "https://llm.test/v1", model: "m" };

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("chat client backoff", () => {
  beforeEach(() => {
    // This file tests one account's retry policy, not the host router. A missing
    // chain file keeps the account under test as the only one.
    vi.stubEnv("LLM_ENV_FILE", "/nonexistent/llm.env");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [{ cost: 0 }, 0], [{ cost: 0.000123 }, 123], [{ total_cost: 0.000123 }, 123],
    [{ cost: { total_cost: 0.000123 } }, 123], [{}, undefined],
  ] as const)("preserves reported costs for %j", async (usage, expected) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: '{"ok":true}' } }], usage,
    }));
    const onUsage = vi.fn();
    await chatJson({ config, system: "s", user: "u", onUsage });
    expect(onUsage.mock.calls[0][0].costMicros).toBe(expected);
  });

  it("retries a 429 and returns the parsed object", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("busy", { status: 429, headers: { "retry-after": "0.001" } }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));

    const result = await chatJson({ config, system: "s", user: "u", attempts: 3 });
    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after the attempt budget with the provider's status", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("busy", { status: 429, headers: { "retry-after": "0.001" } }));

    await expect(chatJson({ config, system: "s", user: "u", attempts: 2 })).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 400", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("bad", { status: 400 }));
    await expect(chatJson({ config, system: "s", user: "u", attempts: 4 })).rejects.toBeInstanceOf(ChatError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not send max_tokens in the direct request body", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));

    await expect(chatJson({ config, system: "s", user: "u" })).resolves.toEqual({ ok: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("maxTokens");
  });

  it("does not send max_tokens in the gateway request body", async () => {
    const gatewayConfig = {
      ...config,
      baseUrl: "https://gateway.test/v1/acct/test",
      gateway: true,
      provider: "OPENROUTER",
      gatewayPrefix: "openrouter",
    };
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    );

    await expect(chatJson({ config: gatewayConfig, chain: [gatewayConfig], system: "s", user: "u" })).resolves.toEqual({ ok: true });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://gateway.test/v1/acct/test/compat/chat/completions");
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("maxTokens");
  });

  it("sends a config's documented output ceiling as max_tokens through the gateway", async () => {
    const gatewayConfig = {
      ...config,
      baseUrl: "https://gateway.test/v1/acct/test",
      gateway: true,
      provider: "OPENCODE",
      maxOutputTokens: 384_000,
    };
    const sse = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    );
    await expect(chatJson({ config: gatewayConfig, chain: [gatewayConfig], system: "s", user: "u" })).resolves.toEqual({ ok: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.max_tokens).toBe(384_000);
  });

  it("does not retry an empty answer that stopped at the output limit", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse({ choices: [{ message: { content: "" }, finish_reason: "length" }] })
    );

    await expect(chatJson({ config, system: "s", user: "u", attempts: 3 })).rejects.toThrow(/empty response/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks the same account once more with reasoning off when reasoning ran to the output limit", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "" }, finish_reason: "length" }] }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }] }));
    const thinking = { ...config, reasoningEffort: "low" };

    await expect(chatJson({ config: thinking, chain: [thinking], system: "s", user: "u", attempts: 3 })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>);
    expect(bodies.map((body) => body.reasoning_effort)).toEqual(["low", "off"]);
  });

  it("does not retry a truncated JSON answer", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse({ choices: [{ message: { content: '{"proposals":[{"title":"a"' }, finish_reason: "length" }] })
    );

    await expect(chatJson({ config, system: "s", user: "u", attempts: 3 })).rejects.toThrow(/truncated JSON/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("recovers JSON wrapped in prose", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'Here you go:\n{"a":1}\nThanks' } }] })
    );
    await expect(chatJson({ config, system: "s", user: "u" })).resolves.toEqual({ a: 1 });
  });

  it("accepts an answer the gateway wrote twice in one content string", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse({ choices: [{ message: { content: '{"tool_calls":[{"tool":"read_page"}]}\n\n{"tool_calls":[{"tool":"read_page"}]}' } }] })
      );
    await expect(chatJson({ config, system: "s", user: "u" })).resolves.toEqual({
      tool_calls: [{ tool: "read_page" }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries when the repeated halves differ", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: '{"a":1}\n{"a":2}' } }] })
      )
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"a":2}' } }] }));
    await expect(chatJson({ config, system: "s", user: "u", attempts: 2 })).resolves.toEqual({ a: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 429 that means the key is out of credit", async () => {
    // OpenRouter answers an exhausted balance with HTTP 429 and
    // `code: "credit_balance_exhausted"`, not 402. Treating it as a rate limit
    // spent four attempts and minutes of backoff to report a condition no delay
    // can fix, and the run surfaced it as a model problem.
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message: "You have no credits remaining. Add credits to continue using the API.",
            type: "insufficient_quota",
            code: "credit_balance_exhausted",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } }
      )
    );

    const error = (await chatJson({ config, system: "s", user: "u", attempts: 4 }).catch((thrown) => thrown)) as ChatError;
    expect(error).toBeInstanceOf(ChatError);
    expect(error.billing).toBe(true);
    expect(error.message).toMatch(/no credit/);
    // One call: no backoff, because waiting cannot add credit.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still retries a plain 429, which is a rate limit", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "0.001" } }))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"ok":true}' } }] }));

    await expect(chatJson({ config, system: "s", user: "u", attempts: 3 })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
