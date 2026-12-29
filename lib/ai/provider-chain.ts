import { readFileSync } from "node:fs";

import type { ChatConfig } from "@/lib/ai/chat";

/**
 * The host LLM chain.
 *
 * Model calls are shell configuration, not tenant configuration. When
 * `AI_GATEWAY_URL` and `AI_GATEWAY_TOKEN` are set, every call goes through the
 * Cloudflare AI Gateway over the shared provider order (opencode → open-design
 * → commandcode → conditional OpenKodo → openrouter) using one gateway token; provider keys live in
 * the gateway. When the gateway is not configured, the old per-provider path
 * from `/SOCIAL/configs/llm.env` is kept as a fallback, in the same order.
 *
 * The order, provider model prefixes and exhausted-account rules match
 * `headless-platform`'s `llm.ts` and `editorial/providers/llm.py`. The direct
 * DeepSeek API is not part of this chain: it is reserved for the DeepSeek
 * research API (`/v1/tools/search` and `/v1/tools/fetch`).
 */

export const DEFAULT_LLM_ENV_FILE = "/SOCIAL/configs/llm.env";

export type LlmChainProvider = {
  name: string;
  keyEnv: string;
  baseUrl: string;
  model: string;
  /** Provider prefix in an AI Gateway model name. */
  gatewayPrefix: string;
};

export const LLM_CHAIN_PROVIDERS: ReadonlyArray<LlmChainProvider> = [
  {
    name: "OPENCODE",
    keyEnv: "OPENCODE",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    model: "deepseek-v4.1-flash",
    gatewayPrefix: "custom-opencode-go",
  },
  {
    name: "OPEN_DESIGN",
    keyEnv: "OPEN_DESIGN",
    baseUrl: "https://amr-link.open-design.ai/v1",
    model: "deepseek-v4.1-flash",
    gatewayPrefix: "custom-open-design",
  },
  {
    name: "COMMANDCODE",
    keyEnv: "COMMANDCODE",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    model: "deepseek/deepseek-v4.1-flash",
    gatewayPrefix: "custom-commandcode",
  },
  {
    name: "OPENROUTER",
    keyEnv: "OPENROUTER",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-v4.1-flash",
    gatewayPrefix: "openrouter",
  },
];

/** Provider prefixes in AI Gateway model names. */
export const LLM_GATEWAY_PREFIX: Record<string, string> = Object.fromEntries(
  LLM_CHAIN_PROVIDERS.map((provider) => [provider.name, provider.gatewayPrefix]),
);

export function gatewayModelName(config: Pick<ChatConfig, "gatewayPrefix" | "provider" | "model">): string {
  const name = (config.provider ?? "").toUpperCase();
  const prefix =
    config.gatewayPrefix ??
    LLM_GATEWAY_PREFIX[name] ??
    LLM_GATEWAY_PREFIX[config.provider ?? ""] ??
    name.toLowerCase();
  return `${prefix}/${config.model}`;
}

/** Only the shared Gateway chain may expand. Keep direct and pinned subsets intact. */
export function openKodoFallback(accounts: readonly ChatConfig[]): ChatConfig | undefined {
  const router = accounts.find((c) => c.gateway && c.provider === "OPENROUTER");
  if (!router || accounts.some((c) => c.provider === "OPENKODO")) return;
  const shared = accounts.filter((c) => c.gateway && c.baseUrl === router.baseUrl && c.apiKey === router.apiKey);
  if (!LLM_CHAIN_PROVIDERS.every(({ name }) => shared.some((c) => c.provider === name))) return;
  return {
    gateway: true,
    baseUrl: router.baseUrl,
    apiKey: router.apiKey,
    provider: "OPENKODO",
    gatewayPrefix: "custom-openkodo",
    model: router.reserveModel ?? "deepseek-v4.1-flash-1214",
  };
}

/**
 * The monthly analyst's shared strong-model setting, one model per gateway
 * provider (the providers spell the same model differently). Every tenant uses
 * the analyst path and therefore this one setting.
 *
 * Owner's choice: deepseek-v4.1-flash on the DeepSeek gateways (chosen over
 * deepseek-v4-pro), gpt-6.2-sol on the Sol gateways (cheaper than gpt-5.6-sol).
 *
 * Overrides (shell configuration, same for every tenant):
 *   ANALYST_LLM_MODEL                    — one model id for every provider
 *   ANALYST_LLM_<PROVIDER>_MODEL         — one provider's model id (wins)
 */
export const ANALYST_MODELS: Record<string, string> = {
  OPENCODE: "deepseek-v4.1-flash",
  OPEN_DESIGN: "gpt-6.2-sol",
  COMMANDCODE: "deepseek/deepseek-v4.1-flash",
  OPENROUTER: "openai/gpt-6.2-sol",
};

/**
 * Documented output ceilings of the analyst models on subscription providers,
 * sent as `max_tokens` so the provider's lower implicit default cannot stop a
 * reasoning model before it answers (Casamigo replay 2026-12-21: empty answer,
 * `finish_reason: length`, with no `max_tokens` sent). Metered providers
 * (OPENROUTER, OPEN_DESIGN) reserve credit against `max_tokens`, so they keep
 * the provider default.
 */
export const ANALYST_OUTPUT_CEILINGS: Record<string, Record<string, number>> = {
  OPENCODE: { "deepseek-v4.1-flash": 384_000 },
  COMMANDCODE: { "deepseek/deepseek-v4.1-flash": 384_000 },
};

/** The documented output ceiling for a provider/model, when one is known. */
export function outputCeilingFor(provider: string | undefined, model: string | undefined): number | undefined {
  if (!provider || !model) return undefined;
  return ANALYST_OUTPUT_CEILINGS[provider.toUpperCase()]?.[model];
}

