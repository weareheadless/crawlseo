import { expect, it } from "vitest";
import { opportunityChain, openKodoFallback } from "@/lib/ai/provider-chain";

it("keeps specialist identity through gateway failover", () => {
  const env = { ...process.env, AI_GATEWAY_URL: "https://gateway.invalid", AI_GATEWAY_TOKEN: "test" };
  for (const [role, model] of [["discovery", "gpt-6.3-astra"], ["review", "gpt-6.2-sol"], ["investigation", "gpt-6-luna"]] as const) {
    const accounts = opportunityChain(role, env);
    expect(accounts.map(a => a.model)).toEqual([model, model, `openai/${model}`, `openai/${model}`]);
    expect(openKodoFallback(accounts)?.model).toBe(model);
  }
  expect(() => opportunityChain("review", { ...env, AI_GATEWAY_TOKEN: "" })).toThrow("Gateway");
});
