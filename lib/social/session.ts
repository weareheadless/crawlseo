/**
 * One session with a model: a system prompt, a question, some tools, and an answer.
 *
 * This is the whole wrapper. It runs the loop, passes tool results back, and returns
 * the model's final text. It does not validate, score, retry-with-rules or rewrite
 * anything: a session that is edited by its caller is not a session.
 *
 * Tools are withdrawn for the last steps so the answer arrives; that is the only
 * shape imposed here, and it is mechanical.
 */
import { createOpenRouter } from "@/lib/social/openrouter";

export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (args: any) => Promise<unknown>;
};

export type SessionOptions = {
  model: string;
  system: string;
  user: string;
  tools?: ToolSpec[];
  /** How many model calls at most. The last two have no tools. */
  steps?: number;
  temperature?: number;
  /** Called with each tool name and arguments, for the transcript. */
  onTool?: (name: string, args: any, result: unknown) => void;
  /** Images a tool returned, appended after the tool result so the model can see them. */
  images?: Map<string, string>;
};

export type SessionResult = {
  text: string;
  /** Every message, including tool results: the record of what it read. */
  messages: any[];
  toolCalls: Array<{ name: string; args: any }>;
  model: string;
};

/** The last JSON object in an answer, tolerating prose or a fence around it. */
export function answerJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1] ?? "", text];
  for (const candidate of candidates) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as T;
    } catch {
      continue;
    }
  }
  throw new Error(`the session answered without JSON: ${text.slice(0, 300)}`);
}

export async function runSession(options: SessionOptions): Promise<SessionResult> {
  const client = createOpenRouter();
  const messages: any[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.user },
  ];
  const toolCalls: Array<{ name: string; args: any }> = [];
  const byName = new Map((options.tools ?? []).map((tool) => [tool.name, tool]));
  const steps = options.steps ?? 16;

  for (let step = 0; step < steps; step += 1) {
    // The last two steps are for answering, not for reading. An agent that can still
    // look something up will keep looking, and this run is for its answer.
    const open = byName.size > 0 && step < steps - 2;
    const response = await client.chat({
      model: options.model,
      temperature: options.temperature ?? 0.6,
      messages,
      ...(open
        ? {
            tools: [...byName.values()].map((tool) => ({
              type: "function",
              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),
            tool_choice: "auto",
          }
        : {}),
    });
    const message = response.message;
    messages.push(message);

    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    if (calls.length === 0) {
      return { text: String(message?.content ?? ""), messages, toolCalls, model: options.model };
    }
    for (const call of calls) {
      const name = String(call?.function?.name ?? "");
      let args: any = {};
      try {
        args = JSON.parse(String(call?.function?.arguments ?? "{}"));
      } catch {
        args = {};
      }
      const tool = byName.get(name);
      let output: unknown;
      try {
        output = tool ? await tool.run(args) : { error: `unknown tool ${name}` };
      } catch (error) {
        output = { error: (error as Error).message.slice(0, 400) };
      }
      toolCalls.push({ name, args });
      options.onTool?.(name, args, output);

      // A tool that found a picture returns it under `__images`; the pictures become
      // their own messages so the model sees the pixels, not a description of them.
      let shown: string[] = [];
      if (output && typeof output === "object" && "__images" in (output as any)) {
        const { __images, ...rest } = output as any;
        shown = ([] as string[]).concat(__images ?? []).filter(Boolean);
        output = rest;
      }
      const legacy = options.images?.get(name);
      if (legacy) shown.push(legacy);
      messages.push({
        role: "tool",
        tool_call_id: String(call?.id ?? ""),
        content: String(JSON.stringify(output)).slice(0, 60_000),
      });
      if (shown.length) {
        messages.push({
          role: "user",
          content: shown.map((url) => ({ type: "image_url", image_url: { url } })),
        });
      }
    }
  }
  throw new Error(`the session used ${steps} steps without answering`);
}
