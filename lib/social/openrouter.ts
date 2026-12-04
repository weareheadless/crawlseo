/**
 * The OpenRouter client, with the key and the model names in one place.
 *
 * Three model settings, all platform-wide: what reads and plans, what makes the post,
 * and what checks the facts. They are environment variables, never per tenant — a
 * tenant that needed its own model would be a tenant whose work is a different shape,
 * and that is not a thing this pipeline has.
 */
const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

export type ChatRequest = {
  model: string;
  messages: any[];
  temperature?: number;
  tools?: any[];
  tool_choice?: string;
  max_tokens?: number;
  response_format?: { type: "json_object" };
};

export type ChatResponse = {
  message: any;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export const DEFAULT_MODELS = {
  editor: "deepseek/deepseek-v4.1-flash-1017",
  maker: "openai/gpt-6.2-sol",
  check: "deepseek/deepseek-v4.1-flash-1017",
};

export function socialModels(): { editor: string; maker: string; check: string } {
  return {
    editor: (process.env.SOCIAL_EDITOR_MODEL ?? DEFAULT_MODELS.editor).trim(),
    maker: (process.env.SOCIAL_MAKER_MODEL ?? DEFAULT_MODELS.maker).trim(),
    check: (process.env.SOCIAL_CHECK_MODEL ?? DEFAULT_MODELS.check).trim(),
  };
}

export function openRouterKey(): string {
  return (process.env.PLANNER_API_KEY ?? process.env.OPENROUTER_API_KEY ?? "").trim();
}

export type OpenRouter = {
  chat: (request: ChatRequest) => Promise<ChatResponse>;
};

export function createOpenRouter(fetchImpl: typeof fetch = fetch): OpenRouter {
  return {
    async chat(request) {
      const key = openRouterKey();
      if (!key) throw new Error("no OpenRouter key is configured");
      const response = await fetchImpl(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "x-title": "CrawlSEO social",
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`the model call failed with ${response.status}: ${body.slice(0, 300)}`);
      }
      const payload: any = await response.json();
      const message = payload?.choices?.[0]?.message;
      if (!message) throw new Error("the model returned no message");
      return { message, usage: payload?.usage };
    },
  };
}
