/**
 * Chat-completions client with backoff, used by research synthesis and business
 * knowledge extraction.
 *
 * Every call walks the host provider chain (`provider-chain.ts`): through the
 * Cloudflare AI Gateway when `AI_GATEWAY_URL` and `AI_GATEWAY_TOKEN` are set,
 * otherwise the old per-provider keys from `/SOCIAL/configs/llm.env`.
 *
 * The provider rate-limits (HTTP 429) under bursts, and the previous code treated
 * that as terminal: a research run failed with "rate-limited" after a single
 * attempt. This retries 429/5xx with exponential backoff and jitter, honours
 * `Retry-After`, and serialises calls in-process so a run does not open several
 * requests at once.
 */
import { llmChainConfigs, gatewayModelName, openKodoFallback, withOutputCeiling } from "@/lib/ai/provider-chain";
import { ChatDispatchError } from "@/lib/ai/dispatch-error";
import { assembleSse, gatewayHeaders, isGatewayCreditExhausted, isGatewayExhausted } from "@/lib/ai/gateway";

export type ChatConfig = {
  apiKey: string;
  baseUrl: string;
  model: string;
  /** Provider id in the chain, including any conditional Gateway fallback. */
  provider?: string;
  /** True when apiKey is the AI Gateway token and baseUrl the gateway URL. */
  gateway?: boolean;
  /** Prefix for an AI Gateway model name. */
  gatewayPrefix?: string;
  /** Preserve a specialist's model when the conditional reserve activates. */
  reserveModel?: string;
  /**
   * The model's own documented output ceiling, sent as `max_tokens`. Omitting
   * `max_tokens` does not mean "no limit": a provider applies its own default,
   * and a reasoning model can spend all of it thinking and return nothing
   * (`finish_reason: length`). Sending the model's ceiling removes that hidden
   * default; it is never a budget chosen for the task. Unset where a provider
   * reserves credit against `max_tokens` (metered accounts) or the ceiling is
   * unknown.
   */
  maxOutputTokens?: number;
  /**
   * Reasoning effort for a provider that accepts `reasoning_effort` (CommandCode
   * takes off|low|medium|high|xhigh|max). Unset leaves the provider default.
   */
  reasoningEffort?: string;
};

export type ChatAttemptRecord = {
  attempt: number;
  status: "ok" | "error";
  error?: string;
  /** Raw provider text when one was available, even for a failed attempt. */
  responseText?: string | null;
  /** The model that actually answered or refused this attempt. */
  model?: string;
  /** The provider account that answered or refused this attempt. */
  provider?: string;
};

export type ChatJsonInput = {
  /** Explicit account; when omitted the host chain is used. */
  config?: ChatConfig;
  /**
   * The ordered accounts to try. Defaults to the host chain (AI Gateway when
   * configured, otherwise `/SOCIAL/configs/llm.env`) in its shared order
   * (opencode → open-design → commandcode → conditional OpenKodo → openrouter). An account that
   * refuses for billing, an expired key or an unusable model moves to the next
   * one; a bad request does not.
   */
  chain?: ChatConfig[];
  system: string;
  user: string;
  /**
   * A complete conversation, for a run that must carry earlier turns (a tool
   * loop). When present it replaces `system` and `user`; the retry, backoff and
   * JSON handling are the same, so a caller never reimplements them.
   */
  messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number;
  timeoutMs?: number;
  /** Total attempts including the first. */
  attempts?: number;
  /** Absolute epoch-millisecond deadline for the whole call, including queue and backoff. */
  deadlineAt?: number;
  /** Ask the provider for a JSON object. Disable for providers that return an empty body in JSON mode. */
  jsonMode?: boolean;
  /**
   * Called with the assistant text instead of the default JSON parser. The
   * writer uses this so its own control-character repair still sees the raw
   * answer while the chain and transport stay shared.
   */
  parseContent?: (content: string, finishReason?: string | null) => unknown;
  /**
   * Called immediately before every transport attempt, inside the serialised
   * queue. Throw to stop before dispatch; the caller uses this to charge a shared
   * budget per actual request.
   */
  beforeAttempt?: () => void | Promise<void>;
  /** Observes every transport attempt, including failures and malformed output. */
  onAttempt?: (record: ChatAttemptRecord) => void;
  /**
   * Token usage the provider reported for the answer. A provider that omits
   * `usage` reports zero, which is a fact about the response, not a guess.
   */
  onUsage?: (usage: ChatUsage) => void;
};

