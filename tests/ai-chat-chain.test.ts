import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatError, chatJson, type ChatConfig } from "@/lib/ai/chat";
import { llmChainConfigs, parseLlmEnv } from "@/lib/ai/provider-chain";

const commandcode: ChatConfig = {
  apiKey: "cc",
  baseUrl: "https://api.commandcode.ai/provider/v1",
  model: "deepseek/deepseek-v4.1-flash",
  provider: "COMMANDCODE",
};

const openrouter: ChatConfig = {
  apiKey: "or",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "deepseek/deepseek-v4.1-flash",
};

const opencode: ChatConfig = {
  apiKey: "oc",
  baseUrl: "https://opencode.ai/inference/openai/v1",
  model: "deepseek-v4.1-flash",
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function success(content: string): Response {
  return jsonResponse(200, {
    choices: [{ message: { content }, finish_reason: "stop" }],
  });
}

function outOfCredit(): Response {
  return jsonResponse(402, { error: { message: "insufficient_quota", type: "billing_error" } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chatJson account chain", () => {
  it("moves through the chain until an account answers", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(outOfCredit())
      .mockResolvedValueOnce(jsonResponse(401, { error: { message: "api_key_expired" } }))
      .mockResolvedValueOnce(success('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);

    const attempts: Array<{ status: string; model?: string }> = [];
    const result = await chatJson({
      config: commandcode,
      chain: [commandcode, openrouter, opencode],
      system: "system",
      user: "user",
      attempts: 1,
      onAttempt: (record) => attempts.push(record),
    });

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://api.commandcode.ai/provider/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
      "https://opencode.ai/inference/openai/v1/chat/completions",
    ]);
    expect(attempts.map((record) => record.model)).toEqual([
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash",
      "deepseek-v4.1-flash",
    ]);
  });

  it("falls through after CommandCode's HTTP 400 insufficient-credit refusal", async () => {
    const refusal = jsonResponse(400, {
      error: { message: "Insufficient credits. Please top up your account." },
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(refusal)
      .mockResolvedValueOnce(success('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);

    await expect(chatJson({
      config: commandcode,
      chain: [commandcode, openrouter],
      system: "system",
      user: "user",
      attempts: 1,
    })).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://api.commandcode.ai/provider/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });

  it("does not spend the next account on a bad request and names the provider's text", async () => {
    vi.resetModules();
    const fresh = await import("@/lib/ai/chat");
    const body = JSON.stringify({ error: { message: "session_id_required" } });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(body, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await fresh.chatJson({
      config: commandcode,
      chain: [commandcode, openrouter, opencode],
      system: "system",
      user: "user",
      attempts: 1,
    }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(fresh.ChatError);
    expect((error as Error).message).toBe(
      `COMMANDCODE (https://api.commandcode.ai/provider/v1) returned HTTP 400: ${body}`
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("carries at most the first 300 characters of a direct error body", async () => {
    const body = "y".repeat(450);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 400 })));

    const error = await chatJson({
      config: commandcode,
      chain: [commandcode],
      system: "system",
      user: "user",
      attempts: 1,
    }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(ChatError);
    expect((error as Error).message).toContain(
      "COMMANDCODE (https://api.commandcode.ai/provider/v1) returned HTTP 400: "
    );
    expect((error as Error).message).toContain(body.slice(0, 300));
    expect((error as Error).message).not.toContain(body.slice(0, 301));
  });

  it("retries an in-flight budget reservation instead of failing the account", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(402, {
        error: { code: "in_flight_budget_exhausted", message: "Retry after in-flight requests settle." },
      }))
      .mockResolvedValueOnce(success('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);

    const pending = chatJson({
      config: openrouter,
      chain: [openrouter],
      system: "system",
      user: "user",
      attempts: 2,
    });
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(pending).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports every account when every account refuses", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(outOfCredit())
      .mockResolvedValueOnce(outOfCredit())
      .mockResolvedValueOnce(outOfCredit());
    vi.stubGlobal("fetch", fetchMock);

    const error = await chatJson({
      config: commandcode,
      chain: [commandcode, openrouter, opencode],
      system: "system",
      user: "user",
      attempts: 1,
    }).catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(ChatError);
    expect(error).toMatchObject({ billing: true });
    expect((error as Error).message).toContain("Every model account refused");
    expect((error as Error).message).toContain("https://api.commandcode.ai/provider/v1");
    expect((error as Error).message).toContain("https://openrouter.ai/api/v1");
    expect((error as Error).message).toContain("https://opencode.ai/inference/openai/v1");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("sends CommandCode's low reasoning effort by default and a shell override when set", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(success('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);
    await chatJson({
      config: { ...commandcode, reasoningEffort: "low" },
      chain: [{ ...commandcode, reasoningEffort: "low" }],
      system: "system",
      user: "user",
      attempts: 1,
    });
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.reasoning_effort).toBe("low");

    const configs = llmChainConfigs({ env: {}, read: () => "COMMANDCODE=cc\nOPENCODE=oc\n" });
    expect(configs.find((config) => config.provider === "COMMANDCODE")?.reasoningEffort).toBe("low");
    expect(configs.filter((config) => config.provider !== "COMMANDCODE").every((config) => config.reasoningEffort === undefined)).toBe(true);
    const override = llmChainConfigs({
      env: { LLM_COMMANDCODE_REASONING_EFFORT: "off" },
      read: () => "COMMANDCODE=cc\n",
    });
    expect(override.find((config) => config.provider === "COMMANDCODE")?.reasoningEffort).toBe("off");
  });

  it("uses the explicit config followed by the host chain by default", async () => {
    // The host file is pointed at a missing path so this test proves the order
    // without reading the shared credentials on this machine.
    vi.stubEnv("LLM_ENV_FILE", "/nonexistent/llm.env");
    const fetchMock = vi.fn().mockResolvedValueOnce(outOfCredit());
    vi.stubGlobal("fetch", fetchMock);

    await expect(chatJson({
      config: commandcode,
      system: "system",
      user: "user",
      attempts: 1,
    })).rejects.toMatchObject({ billing: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("host LLM chain", () => {
  it("parses the shared key file without keeping quotes or comments", () => {
    expect(parseLlmEnv(`
# host accounts
COMMANDCODE="cc"
OPENROUTER='or'
OPENCODE=oc
`)).toEqual({ COMMANDCODE: "cc", OPENROUTER: "or", OPENCODE: "oc" });
  });

  it("returns the four accounts in the shared router's order", () => {
    const configs = llmChainConfigs({
      env: {},
      read: () => "COMMANDCODE=cc\nOPENROUTER=or\nOPENCODE=oc\nOPEN_DESIGN=od\n",
    });
    expect(configs.map((config) => config.provider)).toEqual(["OPENCODE", "OPEN_DESIGN", "COMMANDCODE", "OPENROUTER"]);
    expect(configs.map((config) => config.model)).toEqual([
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash",
    ]);
    expect(configs.map((config) => config.gatewayPrefix)).toEqual([
      "custom-opencode-go",
      "custom-open-design",
      "custom-commandcode",
      "openrouter",
    ]);
  });

  it("skips an account with no key and applies host overrides", () => {
    const configs = llmChainConfigs({
      env: {
        LLM_OPENROUTER_BASE_URL: "https://openrouter.example/v1/",
        LLM_OPENROUTER_MODEL: "deepseek/override",
      },
      read: () => "COMMANDCODE=\nOPENROUTER=or\n",
    });
    expect(configs).toEqual([{
      apiKey: "or",
      baseUrl: "https://openrouter.example/v1",
      model: "deepseek/override",
      provider: "OPENROUTER",
      gatewayPrefix: "openrouter",
    }]);
  });

  it("returns no accounts when the host file is absent", () => {
    expect(llmChainConfigs({ read: () => { throw new Error("missing"); } })).toEqual([]);
  });
});

describe("router memory", () => {
  it("starts the next call at the account that answered", async () => {
    vi.resetModules();
    const { chatJson: freshChatJson } = await import("@/lib/ai/chat");
    const one: ChatConfig = { apiKey: "one", baseUrl: "https://one.test/v1", model: "one" };
    const two: ChatConfig = { apiKey: "two", baseUrl: "https://two.test/v1", model: "two" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(outOfCredit())
      .mockResolvedValueOnce(success('{"n":1}'))
      .mockResolvedValueOnce(success('{"n":2}'));
    vi.stubGlobal("fetch", fetchMock);

    await freshChatJson({ config: one, chain: [one, two], system: "s", user: "u", attempts: 1 });
    await freshChatJson({ config: one, chain: [one, two], system: "s", user: "u", attempts: 1 });

    // The first call pays for discovering that `one` is empty; the second starts
    // at `two` because it answered.
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://one.test/v1/chat/completions",
      "https://two.test/v1/chat/completions",
      "https://two.test/v1/chat/completions",
    ]);
  });
});
