import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyPath, historyStore, projectPlan, reviewCycle, type History } from "@/lib/research/marketing-cycle";
import { strategyView } from "@/lib/research/marketing-runtime";
import { newTeam, receiveFact } from "@/lib/research/marketing-team";
import { confirmMarketingPlan, pinMarketingProposal } from "@/lib/research/marketing-confirmation";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

const scope = { business: "business", project: "project", site: "site", owner: "owner" };
const revisions = { contextRevision: 7, storyRevision: 2 };
const request = { ...revisions, opportunity: "offer", unit: "count", designationId: "designation-one" };
const proposal = {
  title: "Test visibility", case: "People need to find the offer", change: "Show the offer",
  uncertainty: "Demand might vary", observation: "The page omits the offer", ownerRole: "No help needed",
  measure: "Count qualified inquiries", sources: ["pages:page", "context"],
};
const cutoff = "2026-12-25T00:00:00Z";
const snapshot = {
  context: { brief: { projectId: scope.project, siteId: scope.site }, cutoff,
    pages: 1, search: 0, totals: 0, ga4: 0, work: 0, competition: 0, research: 0 },
  pages: [{ id: "page" }], search: [], totals: [], ga4: [], work: [], competition: [], research: [],
};
const direction = (previousRevision: number, dependsOn: string[] = []) => ({
  notes: "Tested", opportunities: [proposal], strategy: {
    objective: "Improve discovery", audience: "Customers", offer: "Offer", channels: [], rationale: "The evidence",
    measure: "Strategy measure", window: "Month", continuity: "Keep watching", decisions: [{
      id: request.opportunity, previousRevision, disposition: "continue" as const, reason: "Director explanation",
      dependsOn, proposalIndex: 0,
    }],
  },
});

let root: string;
const store = () => historyStore(root, scope);
const files = () => Object.fromEntries(readdirSync(root).sort().map(name => [name, readFileSync(join(root, name), "utf8")]));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "marketing-confirmation-"));
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "fixture");
});
afterEach(() => {
  rmSync(root, { force: true, recursive: true });
  vi.unstubAllEnvs();
  vi.mocked(linkSync).mockReset();
});

function reviewed(mapping: Parameters<typeof newTeam>[0] = scope): History {
  const output = direction(0);
  return { team: newTeam(mapping, 0, [{ id: request.opportunity, revision: 1, dependsOn: [], reasoning: "Test" }]),
    cycles: [{ key: "cycle-1", cutoff, planRevision: 0, affectedOnly: false, decision: output.strategy, output,
      reports: {} as History["cycles"][number]["reports"], reviewedEvents: [] }], outcomes: [] };
}

function fixture() {
  store().commit(0, reviewed());
  const pin = pinMarketingProposal(root, scope, request);
  return {
    pin,
    authority: { scope, ...revisions, decisionId: "decision-one", designationId: "designation-one", planRevision: 1 },
    command: { ...pin, scope: { business: scope.business, project: scope.project, site: scope.site },
      decisionId: "decision-one", designationId: "designation-one", actorId: scope.owner, revision: 1,
      reason: "Private owner explanation" },
  };
}

it("pins read-only and commits projection and private receipt together; a lost response replays after restart", () => {
  const { pin, authority, command } = fixture();
  expect(store().load().version).toBe(1);
  expect(pin).toMatchObject({ historyVersion: 1, previousRevision: 0, objective: "Improve discovery",
    proposal, metric: proposal.measure, unit: request.unit, cycle: "cycle-1", proposalIndex: 0, recommendationRevision: 1 });
  confirmMarketingPlan(root, authority, command, pin); // Ignore the first response.
  const { version, history } = store().load();
  expect(version).toBe(2);
  expect(history).toMatchObject({ team: { planRevision: 1 }, privateConfirmations: [{ command, authority }],
    acceptedPlans: [{ revision: 1, previousRevision: 0, opportunity: command.opportunity, recommendationRevision: 1,
      objective: command.objective, proposalIndex: 0, metric: proposal.measure, unit: request.unit }] });
  expect(strategyView(history!, scope).items[0].status).toBe("accepted");
  const before = files();
  expect(confirmMarketingPlan(root, structuredClone(authority), structuredClone(command))).toEqual({
    state: "replay", receipt: { decisionId: command.decisionId, planRevision: 1, historyVersion: 2 },
  });
  expect(files()).toEqual(before);
});