/** Attach the documented output ceiling to a config without inventing a cap. */
export function withOutputCeiling<T extends ChatConfig>(config: T): T {
  const ceiling = outputCeilingFor(config.provider, config.model);
  return ceiling && config.maxOutputTokens === undefined ? { ...config, maxOutputTokens: ceiling } : config;
}

export type GatewayConfig = { url: string; token: string };

export function gatewayConfig(
  env: Record<string, string | undefined> = process.env,
): GatewayConfig | null {
  const url = (env.AI_GATEWAY_URL ?? "").trim().replace(/\/+$/, "");
  const token = (env.AI_GATEWAY_TOKEN ?? "").trim();
  if (url && token) return { url, token };
  return null;
}

/**
 * Parse the shared key file. Values are unquoted: a quoted secret sent verbatim
 * in an Authorization header is rejected as a bad key. Comments and blank lines
 * are ignored, as every other reader of this file does.
 */
export function parseLlmEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const index = line.indexOf("=");
    const name = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim().replace(/^["']|["']$/g, "");
    if (name) values[name] = value;
  }
  return values;
}

function envName(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

function modelOverride(env: Record<string, string | undefined>, provider: LlmChainProvider): string {
  return (env[`LLM_${envName(provider.name)}_MODEL`] ?? "").trim() || provider.model;
}

function baseOverride(env: Record<string, string | undefined>, provider: LlmChainProvider): string {
  return ((env[`LLM_${envName(provider.name)}_BASE_URL`] ?? "").trim() || provider.baseUrl).replace(/\/+$/, "");
}

/**
 * One provider's reasoning effort. CommandCode caps every answer at 65,536
 * completion tokens including reasoning, so it is asked for low effort unless
 * a shell override (LLM_<PROVIDER>_REASONING_EFFORT) says otherwise.
 */
function reasoningEffortOverride(env: Record<string, string | undefined>, provider: LlmChainProvider): string | undefined {
  const override = (env[`LLM_${envName(provider.name)}_REASONING_EFFORT`] ?? "").trim();
  if (override) return override;
  return provider.name === "COMMANDCODE" ? "low" : undefined;
}

/**
 * The accounts this host can actually try, in order.
 *
 * With the AI Gateway configured, every provider in the shared order is
 * available using the one gateway token. Without it, a provider with no key in
 * the host file is skipped, not carried as a certainty of failure: the file is
 * shared and one account missing from one host is a normal state.
 */
export function llmChainConfigs(options: {
  envFile?: string;
  env?: Record<string, string | undefined>;
  read?: (path: string) => string;
} = {}): ChatConfig[] {
  const env = options.env ?? process.env;
  const gateway = gatewayConfig(env);
  if (gateway) {
    return LLM_CHAIN_PROVIDERS.map((provider) => {
      const reasoningEffort = reasoningEffortOverride(env, provider);
      return {
        apiKey: gateway.token,
        baseUrl: gateway.url,
        model: modelOverride(env, provider),
        provider: provider.name,
        gateway: true,
        gatewayPrefix: provider.gatewayPrefix,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    });
  }

  const file = options.envFile ?? env.LLM_ENV_FILE ?? DEFAULT_LLM_ENV_FILE;
  let text = "";
  try {
    text = (options.read ?? ((path: string) => readFileSync(path, "utf8")))(file);
  } catch {
    return [];
  }
  const values = parseLlmEnv(text);
  const configs: ChatConfig[] = [];
  for (const provider of LLM_CHAIN_PROVIDERS) {
    const apiKey = (values[provider.keyEnv] ?? "").trim();
    if (!apiKey) continue;
    const reasoningEffort = reasoningEffortOverride({ ...values, ...env }, provider);
    configs.push({
      apiKey,
      baseUrl: baseOverride(env, provider),
      model: modelOverride(env, provider),
      provider: provider.name,
      gatewayPrefix: provider.gatewayPrefix,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }
  return configs;
}

/**
 * The monthly analyst's chain: the same provider order and transport as the
 * host chain, but each provider is asked for its strong analyst model.
 */
export function analystLlmChainConfigs(options: {
  envFile?: string;
  env?: Record<string, string | undefined>;
  read?: (path: string) => string;
} = {}): ChatConfig[] {
  const env = options.env ?? process.env;
  const shared = (env.ANALYST_LLM_MODEL ?? "").trim();
  return llmChainConfigs(options).map((config) => {
    const provider = (config.provider ?? "").toUpperCase();
    const perProvider = (env[`ANALYST_LLM_${envName(provider)}_MODEL`] ?? "").trim();
    const model = perProvider || shared || ANALYST_MODELS[provider] || config.model;
    const ceiling = outputCeilingFor(provider, model);
    return { ...config, model, ...(ceiling ? { maxOutputTokens: ceiling } : {}) };
  });
}

const opportunityModels = {
  investigation: "gpt-6-luna",
  discovery: "gpt-6.3-astra",
  review: "gpt-6.2-sol",
} as const;

/** Keep the same role across provider refusals. Never fall back to a direct
 * account or to a different analyst during a comparison. */
export function opportunityChain(role: keyof typeof opportunityModels, env = process.env): ChatConfig[] {
  if (!gatewayConfig(env)) throw new Error("Opportunity review requires AI Gateway");
  const model = opportunityModels[role];
  return llmChainConfigs({ env }).map(config => ({
    ...config, reserveModel: model,
    model: ["COMMANDCODE", "OPENROUTER"].includes(config.provider!) ? `openai/${model}` : model,
  }));
}