export type ChatUsage = {
  model: string;
  /** Provider account that answered, when the call came from the chain. */
  provider?: string;
  promptTokens: number;
  completionTokens: number;
  /** Reasoning tokens the provider reported inside completionTokens, when reported. */
  reasoningTokens?: number;
  /** What the provider charged for this answer, when it reports a cost. */
  costMicros?: number;
};

export class ChatError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    /**
     * The provider refused for billing, not for load. This is not retryable: no
     * amount of backoff adds credit to the key.
     */
    readonly billing = false,
    /** The account cannot answer this request; the chain may try the next one. */
    readonly fallback = false,
    readonly gatewayCreditExhausted = false
  ) {
    super(message);
    this.name = "ChatError";
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** Serialise calls: one request in flight per process. */
function serialise<T>(task: () => Promise<T>, deadlineAt?: number): Promise<T> {
  const guarded = async (): Promise<T> => {
    if (deadlineAt != null && Date.now() >= deadlineAt) {
      throw new ChatError("The analysis deadline was exceeded before the request could be dispatched");
    }
    return task();
  };
  const next = queue.then(guarded, guarded);
  queue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/** Read a streamed body, re-arming the idle timer on every chunk received. */
async function readStreamWithIdle(response: Response, onChunk: () => void): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk();
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function backoffMs(attempt: number, retryAfterMs?: number): number {
  if (retryAfterMs && retryAfterMs > 0) return Math.min(retryAfterMs, 90_000);
  // Upstream limits are per-minute, so the first retries are short and the later
  // ones wait long enough for a window to reset.
  return Math.min(2 ** attempt * 2_000, 60_000) + Math.floor(Math.random() * 1_000);
}

function providerLabel(config: ChatConfig): string {
  if (config.gateway) return config.provider ?? "gateway";
  return config.baseUrl;
}

/** Name the provider account and endpoint in a transport refusal. */
function providerErrorLabel(config: ChatConfig): string {
  if (config.gateway) return config.provider ?? "gateway";
  return config.provider ? `${config.provider} (${config.baseUrl})` : config.baseUrl;
}

function reasoningTokensFromUsage(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const details = (usage as { completion_tokens_details?: unknown }).completion_tokens_details;
  if (!details || typeof details !== "object") return undefined;
  const count = (details as { reasoning_tokens?: unknown }).reasoning_tokens;
  return typeof count === "number" ? count : undefined;
}

function costMicrosFromUsage(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const row = usage as {
    cost?: unknown;
    total_cost?: unknown;
  };
  let cost: number | undefined;
  if (typeof row.cost === "number") cost = row.cost;
  else if (row.cost && typeof row.cost === "object") {
    const nested = (row.cost as { total_cost?: unknown }).total_cost;
    if (typeof nested === "number") cost = nested;
  } else if (typeof row.total_cost === "number") cost = row.total_cost;
  return cost === undefined ? undefined : Math.round(cost * 1_000_000);
}

/** One chat completion that returns parsed JSON, retrying transient failures. */
async function chatJsonOnce(input: ChatJsonInput, config: ChatConfig): Promise<unknown> {
  const gateway = config.gateway === true;
  const attempts = Math.max(1, Math.min(input.attempts ?? 5, 6));
  let lastError: Error = new ChatError("The model could not be reached");

  const deadlineAt = input.deadlineAt;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let attemptRecorded = false;
    const record = (entry: ChatAttemptRecord): void => {
      attemptRecorded = true;
      input.onAttempt?.({
        model: config.model,
        ...(config.provider ? { provider: config.provider } : {}),
        ...entry,
      });
    };
    try {
      return await serialise(async () => {
        if (deadlineAt != null && Date.now() >= deadlineAt) {
          throw new ChatError("The analysis deadline was exceeded before the request could be dispatched");
        }
        try {
          await input.beforeAttempt?.();
        } catch (error) {
          throw new ChatDispatchError(error);
        }
        if (deadlineAt != null && Date.now() >= deadlineAt) {
          throw new ChatDispatchError("The analysis deadline was exceeded before dispatch");
        }
        const remaining = deadlineAt != null ? Math.max(1, deadlineAt - Date.now()) : (input.timeoutMs ?? 120_000);
        const timeoutMs = Math.max(1, Math.min(input.timeoutMs ?? 120_000, remaining));
        const messages = input.messages ?? [
          { role: "system", content: input.system },
          { role: "user", content: input.user },
        ];

        if (gateway) {
          // A streamed answer is alive as long as bytes keep arriving: the limit is
          // silence (timeoutMs with nothing received), never the length of the answer.
          // The run's own deadline still bounds the whole call.
          const controller = new AbortController();
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          const armIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(
              () => controller.abort(new DOMException(`no data for ${timeoutMs} ms`, "TimeoutError")),
              timeoutMs
            );
          };
          const deadlineTimer = deadlineAt != null
            ? setTimeout(
                () => controller.abort(new DOMException("the analysis deadline was exceeded", "TimeoutError")),
                Math.max(1, deadlineAt - Date.now())
              )
            : undefined;
          const stopTimers = () => {
            if (idleTimer) clearTimeout(idleTimer);
            if (deadlineTimer) clearTimeout(deadlineTimer);
          };
          armIdle();
          let response: Response;
          try {
            response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/compat/chat/completions`, {
              method: "POST",
              headers: gatewayHeaders(config.apiKey, config.provider ?? ""),
              body: JSON.stringify({
                model: gatewayModelName(config),
                temperature: input.temperature ?? 0.2,
                stream: true,
                ...(input.jsonMode === false ? {} : { response_format: { type: "json_object" } }),
                ...(config.provider?.toUpperCase() === "OPENROUTER" ? { usage: { include: true } } : {}),
                ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
                ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}),
                messages,
              }),
              signal: controller.signal,
            });
          } catch (error) {
            stopTimers();
            const message = error instanceof Error ? error.message : String(error);
            record({ attempt: attempt + 1, status: "error", error: message });
            throw new ChatError(
              `${providerLabel(config)} could not be reached: ${message.slice(0, 200)}`,
              undefined,
              undefined,
              false,
              true
            );
          }
          if (!response.ok) {
            stopTimers();
            const retryAfter = Number(response.headers.get("retry-after"));
            const body = (await response.text().catch(() => "")).slice(0, 4_000);
            record({
              attempt: attempt + 1,
              status: "error",
              error: `HTTP ${response.status}`,
              responseText: body.slice(0, 500),
            });
            const spent = (config.provider === "OPENCODE" || config.provider === "COMMANDCODE") &&
              isGatewayCreditExhausted(response.status, body);
            if (spent || isGatewayExhausted(response.status, body)) {
              throw new ChatError(
                `${providerLabel(config)} is unavailable for this account (HTTP ${response.status})${body ? `: ${body.slice(0, 300)}` : ""}`,
                response.status,
                Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined,
                false,
                true,
                spent
              );
            }
            throw new ChatError(
              `${providerErrorLabel(config)} returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
              response.status
            );
          }
          let text = "";
          try {
            text = await readStreamWithIdle(response, armIdle);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            record({ attempt: attempt + 1, status: "error", error: `stream interrupted: ${message}` });
            throw new ChatError(`${providerLabel(config)} stream interrupted: ${message.slice(0, 200)}`, 502, undefined, false, true);
          } finally {
            stopTimers();
          }
          let assembled: ReturnType<typeof assembleSse>;
          try {
            assembled = assembleSse(text);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            record({ attempt: attempt + 1, status: "error", error: `stream error: ${message}`, responseText: text.slice(0, 500) });
            throw new ChatError(
              `${providerLabel(config)} stream ended without a completion: ${message.slice(0, 200)}`,
              502,
              undefined,
              false,
              true,
              isGatewayCreditExhausted(undefined, message)
            );
          }
          const usage = assembled.usage;
          const costMicros = costMicrosFromUsage(usage);
          const reasoningTokens = reasoningTokensFromUsage(usage);
          input.onUsage?.({
            model: config.model,
            ...(config.provider ? { provider: config.provider } : {}),
            promptTokens: typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0,
            completionTokens: typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0,
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(costMicros !== undefined ? { costMicros } : {}),
          });
          const content = assembled.message.content;
          const finish = assembled.finishReason;
          if (typeof content !== "string" || !content.trim()) {
            record({
              attempt: attempt + 1,
              status: "error",
              error: finish ? `empty response (finish_reason: ${finish})` : "empty response",
              responseText: null,
            });
            // An account's output limit is the account's, not the request's:
            // another account may allow a longer answer, so the chain moves on.
            throw new ChatError(
              finish === "length"
                ? "The model returned an empty response at its output limit"
                : "The model returned an empty response",
              undefined,
              undefined,
              false,
              finish === "length"
            );
          }
          try {
            const parsed = (input.parseContent ?? parseJson)(content, finish);
            record({ attempt: attempt + 1, status: "ok" });
            return parsed;
          } catch (error) {
            const truncated = finish === "length";
            const message = truncated
              ? `The model returned a truncated JSON response: ${error instanceof Error ? error.message.slice(0, 200) : "unparseable"}`
              : "The model returned non-JSON content";
            record({
              attempt: attempt + 1,
              status: "error",
              error: message,
              responseText: content.slice(0, 4_000),
            });
            throw new ChatError(message, undefined, undefined, false, truncated);
          }
        }

        const response = await fetch(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: config.model,
            temperature: input.temperature ?? 0.2,
            ...(input.jsonMode === false ? {} : { response_format: { type: "json_object" } }),
            ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
            ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}),
            messages,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (response.status === 401 || response.status === 402 || response.status === 403 || response.status === 404 || response.status === 429 || response.status >= 500) {
          const retryAfter = Number(response.headers.get("retry-after"));
          const body = (await response.text().catch(() => "")).slice(0, 500);
          // A 429 is not always a rate limit. An exhausted balance arrives as 429
          // with `code: "credit_balance_exhausted"`, and retrying it spends four
          // minutes and then reports a failure the operator can do nothing about
          // from this side. Measured 2026-11-25: the OpenRouter key returned
          // exactly this, and it read as a model stall. A 402 is the same story
          // with a status the provider chose on purpose. 401/403/404 are account
          // failures too: an expired key or a model the account cannot use is not
          // fixed by retrying the same account.
          //
          // One 402 is different: OpenRouter reserves the completion budget
          // against the balance and, when another request is holding the rest,
          // answers `in_flight_budget_exhausted`. That account is not empty; it
          // is temporarily unaffordable, and the request is worth retrying after
          // the in-flight requests settle. Measured 2026-12-11: the same account
          // answered the next request once the reservation cleared.
          const inFlight = /in_flight_budget_exhausted|in-flight requests settle/i.test(body);
          const accountFailure = response.status === 401 || response.status === 403 || response.status === 404;
          const outOfCredit = !inFlight && (
            response.status === 402 ||
            /credit_balance_exhausted|insufficient_quota|insufficient credits?|no credits remaining|exceeded your current quota/i.test(body)
          );
          const fallbackEligible = accountFailure || outOfCredit;
          record({
            attempt: attempt + 1,
            status: "error",
            error: `HTTP ${response.status}${outOfCredit ? " (out of credit)" : accountFailure ? " (account refused)" : inFlight ? " (in-flight budget)" : ""}`,
            responseText: body,
          });
          if (inFlight) {
            throw new ChatError(
              `${config.model} is temporarily unaffordable while its other requests settle (HTTP ${response.status})`,
              429,
              Math.max(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 0, 15_000),
              false
            );
          }
          throw new ChatError(
            outOfCredit
              ? `${config.model} has no credit for this account (HTTP ${response.status}): ${body}`
              : accountFailure
                ? `${config.model} refused the request for this account (HTTP ${response.status}): ${body}`
                : `${config.model} is ${response.status === 429 ? "rate-limited" : "unavailable"} (HTTP ${response.status})${body ? `: ${body}` : ""}`,
            response.status,
            Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined,
            fallbackEligible
          );
        }
        if (response.status === 400) {
          const body = (await response.text().catch(() => "")).slice(0, 4_000);
          record({ attempt: attempt + 1, status: "error", error: `HTTP 400`, responseText: body.slice(0, 500) });
          const insufficientCredits = /credit_balance_exhausted|insufficient_quota|insufficient credits?|no credits remaining|exceeded your current quota/i.test(body);
          throw new ChatError(
            insufficientCredits
              ? `${config.model} has no credit for this account (HTTP 400): ${body.slice(0, 300)}`
              : `${providerErrorLabel(config)} returned HTTP 400${body ? `: ${body.slice(0, 300)}` : ""}`,
            400,
            undefined,
            insufficientCredits
          );
        }
        if (!response.ok) {
          const body = (await response.text().catch(() => "")).slice(0, 4_000);
          record({ attempt: attempt + 1, status: "error", error: `HTTP ${response.status}`, responseText: body.slice(0, 500) });
          throw new ChatError(
            `${providerErrorLabel(config)} returned HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
            response.status
          );
        }

        const body = (await response.json()) as {
          choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: { total_cost?: number } };
        };
        const directReasoning = reasoningTokensFromUsage(body.usage);
        const directCost = costMicrosFromUsage(body.usage);
        input.onUsage?.({
          model: config.model,
          ...(config.provider ? { provider: config.provider } : {}),
          promptTokens: typeof body.usage?.prompt_tokens === "number" ? body.usage.prompt_tokens : 0,
          completionTokens: typeof body.usage?.completion_tokens === "number" ? body.usage.completion_tokens : 0,
          ...(directReasoning !== undefined ? { reasoningTokens: directReasoning } : {}),
          ...(directCost !== undefined ? { costMicros: directCost } : {}),
        });
        const content = body.choices?.[0]?.message?.content;
        const finish = body.choices?.[0]?.finish_reason;
        if (typeof content !== "string" || !content.trim()) {
          record({
            attempt: attempt + 1,
            status: "error",
            error: finish ? `empty response (finish_reason: ${finish})` : "empty response",
            responseText: null,
          });
          // An account's output limit is the account's, not the request's.
          throw new ChatError(
            finish === "length"
              ? "The model returned an empty response at its output limit"
              : "The model returned an empty response",
            undefined,
            undefined,
            false,
            finish === "length"
          );
        }
        try {
          const parsed = (input.parseContent ?? parseJson)(content, finish);
          record({ attempt: attempt + 1, status: "ok" });
          return parsed;
        } catch (error) {
          // A JSON.parse failure inside a truncated completion is not the same
          // failure as a model that answered prose: the budget, not the answer,
          // was too small.
          const truncated = finish === "length";
          const message = truncated
            ? `The model returned a truncated JSON response: ${error instanceof Error ? error.message.slice(0, 200) : "unparseable"}`
            : "The model returned non-JSON content";
          record({
            attempt: attempt + 1,
            status: "error",
            error: message,
            responseText: content.slice(0, 4_000),
          });
          throw new ChatError(message, undefined, undefined, false, truncated);
        }
      }, deadlineAt);
    } catch (error) {
      if (error instanceof ChatDispatchError) throw error;
      const failure = error instanceof Error ? error : new ChatError(String(error));
      if (!attemptRecorded) {
        record({ attempt: attempt + 1, status: "error", error: failure.message });
      }
      if (failure instanceof ChatError && failure.fallback) throw failure;
      lastError = failure;
      // A timeout is transient like a 5xx: the upstream was slow, not wrong.
      const timedOut = failure.name === "TimeoutError" || /aborted|timeout/i.test(failure.message);
      // Malformed JSON is often a fenced answer; one more attempt is cheaper
      // than failing the whole research run. An empty or cut-off answer is a
      // real failure and is not retried with a budget game.
      const malformed = /non-JSON/i.test(failure.message) && !/truncated JSON/i.test(failure.message);
      const retryable = !(failure instanceof ChatError && failure.billing) && (timedOut || malformed || (failure instanceof ChatError && (failure.status === 429 || (failure.status ?? 0) >= 500)));
      if (!retryable) throw failure;
      const retryAfterMs = failure instanceof ChatError ? failure.retryAfterMs : undefined;
      if (attempt < attempts - 1) {
        const remaining = deadlineAt != null ? deadlineAt - Date.now() : Number.POSITIVE_INFINITY;
        if (remaining <= 0) throw new ChatError("The analysis deadline was exceeded before retry");
        await sleep(Math.min(backoffMs(attempt, retryAfterMs), remaining));
      }
    }
  }
  if (gateway) {
    // The account answered with an unusable completion after every attempt; the
    // next account in the chain may answer.
    const message = lastError.message;
    throw new ChatError(message, lastError instanceof ChatError ? lastError.status : undefined, undefined, false, true);
  }
  throw lastError;
}

function configKey(config: ChatConfig): string {
  // In gateway mode the endpoint and token are shared by every provider, so the
  // provider (and its model prefix) is part of the account identity.
  return [
    config.gateway ? "gateway" : "direct",
    config.provider ?? "",
    config.gatewayPrefix ?? "",
    config.baseUrl,
    config.apiKey,
    config.model,
  ].join("\u0000");
}

/**
 * The account that answered last in this process.
 *
 * An account that refused for credit a minute ago is usually still empty, and
 * paying a 429 round-trip on every model call adds seconds to a research run
 * that makes many. The declared order is still the fallback: a remembered
 * account that now refuses is dropped for the rest of this call. Inside a tool
 * loop every turn therefore stays on the account that answered the last one.
 */
let lastGoodAccount: string | null = null;

/**
 * One JSON completion over the host's ordered accounts. `config` is the
 * caller's explicit choice; the host chain (AI Gateway when configured,
 * otherwise `/SOCIAL/configs/llm.env`) follows it. A bad request stops
 * immediately: it is the request that is wrong, not the account, and retrying
 * it on three accounts would produce three copies of the same error.
 */
export async function chatJson(input: ChatJsonInput): Promise<unknown> {
  const seen = new Set<string>();
  const candidates = (input.chain ?? (input.config ? [input.config, ...llmChainConfigs()] : llmChainConfigs()))
    .map((config) => withOutputCeiling(config))
    .filter((config) => {
      const key = configKey(config);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (candidates.length === 0) {
    throw new ChatError(
      "No model account is configured: set AI_GATEWAY_URL and AI_GATEWAY_TOKEN, or the host LLM chain / CONTENT_LLM_API_KEY"
    );
  }
  const remembered = lastGoodAccount
    ? candidates.find((config) => configKey(config) === lastGoodAccount)
    : undefined;
  const chain = remembered
    ? [remembered, ...candidates.filter((config) => config !== remembered)]
    : candidates;
  const failures: string[] = [];
  const reserve = openKodoFallback(chain);
  if (reserve) {
    const router = chain.findIndex((c) => c.gateway && c.provider === "OPENROUTER");
    chain.splice(router, 0, reserve);
  }
  let spent = false;
  for (const config of chain) {
    // A remembered OpenRouter may run first. Only a prior credit refusal in
    // this call can activate its reserve, never a previous call's outcome.
    if (config === reserve && !spent) continue;
    try {
      const result = await chatJsonOnceThinkingOff(config === reserve ? { ...input, attempts: 1 } : input, config);
      lastGoodAccount = configKey(config);
      return result;
    } catch (error) {
      // A bad request is the request, not the account: repeating it on three
      // accounts produces three copies of the same error and spends two more
      // accounts' quota for nothing.
      if (!(error instanceof ChatError) || !(error.billing || error.fallback)) throw error;
      failures.push(`${providerLabel(config)}: ${error.message.slice(0, 300)}`);
      if (reserve && error.gatewayCreditExhausted && config.gateway &&
          (config.provider === "OPENCODE" || config.provider === "COMMANDCODE") &&
          config.baseUrl === reserve.baseUrl && config.apiKey === reserve.apiKey) {
        spent = true;
      }
    }
  }
  // Name every account that refused, not only the last one. A single message
  // from the last account hid a working router behind a dead account's error.
  throw new ChatError(
    failures.length === 1
      ? failures[0]
      : `Every model account refused. ${failures.join(" | ")}`,
    402,
    undefined,
    true
  );
}

/**
 * A reasoning model can loop in its reasoning until the account's output limit
 * and return nothing (CommandCode: 65,536 tokens, all reasoning, on a prompt it
 * otherwise answers in 13k). When the account was asked for reasoning effort,
 * the same request is sent once more on that account with reasoning off before
 * the chain moves on: the loop is the reasoning, not the request.
 */
async function chatJsonOnceThinkingOff(input: ChatJsonInput, config: ChatConfig): Promise<unknown> {
  try {
    return await chatJsonOnce(input, config);
  } catch (error) {
    const cutAtLimit =
      error instanceof ChatError && error.fallback && error.message.includes("at its output limit");
    if (!cutAtLimit || !config.reasoningEffort || config.reasoningEffort === "off") throw error;
    return await chatJsonOnce(input, { ...config, reasoningEffort: "off" });
  }
}

/** JSON with fences or trailing prose is common; take the balanced object. */
export function parseJson(content: string): unknown {
  const trimmed = content.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch (error) {
        // Some gateways deliver the same answer twice in one content string (the
        // completion followed by a repeated final chunk). Each object parses, the
        // concatenation does not, and retrying re-sends a 600k-character prompt
        // for an answer that is already correct. Accept it only when the objects
        // are identical, so a genuinely truncated answer still fails and retries.
        const repeated = repeatedObject(trimmed);
        if (repeated !== undefined) return repeated;
        throw error;
      }
    }
    throw new ChatError("The model returned non-JSON content");
  }
}

/** The first object when the text is the same JSON object written more than once, else undefined. */
function repeatedObject(text: string): unknown | undefined {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, index + 1));
        start = -1;
      }
    }
  }
  if (objects.length < 2 || depth !== 0) return undefined;
  const first = objects[0]!;
  try {
    const parsed = JSON.parse(first);
    if (!objects.every((object) => object === first)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