it("rejects forged, incomplete and mismatched commands and pins without touching history", () => {
  const { pin, authority, command } = fixture();
  const attempts = [
    { ...command, extra: true }, { ...command, reason: " " }, { ...command, actorId: "former-owner" },
    { ...command, decisionId: "other" }, { ...command, designationId: "other" },
    { ...command, historyVersion: 2 }, { ...command, historyVersion: "1" },
    { ...command, previousRevision: 1 }, { ...command, revision: 2 },
    { ...command, storyRevision: 3 }, { ...command, contextRevision: 8 },
    { ...command, opportunity: "other" }, { ...command, recommendationRevision: 2 },
    { ...command, proposalIndex: 1 }, { ...command, cycle: "other" },
    { ...command, objective: "Other" }, { ...command, unit: "rate" }, { ...command, metric: "Strategy measure" },
    { ...command, proposal: { ...proposal, observation: undefined } },
    { ...command, proposal: { ...proposal, ownerRole: "Changed" } },
    { ...command, proposal: { ...proposal, sources: [...proposal.sources].reverse() } },
    { ...command, proposal: { ...proposal, extra: true } },
  ];
  const before = files();
  for (const changed of attempts) expect(() => confirmMarketingPlan(root, authority, changed, pin)).toThrow();
  expect(() => confirmMarketingPlan(root, authority, command)).toThrow();
  expect(() => confirmMarketingPlan(root, authority, command, { ...pin, unit: "rate" })).toThrow();
  expect(() => confirmMarketingPlan(root, authority, command, { ...pin, contextRevision: 8 })).toThrow();
  expect(() => confirmMarketingPlan(root, { ...authority, planRevision: 0 }, command, pin)).toThrow();
  // Even pin and command agreeing with each other cannot replace the reviewed content.
  const changed = { proposal: { ...proposal, case: "Other" } };
  expect(() => confirmMarketingPlan(root, authority, { ...command, ...changed }, { ...pin, ...changed })).toThrow();
  expect(files()).toEqual(before);
});

it("requires exact owner-bound scope and designation, including on replay", () => {
  const { pin, authority, command } = fixture();
  const sibling = { ...scope, site: "sibling" };
  historyStore(root, sibling).commit(0, reviewed(sibling));
  const unowned = { ...scope, site: "unowned", owner: null };
  historyStore(root, unowned).commit(0, reviewed(unowned));
  expect(() => pinMarketingProposal(root, unowned, request)).toThrow();
  const before = files();
  for (const otherScope of [{ ...scope, business: "other" }, { ...scope, project: "other" }, sibling]) {
    const { business, project, site } = otherScope;
    const target = { business, project, site };
    expect(() => confirmMarketingPlan(root, { ...authority, scope: otherScope }, { ...command, scope: target }, pin)).toThrow();
  }
  const redesignated = { designationId: "new-designation" };
  expect(() => confirmMarketingPlan(root, { ...authority, ...redesignated }, { ...command, ...redesignated }, pin)).toThrow();
  expect(files()).toEqual(before);
  confirmMarketingPlan(root, authority, command, pin);
  const after = files();
  expect(() => confirmMarketingPlan(root, null, command)).toThrow();
  expect(() => confirmMarketingPlan(root, { ...authority, scope: { ...scope, owner: " " } }, command)).toThrow();
  expect(() => confirmMarketingPlan(root, { ...authority, scope: { ...scope, owner: "new-owner" } },
    { ...command, actorId: "new-owner" })).toThrow();
  expect(() => confirmMarketingPlan(root, { ...authority, ...redesignated }, { ...command, ...redesignated })).toThrow();
  expect(() => confirmMarketingPlan(root, { ...authority, storyRevision: 3 }, { ...command, storyRevision: 3 })).toThrow();
  expect(() => confirmMarketingPlan(root, authority, { ...command, reason: "Different reason" })).toThrow();
  expect(files()).toEqual(after);
});

