import { afterEach, describe, expect, it, vi } from "vitest";

import { assembleSse, isGatewayExhausted } from "@/lib/ai/gateway";
import { analystLlmChainConfigs, gatewayModelName, llmChainConfigs } from "@/lib/ai/provider-chain";
import { contentWriterConfig } from "@/lib/ai-seo/writer";

const GATEWAY_URL = "https://gateway.test/v1/acct/weareheadless";
const GATEWAY_TOKEN = "gw-token-fake-0123456789";

function sse(content: string, opts: { done?: boolean; finish?: string | null; usage?: unknown; extra?: string } = {}): string {
  const chunks = [
    JSON.stringify({ choices: [{ delta: { role: "assistant" } }] }),
    JSON.stringify({ choices: [{ delta: { content: content.slice(0, Math.max(1, Math.floor(content.length / 2))) } }] }),
    JSON.stringify({ choices: [{ delta: { content: content.slice(Math.max(1, Math.floor(content.length / 2))) } }] }),
  ];
  let out = chunks.map((chunk) => `data: ${chunk}\n\n`).join("");
  if (opts.extra) out += opts.extra;
  if (opts.finish !== null) {
    out += `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: opts.finish ?? "stop" }],
      usage: opts.usage ?? { prompt_tokens: 11, completion_tokens: 7, cost: 0.0000123 },
    })}\n\n`;
  }
  if (opts.done !== false) out += "data: [DONE]\n\n";
  return out;
}

function gatewayEnv(): void {
  vi.stubEnv("AI_GATEWAY_URL", GATEWAY_URL);
  vi.stubEnv("AI_GATEWAY_TOKEN", GATEWAY_TOKEN);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AI Gateway provider chain configuration", () => {
  it("uses the shared order, one gateway token, and each provider's gateway prefix", () => {
    const configs = llmChainConfigs({
      env: { AI_GATEWAY_URL: `${GATEWAY_URL}/`, AI_GATEWAY_TOKEN: GATEWAY_TOKEN },
      read: () => {
        throw new Error("the key file must not be read in gateway mode");
      },
    });
    expect(configs.map((config) => config.provider)).toEqual([
      "OPENCODE",
      "OPEN_DESIGN",
      "COMMANDCODE",
      "OPENROUTER",
    ]);
    expect(configs.map((config) => gatewayModelName(config))).toEqual([
      "custom-opencode-go/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
      "custom-commandcode/deepseek/deepseek-v4.1-flash",
      "openrouter/deepseek/deepseek-v4.1-flash",
    ]);
    for (const config of configs) {
      expect(config.gateway).toBe(true);
      expect(config.apiKey).toBe(GATEWAY_TOKEN);
      expect(config.baseUrl).toBe(GATEWAY_URL);
    }
  });

  it("keeps the per-key fallback only when the gateway env is absent", () => {
    const configs = llmChainConfigs({
      env: {},
      read: () => "OPENCODE=oc\nCOMMANDCODE=cc\n",
    });
    expect(configs.map((config) => config.provider)).toEqual(["OPENCODE", "COMMANDCODE"]);
    expect(configs.every((config) => !config.gateway)).toBe(true);
    expect(configs[0]?.apiKey).toBe("oc");
  });

  it("selects a shared strong analyst model per provider, with env overrides", () => {
    const configs = analystLlmChainConfigs({
      env: { AI_GATEWAY_URL: GATEWAY_URL, AI_GATEWAY_TOKEN: GATEWAY_TOKEN },
    });
    expect(configs.map((config) => `${config.provider}=${config.model}`)).toEqual([
      "OPENCODE=deepseek-v4.1-flash",
      "OPEN_DESIGN=gpt-6.2-sol",
      "COMMANDCODE=deepseek/deepseek-v4.1-flash",
      "OPENROUTER=openai/gpt-6.2-sol",
    ]);
    const shared = analystLlmChainConfigs({
      env: {
        AI_GATEWAY_URL: GATEWAY_URL,
        AI_GATEWAY_TOKEN: GATEWAY_TOKEN,
        ANALYST_LLM_MODEL: "shared-model",
        ANALYST_LLM_OPENROUTER_MODEL: "openrouter-only",
      },
    });
    expect(shared.map((config) => config.model)).toEqual([
      "shared-model",
      "shared-model",
      "shared-model",
      "openrouter-only",
    ]);
    // An overridden model has no known ceiling, so it keeps the provider default.
    expect(shared.every((config) => config.maxOutputTokens === undefined)).toBe(true);
  });

  it("sends the documented output ceiling only for known models on subscription providers", () => {
    const configs = analystLlmChainConfigs({
      env: { AI_GATEWAY_URL: GATEWAY_URL, AI_GATEWAY_TOKEN: GATEWAY_TOKEN },
    });
    expect(Object.fromEntries(configs.map((config) => [config.provider, config.maxOutputTokens]))).toEqual({
      OPENCODE: 384_000,
      OPEN_DESIGN: undefined,
      COMMANDCODE: 384_000,
      OPENROUTER: undefined,
    });
  });

  it("applies the documented output ceiling to the writer config used by story-map calls", () => {
    gatewayEnv();
    vi.stubEnv("CONTENT_LLM_API_KEY", "");
    const config = contentWriterConfig();
    expect(config).toMatchObject({
      provider: "OPENCODE",
      model: "deepseek-v4.1-flash",
      gateway: true,
      maxOutputTokens: 384_000,
    });
  });
});

