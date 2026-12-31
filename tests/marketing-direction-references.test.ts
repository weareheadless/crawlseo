import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newTeam } from "@/lib/research/marketing-team";
import { reviewCycle, validateDirection } from "@/lib/research/marketing-cycle";

// Synthetic, tenant-free reproduction of the first live fleet failure (#318 run 319): a first
// cycle with no current recommendations, four new decisions, one of them a hold with
// proposalIndex null, and four proposals. The held item still carried a proposal, so
// proposalIndex 1 was linked by no decision. The rule is unchanged; only its message is exact.
const scope = { business: "fixture-business", project: "fixture-project", site: "fixture-site", owner: null };
const proposal = (title: string) => ({
  title, case: "Why it matters", change: "Who does what", measure: "What justifies continuing",
  uncertainty: "What is unknown", observation: "What was seen", ownerRole: "Nothing needed now", sources: ["pages:p1"],
});
const decision = (id: string, disposition: string, proposalIndex: number | null) => ({
  id, previousRevision: 0, disposition, reason: "Reason", dependsOn: [], proposalIndex,
});
const strategy = (decisions: ReturnType<typeof decision>[]) => ({
  objective: "Demand", audience: "Customers", offer: "Bookings", channels: [], rationale: "Limits",
  measure: "Qualified bookings", window: "One month", continuity: "Continue", decisions,
});
const observed = () => ({ notes: "Director notes", opportunities: ["A", "B", "C", "D"].map(proposal), strategy: strategy([
  decision("N1", "change", 0), decision("N2", "hold", null), decision("N3", "change", 2), decision("N4", "continue", 3),
]) });
const corrected = () => ({ notes: "Director notes", opportunities: ["A", "C", "D"].map(proposal), strategy: strategy([
  decision("N1", "change", 0), decision("N2", "hold", null), decision("N3", "change", 1), decision("N4", "continue", 2),
]) });

it("names the proposal that no decision links, keeping the rule", () => {
  const team = newTeam(scope, 0, []);
  expect(() => validateDirection(team, observed())).toThrow(
    /^Unresolved strategy references: opportunities at proposalIndex 1 are linked by no decision\./);
  // Not loosened: the held item cannot keep a proposal, and nothing is linked on its behalf.
  const linkedHold = observed();
  linkedHold.strategy.decisions[1].proposalIndex = 1;
  expect(() => validateDirection(team, linkedHold)).toThrow("Invalid disposition");
  expect(validateDirection(team, corrected()).decisions.map(d => d.proposalIndex)).toEqual([0, null, 1, 2]);
});

it("names current recommendations that received no decision", () => {
  const team = newTeam(scope, 0, [{ id: "R1", revision: 1, dependsOn: [], reasoning: "Earlier" },
    { id: "R2", revision: 1, dependsOn: [], reasoning: "Earlier" }]);
  const partial = { notes: "n", opportunities: [proposal("A")], strategy: strategy([
    { ...decision("R1", "change", 0), previousRevision: 1 }]) };
  expect(() => validateDirection(team, partial)).toThrow(
    /^Unresolved strategy references: current recommendations R2 have no decision\./);
  const both = { ...partial, opportunities: [proposal("A"), proposal("B")] };
  expect(() => validateDirection(team, both)).toThrow(
    "opportunities at proposalIndex 1 are linked by no decision; current recommendations R2 have no decision");
});

beforeEach(() => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
});
afterEach(() => vi.unstubAllEnvs());

it("gives the single correction turn the exact defect, so the director can recover", async () => {
  const snapshot = { context: { brief: { projectId: scope.project, siteId: scope.site },
    cutoff: "2026-12-05T00:00:00Z", pages: 1, search: 0, totals: 0, ga4: 0, competition: 0, research: 0, work: 0 },
    pages: [{ id: "p1", url: "https://fixture.invalid/", text: "Fixture page" }],
    search: [], totals: [], ga4: [], competition: [], research: [], work: [] };
  const corrections: string[] = [];
  const infer = vi.fn(async ({ messages }: { messages: { role: string; content: string }[] }) => {
    const input = JSON.parse(messages[1].content);
    if (!input.specialistInterpretations) return { notes: "Independent", findings: [] };
    const last = JSON.parse(messages.at(-1)!.content);
    if (!last.contractError) return observed();
    corrections.push(last.contractError);
    return corrected();
  });
  const history = { team: newTeam(scope, 0, []), cycles: [], outcomes: [] };
  const next = await reviewCycle(history, snapshot as never, "first", vi.fn(), infer as never);
  expect(corrections).toHaveLength(1);
  expect(corrections[0]).toContain("opportunities at proposalIndex 1 are linked by no decision");
  expect(next.cycles.at(-1)!.decision.decisions.map(d => [d.id, d.proposalIndex]))
    .toEqual([["N1", 0], ["N2", null], ["N3", 1], ["N4", 2]]);
});