it.each(["running", "failed", "conditional", "pending", "hold", "ambiguous", "duplicate revision",
  "changed objective", "lost dependency", "stale"] as const)(
  "refuses to pin or confirm a %s review", state => {
    const { command, authority, pin } = fixture();
    const history = store().load().history!;
    const cycle = history.cycles[0];
    switch (state) {
      case "running": case "failed":
        history.reviewAttempt = { key: "next", cutoff, inputDigest: "attempt", state }; break;
      case "conditional": history.team.recommendations[0].dependsOn.push("unknown"); break;
      case "pending":
        history.team.reviews.push({ opportunity: command.opportunity, revision: 1, fact: "changed", factRevision: 1,
          event: "received", state: "pending" }); break;
      case "hold": Object.assign(cycle.decision.decisions[0], { disposition: "hold", proposalIndex: null }); break;
      case "ambiguous":
        cycle.decision.decisions.push({ ...cycle.decision.decisions[0], id: "duplicate" }); break;
      case "duplicate revision": history.cycles.push({ ...cycle, key: "another" }); break;
      case "changed objective": cycle.decision.objective = "Different"; break;
      case "lost dependency":
        cycle.decision.decisions[0].dependsOn.push("unknown");
        (cycle.output as ReturnType<typeof direction>).strategy.decisions[0].dependsOn.push("unknown");
        break;
      case "stale": history.team.planRevision = 1; break;
    }
    store().commit(1, history);
    const before = files();
    expect(() => pinMarketingProposal(root, scope, request)).toThrow();
    const current = { historyVersion: 2 };
    expect(() => confirmMarketingPlan(root, authority, { ...command, ...current }, { ...pin, ...current })).toThrow();
    expect(files()).toEqual(before);
  },
  );

it.each(["missing projection", "regressed plan", "competing receipt"])("rejects a receipt with a %s", problem => {
  const { pin, command, authority } = fixture();
  confirmMarketingPlan(root, authority, command, pin);
  const history = store().load().history!;
  if (problem === "missing projection") history.acceptedPlans = [];
  else if (problem === "regressed plan") history.team.planRevision = 0;
  else history.privateConfirmations!.push({
    command: { ...command, decisionId: "other" }, authority: { ...authority, decisionId: "other" },
  });
  store().commit(2, history);
  const before = files();
  expect(() => confirmMarketingPlan(root, authority, command)).toThrow("Conflicting confirmation");
  expect(files()).toEqual(before);
});

it("keeps historical receipts private across real full and partial review updates", async () => {
  const { pin, authority, command } = fixture();
  const result = confirmMarketingPlan(root, authority, command, pin);
  const at = (day: string) => ({ ...snapshot, context: { ...snapshot.context, cutoff: `2026-12-${day}T00:00:00Z` } });
  const infer = (revision: number): NonNullable<Parameters<typeof reviewCycle>[4]> => async ({ messages }) => {
    const payload = String(messages![1].content);
    for (const secret of ["privateConfirmations", command.decisionId, command.designationId, command.reason])
      expect(payload).not.toContain(secret);
    return JSON.parse(payload).specialistInterpretations ? direction(revision, ["availability"]) : { notes: "Independent", findings: [] };
  };
  const full = await reviewCycle(store().load().history!, at("26"), "cycle-2", vi.fn(), infer(1));
  store().commit(2, full);
  expect(receiveFact(full.team, scope, "event", {
    kind: "unsolicited", actor: scope.owner, at: "2026-12-27T00:00:00Z", fact: "availability", baseRevision: 0, value: "yes",
  })).toBe("accepted");
  store().commit(3, full);
  const partial = await reviewCycle(store().load().history!, at("28"), "facts:4", vi.fn(), infer(2), true);
  store().commit(4, partial);
  const before = files();
  expect(store().load().history!.privateConfirmations).toEqual([{ command, authority }]);
  const nextPin = pinMarketingProposal(root, scope, request);
  expect(nextPin).toMatchObject({ historyVersion: 5, cycle: "facts:4", recommendationRevision: 3 });
  expect(confirmMarketingPlan(root, authority, command)).toEqual({ ...result, state: "replay" });
  expect(() => confirmMarketingPlan(root, { ...authority, decisionId: "fresh" }, { ...command, decisionId: "fresh" }, pin)).toThrow();
  const publicView = JSON.stringify(strategyView(partial, scope));
  for (const secret of ["privateConfirmations", command.decisionId, command.designationId, command.reason])
    expect(publicView).not.toContain(secret);
  expect(files()).toEqual(before);
  const nextDecision = { decisionId: "decision-two" };
  expect(confirmMarketingPlan(root, { ...authority, ...nextDecision, planRevision: 2 },
    { ...command, ...nextPin, ...nextDecision, scope: command.scope, revision: 2 }, nextPin).state).toBe("recorded");
  expect(store().load().history!.privateConfirmations).toHaveLength(2);
  expect(confirmMarketingPlan(root, authority, command)).toEqual({ ...result, state: "replay" });
});

