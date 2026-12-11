import { readFileSync } from "node:fs";

import type { ChatConfig } from "@/lib/ai/chat";

/**
 * The host LLM chain.
 *
 * Model calls are shell configuration, not tenant configuration. The three
 * accounts live in `/SOCIAL/configs/llm.env` and are tried in a fixed order;
 * an account that has run out of credit, expired or cannot use the model moves
 * to the next one. This is the same rule as `editorial/providers/llm.py` and
 * `mcp_server/llm_chain.py`, kept identical on purpose: three copies of a
 * provider order that drift would produce three different answers to "which
 * account answered this run".
 *
 * The direct DeepSeek API is not part of this chain. It is reserved for the
 * DeepSeek research API (`/v1/tools/search` and `/v1/tools/fetch`), which is a
 * different capability with a different job.
 */

export const DEFAULT_LLM_ENV_FILE = "/SOCIAL/configs/llm.env";

export type LlmChainProvider = {
  name: string;
  keyEnv: string;
  baseUrl: string;
  model: string;
};

export const LLM_CHAIN_PROVIDERS: ReadonlyArray<LlmChainProvider> = [
  {
    name: "commandcode",
    keyEnv: "COMMANDCODE",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    model: "deepseek/deepseek-v4.1-flash",
  },
  {
    name: "openrouter",
    keyEnv: "OPENROUTER",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "deepseek/deepseek-v4.1-flash",
  },
  {
    name: "opencode",
    keyEnv: "OPENCODE",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    model: "deepseek-v4.1-flash",
  },
];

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

function modelOverride(env: Record<string, string | undefined>, provider: LlmChainProvider): string {
  return (env[`LLM_${provider.name.toUpperCase()}_MODEL`] ?? "").trim() || provider.model;
}

function baseOverride(env: Record<string, string | undefined>, provider: LlmChainProvider): string {
  return ((env[`LLM_${provider.name.toUpperCase()}_BASE_URL`] ?? "").trim() || provider.baseUrl).replace(/\/+$/, "");
}

/**
 * The accounts this host can actually try, in order. A provider with no key in
 * the file is skipped, not carried as a certainty of failure: the file is
 * shared and one account missing from one host is a normal state.
 */
export function llmChainConfigs(options: {
  envFile?: string;
  env?: Record<string, string | undefined>;
  read?: (path: string) => string;
} = {}): ChatConfig[] {
  const env = options.env ?? process.env;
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
    configs.push({
      apiKey,
      baseUrl: baseOverride(env, provider),
      model: modelOverride(env, provider),
    });
  }
  return configs;
}