describe("SSE assembly and exhausted-account rules", () => {
  it("joins content chunks, keeps finish_reason and usage, and ignores events after [DONE]", () => {
    const raw = sse('{"ok":true}') + `data: ${JSON.stringify({ choices: [{ delta: { content: "ignored" } }] })}\n\n`;
    const result = assembleSse(raw);
    expect(result.message.content).toBe('{"ok":true}');
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, cost: 0.0000123 });
  });

  it("assembles streamed tool calls by index", () => {
    const first = JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"p' } }] } }],
    });
    const second = JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ath":"a"}' } }] } }],
    });
    const raw =
      `data: ${first}\n\n` +
      `data: ${second}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n` +
      "data: [DONE]\n\n";
    const result = assembleSse(raw);
    expect(result.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
    ]);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("throws on a mid-stream error or a stream closed without a finish", () => {
    const errorEvent =
      sse('{"half":true}', { done: false, finish: null }) +
      `data: ${JSON.stringify({ error: { message: "upstream reset" } })}\n\n`;
    expect(() => assembleSse(errorEvent)).toThrow(/upstream reset/);
    const truncated = sse('{"half":true}', { done: false, finish: null });
    expect(() => assembleSse(truncated)).toThrow(/stream ended/);
  });

  it("treats account, quota, rate-limit and server failures as exhaustible, but not a plain 400", () => {
    for (const status of [401, 402, 403, 404, 429, 500, 503]) {
      expect(isGatewayExhausted(status, "{}")).toBe(true);
    }
    expect(isGatewayExhausted(400, "invalid request schema")).toBe(false);
    expect(isGatewayExhausted(400, "Model example isn't included in OpenCode Go.")).toBe(true);
    expect(isGatewayExhausted(400, '{"error":{"code":"unsupported_model"}}')).toBe(true);
    expect(isGatewayExhausted(402, "")).toBe(true);
    expect(isGatewayExhausted(400, "insufficient balance")).toBe(true);
    expect(isGatewayExhausted(400, "vision image input is not supported")).toBe(true);
  });
});

