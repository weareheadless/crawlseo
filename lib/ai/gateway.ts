/**
 * Transport details for the host AI Gateway (Cloudflare AI Gateway's
 * OpenAI-compatible `/compat/chat/completions` endpoint).
 *
 * The gateway is called with one token and the provider keys live inside the
 * gateway, so the caller never sees a provider key. Every gateway call streams,
 * and the SSE stream is assembled back into one completion. The exhausted-account
 * rules and SSE assembly match the other apps (`headless-platform`'s `llm.ts`
 * and editorial's `llm.py`) on purpose.
 */

// Two of the upstream gateways sit behind Cloudflare and refuse non-browser
// agents with 1010; a browser-shaped user agent keeps the request transparent.
export const GATEWAY_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const GATEWAY_REQUEST_TIMEOUT_MS = "1800000";

const EXHAUSTED_HINTS = [
  "insufficient balance",
  "insufficient_quota",
  "balance is empty",
  "out of credits",
  "quota",
  "free usage limit",
  "rate limit",
  "rate_limit",
  "too many requests",
  "credit",
  "billing",
  "model_not_in_plan",
  "model is unavailable",
  "does not exist",
  "unauthorized",
  "invalid api key",
];

const EXHAUSTED_STATUS = new Set([401, 402, 403, 404, 429]);

/** A spent balance or plan allowance is narrower than an account refusal. */
export function isGatewayCreditExhausted(status: number | undefined, body: string): boolean {
  if (status !== undefined && ![400, 402, 429].includes(status)) return false;
  const text = body.toLowerCase().replace(/[_-]+/g, " ");
  if (/in flight budget exhausted|in flight requests settle/.test(text)) return false;
  return status === 402 ||
    /\b(insufficient (credits?|balance|quota|funds)|out of credits?|no credits? (left|remaining)|credit balance exhausted|balance is empty|credits? exhausted|exceeded your current quota|opencode go usage limit reached)\b/.test(text);
}

/**
 * Is this the provider's account problem (so the next account may answer), or
 * is the request itself wrong (a plain 400 would be refused by every account)?
 */
export function isGatewayExhausted(status: number, body: string): boolean {
  const text = (body || "").toLowerCase();
  // Model entitlement is account-specific and does not establish spent credit.
  const unsupportedModel = status === 400 &&
    (/"code"\s*:\s*"unsupported_model"/.test(text) || /\bmodel \S+ isn't included in opencode go\b/.test(text));
  const unsupportedImage =
    status === 400 &&
    /\b(image|vision|multimodal|content[- ]type)\b/.test(text) &&
    /\b(unsupported|not supported|not enabled|does not support|cannot|can't|invalid|only accepts|must be)\b/.test(text);
  return (
    unsupportedImage || unsupportedModel ||
    EXHAUSTED_HINTS.some((hint) => text.includes(hint)) ||
    EXHAUSTED_STATUS.has(status) ||
    status >= 500
  );
}

export function gatewayHeaders(token: string, providerName: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": GATEWAY_USER_AGENT,
    "cf-aig-authorization": `Bearer ${token}`,
    "cf-aig-collect-log": "false",
    "cf-aig-request-timeout": GATEWAY_REQUEST_TIMEOUT_MS,
  };
  const provider = providerName.toUpperCase();
  if (provider === "OPENCODE") {
    // opencode-go asks for a per-request trace id; it carries no credential.
    headers["x-opencode-session"] = `crawlseo-${crypto.randomUUID().replace(/-/g, "")}`;
  }
  if (provider === "COMMANDCODE") {
    // CommandCode refuses a request without a session id (HTTP 400
    // session_id_required); each request is its own conversation here.
    headers["commandcode-session-id"] = `crawlseo-${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return headers;
}

export type GatewayUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number | { total_cost?: number };
  total_cost?: number;
  [key: string]: unknown;
};

export type GatewayAssembled = {
  message: Record<string, unknown>;
  finishReason: string | null;
  usage: GatewayUsage | null;
};

type StreamEvent = {
  choices?: { delta?: Record<string, unknown>; message?: unknown; finish_reason?: string | null }[];
  usage?: GatewayUsage;
  error?: unknown;
};

/** Collect an OpenAI-style SSE stream into one completion body. */
export function assembleSse(chunks: string | Iterable<string>): GatewayAssembled {
  const text = typeof chunks === "string" ? chunks : Array.from(chunks).join("");
  const content: string[] = [];
  const toolCalls = new Map<number, { id?: string; type?: string; function?: { name?: string; arguments?: string } }>();
  let message: Record<string, unknown> | null = null;
  let finishReason: string | null = null;
  let usage: GatewayUsage | null = null;
  let done = false;

  const consume = (event: string) => {
    const dataLines = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (!dataLines.length) return;
    const payload = dataLines.filter(Boolean).join("\n");
    if (payload === "[DONE]") {
      done = true;
      return;
    }
    let parsed: StreamEvent;
    try {
      parsed = JSON.parse(payload) as StreamEvent;
    } catch {
      throw new Error("unreadable stream event");
    }
    if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
      throw new Error(String((parsed.error as { message?: string }).message ?? parsed.error));
    }
    if (parsed.usage) usage = parsed.usage;
    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (delta) {
      if (typeof delta.content === "string") content.push(delta.content);
      if (typeof delta.role === "string") message = { ...(message ?? {}), role: delta.role };
      if (Array.isArray(delta.tool_calls)) {
        for (const raw of delta.tool_calls as Record<string, unknown>[]) {
          const index = typeof raw.index === "number" ? raw.index : 0;
          const existing = toolCalls.get(index) ?? { function: { name: "", arguments: "" } };
          if (typeof raw.id === "string") existing.id = raw.id;
          if (typeof raw.type === "string") existing.type = raw.type;
          const fn = raw.function as { name?: string; arguments?: string } | undefined;
          if (fn) {
            existing.function = existing.function ?? { name: "", arguments: "" };
            if (typeof fn.name === "string") existing.function.name = (existing.function.name ?? "") + fn.name;
            if (typeof fn.arguments === "string") existing.function.arguments = (existing.function.arguments ?? "") + fn.arguments;
          }
          toolCalls.set(index, existing);
        }
      }
    }
    if (choice.message && typeof choice.message === "object") {
      const full = choice.message as Record<string, unknown>;
      message = { ...(message ?? {}), ...full };
      if (Array.isArray(full.tool_calls)) {
        (full.tool_calls as Record<string, unknown>[]).forEach((call, index) => {
          toolCalls.set(index, call as { id?: string; type?: string; function?: { name?: string; arguments?: string } });
        });
      }
      if (typeof full.content === "string") content.push(full.content);
    }
  };

  let buffer = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  while (!done && buffer.includes("\n\n")) {
    const index = buffer.indexOf("\n\n");
    const event = buffer.slice(0, index);
    buffer = buffer.slice(index + 2);
    consume(event);
  }
  if (!done && buffer.trim()) consume(buffer);
  if (!done && finishReason === null && !toolCalls.size) throw new Error("stream ended before completion");

  const base = (message ?? {}) as Record<string, unknown>;
  const assembled: Record<string, unknown> = {
    ...base,
    role: (base.role as string | undefined) ?? "assistant",
    content: content.length ? content.join("") : ((base.content as string | null | undefined) ?? ""),
  };
  if (toolCalls.size) {
    assembled.tool_calls = [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => call);
  }
  return { message: assembled, finishReason, usage };
}