it("does not refresh an old pin to a newer history even when the visible proposal is unchanged", () => {
  const { pin, authority, command } = fixture();
  store().commit(1, store().load().history!);
  expect(pinMarketingProposal(root, scope, request)).toEqual({ ...pin, historyVersion: 2 });
  const before = files();
  expect(() => confirmMarketingPlan(root, authority, command, pin)).toThrow("Stale");
  expect(() => confirmMarketingPlan(root, authority, { ...command, historyVersion: 2 }, pin)).toThrow("Stale");
  expect(files()).toEqual(before);
});

it("does not treat detached read-only snapshots or legacy projections as confirmations", () => {
  const { pin, authority, command } = fixture();
  const detached = { ...scope, site: "detached" };
  writeFileSync(`${historyPath(root, detached, 1)}.snapshot`, JSON.stringify(reviewed(detached)));
  expect(() => pinMarketingProposal(root, detached, request)).toThrow("Missing team");
  const history = store().load().history!;
  const { revision, previousRevision, opportunity, recommendationRevision, proposalIndex, objective, metric, unit } = command;
  expect(projectPlan(history, scope, { revision, previousRevision, opportunity, recommendationRevision, proposalIndex,
    objective, metric, unit })).toBe("recorded");
  store().commit(1, history);
  const before = files();
  expect(() => confirmMarketingPlan(root, authority, command, pin)).toThrow();
  expect(() => confirmMarketingPlan(root, authority, command)).toThrow();
  expect(files()).toEqual(before);
});

it("does not leave a receipt or a projection when the commit fails", () => {
  const { pin, authority, command } = fixture();
  const before = files();
  vi.mocked(linkSync).mockImplementationOnce(() => { throw Object.assign(Error("Read-only history"), { code: "EROFS" }); });
  expect(() => confirmMarketingPlan(root, authority, command, pin)).toThrow("Read-only history");
  expect(files()).toEqual(before);
  expect(confirmMarketingPlan(root, authority, command, pin).state).toBe("recorded");
});

it.each([true, false])("lets only one confirmation win the hard-link CAS (identical: %s)", identical => {
  const { pin, authority, command } = fixture();
  const decisionId = identical ? command.decisionId : "other-decision";
  const competitor = { ...command, decisionId };
  vi.mocked(linkSync).mockImplementationOnce((...args) => {
    expect(confirmMarketingPlan(root, { ...authority, decisionId }, competitor, pin).state).toBe("recorded");
    linkSync(...args);
  });
  const apply = () => confirmMarketingPlan(root, authority, command, pin);
  if (identical) expect(apply().state).toBe("replay");
  else expect(apply).toThrow();
  expect(store().load()).toMatchObject({ version: 2, history: {
    acceptedPlans: [expect.objectContaining({ revision: 1 })],
    privateConfirmations: [{ command: competitor, authority: { ...authority, decisionId } }],
  } });
  expect(readdirSync(root)).toHaveLength(2);
});

it("does not overwrite a new review that wins the hard-link CAS", () => {
  const { pin, authority, command } = fixture();
  vi.mocked(linkSync).mockImplementationOnce((...args) => {
    const history = store().load().history!;
    history.reviewAttempt = { key: "new", cutoff, inputDigest: "new", state: "running" };
    store().commit(1, history);
    linkSync(...args);
  });
  expect(() => confirmMarketingPlan(root, authority, command, pin)).toThrow();
  expect(store().load()).toMatchObject({ version: 2, history: { team: { planRevision: 0 }, reviewAttempt: { key: "new" } } });
  expect(store().load().history!.privateConfirmations).toBeUndefined();
  expect(store().load().history!.acceptedPlans).toBeUndefined();
});