describe("chatJson through the AI Gateway", () => {
  it("calls the compat endpoint with gateway auth headers, prefixed model, stream true and SSE parsing", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response(sse('{"ok":true}'), { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const usages: Array<{ provider?: string; model: string; promptTokens: number; completionTokens: number; costMicros?: number }> = [];

    const result = await chatJson({
      system: "system",
      user: "user",
      attempts: 1,
      onUsage: (usage) => usages.push(usage),
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${GATEWAY_URL}/compat/chat/completions`);
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("cf-aig-authorization")).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cf-aig-collect-log")).toBe("false");
    expect(headers.get("cf-aig-request-timeout")).toBe("1800000");
    expect(headers.get("user-agent")?.startsWith("Mozilla/5.0")).toBe(true);
    expect(headers.get("x-opencode-session")?.startsWith("crawlseo-")).toBe(true);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe("custom-opencode-go/deepseek-v4.1-flash");
    expect(body.stream).toBe(true);
    expect(usages).toEqual([{ provider: "OPENCODE", model: "deepseek-v4.1-flash", promptTokens: 11, completionTokens: 7, costMicros: 12 }]);
  });

  it("falls through 429, 402 and 5xx accounts in order and asks OpenRouter for usage", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const bodies: Array<Record<string, unknown>> = [];
    const calls: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      calls.push(init);
      if (calls.length === 1) return new Response("slow down", { status: 429 });
      if (calls.length === 2) return new Response(JSON.stringify({ error: { message: "insufficient_quota" } }), { status: 402 });
      if (calls.length === 3) return new Response("upstream down", { status: 503 });
      return new Response(sse('{"ok":true}'), { status: 200 });
    }));
    const answered: Array<string | undefined> = [];

    const result = await chatJson({
      system: "s",
      user: "u",
      attempts: 1,
      onUsage: (usage) => answered.push(usage.provider),
    });

    expect(result).toEqual({ ok: true });
    expect(bodies.map((body) => body.model)).toEqual([
      "custom-opencode-go/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
      "custom-commandcode/deepseek/deepseek-v4.1-flash",
      "openrouter/deepseek/deepseek-v4.1-flash",
    ]);
    expect(bodies[3]!.usage).toEqual({ include: true });
    expect(answered).toEqual(["OPENROUTER"]);
    // Only opencode gets the opencode session header; CommandCode needs its own.
    expect(new Headers(calls[0]!.headers).get("x-opencode-session")?.startsWith("crawlseo-")).toBe(true);
    expect(new Headers(calls[1]!.headers).get("x-opencode-session")).toBeNull();
    expect(new Headers(calls[0]!.headers).get("commandcode-session-id")).toBeNull();
    expect(new Headers(calls[2]!.headers).get("commandcode-session-id")?.startsWith("crawlseo-")).toBe(true);
    expect(new Headers(calls[3]!.headers).get("commandcode-session-id")).toBeNull();
  });

  it("awaits local authority on account fallback and never retries a rejected guard", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn().mockResolvedValueOnce(new Response("insufficient_quota", { status: 402 }));
    vi.stubGlobal("fetch", calls);
    const beforeAttempt = vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("lease verification timeout"));
    await expect(chatJson({
      chain: analystLlmChainConfigs(), system: "s", user: "u", beforeAttempt,
    })).rejects.toThrow("lease verification timeout");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
  });

  it.each([
    [402, "insufficient_quota", 503, "unavailable"],
    [429, "OpenCode Go usage limit reached", 401, "unauthorized"],
    [429, "rate limit", 400, "You have insufficient credits to make this request"],
    [429, "credit_balance_exhausted", 402, "out of credits"],
    [200, 'data: {"error":{"message":"insufficient balance"}}\n\n', 429, "rate limited"],
  ] as const)("tries OpenKodo once on a spent account (%s %s, %s %s)", async (oc, ocBody, cc, ccBody) => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn()
      .mockResolvedValueOnce(new Response(ocBody, { status: oc }))
      .mockResolvedValueOnce(new Response("no balance", { status: 402 }))
      .mockResolvedValueOnce(new Response(ccBody, { status: cc }))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')));
    vi.stubGlobal("fetch", calls);
    const beforeAttempt = vi.fn();
    const providers: (string | undefined)[] = [];
    const onUsage = vi.fn();
    const chain = analystLlmChainConfigs();
    const input = { chain, system: "s", user: "u", beforeAttempt, onUsage };
    await expect(chatJson({ ...input, onAttempt: r => providers.push(r.provider) })).resolves.toEqual({ ok: true });
    expect(providers).toEqual(["OPENCODE", "OPEN_DESIGN", "COMMANDCODE", "OPENKODO"]);
    expect(beforeAttempt).toHaveBeenCalledTimes(4);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ provider: "OPENKODO", model: "deepseek-v4.1-flash-1214" }));
    const [url, init] = calls.mock.calls[3]!;
    expect(url).toBe(`${GATEWAY_URL}/compat/chat/completions`);
    const headers = new Headers(init.headers);
    expect(headers.get("cf-aig-authorization")).toBe(`Bearer ${GATEWAY_TOKEN}`);
    for (const name of ["authorization", "commandcode-session-id", "x-opencode-session"]) expect(headers.has(name)).toBe(false);
    const payload = JSON.parse(init.body);
    expect(payload.model).toBe("custom-openkodo/deepseek-v4.1-flash-1214");
    expect(payload.stream).toBe(true);
    for (const key of ["max_tokens", "reasoning_effort", "usage"]) expect(payload).not.toHaveProperty(key);
    expect(chain).toHaveLength(4);
    await chatJson(input);
    expect(JSON.parse(calls.mock.calls[4]![1].body).model).toBe("custom-opencode-go/deepseek-v4.1-flash");
  });

  it.each([
    [429, "too many requests"], [429, "rate_limit_exceeded"], [429, "quota per minute exceeded"],
    [402, "in_flight_budget_exhausted"], [402, "insufficient credits until in-flight requests settle"],
    [401, "invalid api key"], [403, "forbidden"], [404, "not found"],
    [400, "vision image input is not supported"], [400, "model_not_in_plan"],
    [503, "billing service unavailable"], [200, sse("", { finish: "length" })],
  ] as const)("keeps ordinary fallthrough for HTTP %s %s", async (status, text) => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn()
      .mockResolvedValueOnce(new Response(text, { status }))
      .mockResolvedValueOnce(new Response("out of credits", { status: 402 }))
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')));
    vi.stubGlobal("fetch", calls);
    await chatJson({ system: "s", user: "u" });
    expect(calls.mock.calls.map(([, init]) => JSON.parse(init.body).model)).toEqual(llmChainConfigs().map(gatewayModelName));
  });

  it("continues to OpenRouter after one failed reserve attempt, even if both accounts ran out", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 402 }))
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(new Response("out of credits", { status: 400 }))
      .mockResolvedValueOnce(new Response(sse("malformed")))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')));
    vi.stubGlobal("fetch", calls);
    const providers: (string | undefined)[] = [];
    await chatJson({ system: "s", user: "u", attempts: 3, onAttempt: r => providers.push(r.provider) });
    expect(providers).toEqual(["OPENCODE", "OPEN_DESIGN", "COMMANDCODE", "OPENKODO", "OPENROUTER"]);
  });

  it("does not expand a pinned Gateway subset", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn(async () => new Response("out of credits", { status: 402 }));
    vi.stubGlobal("fetch", calls);
    await expect(chatJson({ chain: analystLlmChainConfigs().slice(0, 3), system: "s", user: "u" })).rejects.toThrow(/Every model account/);
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("keeps the earlier winner first and requires a new qualifying refusal on every call", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const calls = vi.fn()
      .mockResolvedValueOnce(new Response("out of credits", { status: 402 }))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')))
      .mockResolvedValueOnce(new Response("insufficient balance", { status: 402 }))
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(sse('{"ok":true}')));
    vi.stubGlobal("fetch", calls);
    const input = { system: "s", user: "u" };
    await chatJson(input);
    await chatJson(input);
    expect(calls.mock.calls.map(([, init]) => JSON.parse(init.body).model.split("/")[0])).toEqual([
      "custom-opencode-go", "custom-open-design",
      "custom-open-design", "custom-opencode-go", "custom-commandcode", "openrouter",
    ]);
  });

  it("fails at once on a plain 400 without spending the next account and names the provider's text", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const body = JSON.stringify({ error: { message: "session_id_required" } });
    const fetchMock = vi.fn(async () => new Response(body, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(chatJson({ system: "s", user: "u", attempts: 1 })).rejects.toThrow(
      `OPENCODE returned HTTP 400: ${body}`
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("carries at most the first 300 characters of a gateway error body", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const body = "x".repeat(450);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 422 })));

    const error = await chatJson({ system: "s", user: "u", attempts: 1 }).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("OPENCODE returned HTTP 422: ");
    expect((error as Error).message).toContain(body.slice(0, 300));
    expect((error as Error).message).not.toContain(body.slice(0, 301));
  });

  it("stays on the account that last answered across calls (a tool loop)", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) return new Response("insufficient_quota", { status: 402 });
      return new Response(sse('{"ok":true}'), { status: 200 });
    }));

    await expect(chatJson({ system: "s", user: "u", attempts: 1 })).resolves.toEqual({ ok: true });
    await expect(chatJson({ system: "s", user: "u", attempts: 1 })).resolves.toEqual({ ok: true });

    expect(bodies.map((body) => body.model)).toEqual([
      "custom-opencode-go/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
    ]);
  });

  it("falls through a mid-stream error to the next account", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) {
        return new Response(
          sse('{"half":true}', { done: false, finish: null }) +
            `data: ${JSON.stringify({ error: { message: "reset" } })}\n\n`,
          { status: 200 }
        );
      }
      return new Response(sse('{"ok":true}'), { status: 200 });
    }));

    await expect(chatJson({ system: "s", user: "u", attempts: 1 })).resolves.toEqual({ ok: true });
    expect(bodies.map((body) => body.model)).toEqual([
      "custom-opencode-go/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
    ]);
  });

  it("moves to the next account when an account stops at its output limit", async () => {
    // CommandCode's provider API ends every answer at 65,536 tokens whatever
    // max_tokens asks for; an account with a higher limit may still answer.
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      bodies.push(JSON.parse(String(init.body)));
      if (bodies.length === 1) return new Response(sse(" ", { finish: "length" }), { status: 200 });
      if (bodies.length === 2) return new Response(sse('{"jobs":[{"slug":"a"', { finish: "length" }), { status: 200 });
      return new Response(sse('{"ok":true}'), { status: 200 });
    }));

    await expect(chatJson({ system: "s", user: "u", attempts: 3 })).resolves.toEqual({ ok: true });
    // Each account is asked once: the same account would stop at the same limit.
    expect(bodies.map((body) => body.model)).toEqual([
      "custom-opencode-go/deepseek-v4.1-flash",
      "custom-open-design/deepseek-v4.1-flash",
      "custom-commandcode/deepseek/deepseek-v4.1-flash",
    ]);
  });
});

describe("gateway stream timeout", () => {
  function slowStream(body: string, gapMs: number, parts: number, signal?: AbortSignal | null): Response {
    const size = Math.ceil(body.length / parts);
    let index = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index >= body.length) { controller.close(); return; }
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        if (signal?.aborted) { controller.error(signal.reason); return; }
        controller.enqueue(encoder.encode(body.slice(index, index + size)));
        index += size;
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  it("keeps a stream that is still sending past the timeout", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) =>
      slowStream(sse('{"ok":true}'), 40, 8, init.signal)));
    // 8 gaps of 40 ms = 320 ms in total, each gap well under the 150 ms limit.
    await expect(chatJson({ system: "s", user: "u", attempts: 1, timeoutMs: 150 })).resolves.toEqual({ ok: true });
  });

  it("gives up on a stream that goes silent", async () => {
    gatewayEnv();
    vi.resetModules();
    const { chatJson } = await import("@/lib/ai/chat");
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) =>
      slowStream(sse('{"ok":true}'), 300, 2, init.signal)));
    await expect(chatJson({ system: "s", user: "u", attempts: 1, timeoutMs: 100 })).rejects.toThrow();
  });
});
