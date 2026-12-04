import { describe, expect, it, vi } from "vitest";

const chat = vi.fn();
vi.mock("@/lib/social/openrouter", () => ({ createOpenRouter: () => ({ chat }) }));
import { answerJson, runSession } from "@/lib/social/session";

describe("session helpers", () => {
  it("parses JSON in common answer forms and rejects absent JSON", () => {
    expect(answerJson('{"ok":true}')).toEqual({ ok: true });
    expect(answerJson('```json\n{"ok":true}\n```')).toEqual({ ok: true });
    expect(answerJson('Here is the answer: {"ok":true} Thanks.')).toEqual({ ok: true });
    expect(() => answerJson("no object here")).toThrow(/without JSON/);
  });

  it("returns an immediate answer", async () => {
    chat.mockResolvedValueOnce({ message: { role: "assistant", content: "Done" } });
    const result = await runSession({ model: "m", system: "s", user: "u", steps: 1 });
    expect(result.text).toBe("Done");
  });

  it("executes tools, appends the result and sends images separately", async () => {
    chat.mockReset();
    chat.mockResolvedValueOnce({ message: { role: "assistant", content: null, tool_calls: [
      { id: "call-1", function: { name: "lookup", arguments: '{"id":7}' } },
    ] } });
    chat.mockResolvedValueOnce({ message: { role: "assistant", content: "Found it" } });
    const run = vi.fn(async () => ({ value: "ok", __images: ["https://img.test/a.png"] }));
    const result = await runSession({ model: "m", system: "s", user: "u", steps: 3,
      tools: [{ name: "lookup", description: "look up", parameters: {}, run }],
    });
    expect(run).toHaveBeenCalledWith({ id: 7 });
    const toolMessage = result.messages.find((message) => message.role === "tool");
    expect(toolMessage.content).toBe('{"value":"ok"}');
    const imageMessage = result.messages.find((message) => message.role === "user" && Array.isArray(message.content));
    expect(imageMessage.content).toEqual([{ type: "image_url", image_url: { url: "https://img.test/a.png" } }]);
    expect(toolMessage.content).not.toContain("__images");
    expect(result.text).toBe("Found it");
  });
});
