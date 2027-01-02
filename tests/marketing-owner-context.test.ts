import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatJsonInput } from "@/lib/ai/chat";
import { historyStore } from "@/lib/research/marketing-cycle";
import { marketingMeasurementReviews } from "@/lib/research/marketing-measurement-review";
import type { MarketingOwnerContextSource } from "@/lib/research/marketing-owner-context";
import { marketingRuntime } from "@/lib/research/marketing-runtime";
import { collections, specialistJobs, type Snapshot } from "@/lib/research/opportunity-session";

vi.mock("@/lib/ai/chat", () => ({ chatJson: () => { throw Error("Only simulated inference is allowed"); } }));

const scope = { business: "fixture-business", project: "fixture-project", site: "fixture-site" };
const owner = { actorId: "fixture-owner", organizationId: "private-org", designationId: "private-designation" };
const mapping = { ...scope, owner: owner.actorId };
const cutoff = "2026-12-26T00:00:00Z";
const storyJson = '{ "customer": "Needs a clear offer", "proof": ["existing customers"] }';
const currentContext = () => ({
  scope: { ...scope }, owner: { ...owner }, planRevision: 0, contextRevision: 11, storyRevision: 7,
  storyJson, facts: [
    { scope: "business", factId: "availability", revision: 8, value: "  Business availability as stated  ", kind: "constraint" },
    { scope: "site", factId: "availability", revision: 2, value: "Site availability as stated", kind: "fact" },
    { scope: "business", factId: "target", revision: 3, value: "Qualified demand", kind: "goal" },
  ],
});
const capture = (): Snapshot => ({
  ...Object.fromEntries(collections.map(name => [name, []])) as unknown as Pick<Snapshot, typeof collections[number]>,
  pages: [{ id: "landing", title: "Original site page" }],
  context: {
    ...Object.fromEntries(collections.map(name => [name, name === "pages" ? 1 : 0])),
    cutoff, story: { body: "legacy sibling story" }, storyScope: "legacy project story",
    knowledgeScope: { sites: 2 },
    brief: { projectId: scope.project, siteId: scope.site, domain: "site.invalid", facts: ["legacy sibling fact"],
      unconfirmedFacts: ["legacy sibling unconfirmed"], withheldFields: ["legacy sibling field"] },
  },
});
const opportunity = "new-offer";
const proposal = {
  title: "Show the offer", case: "Customers need clarity", change: "Describe the offer",
  observation: "The landing page lacks details", ownerRole: "No input needed",
  uncertainty: "Demand is not yet known", measure: "Count qualified enquiries", sources: ["pages:landing"],
};

function simulate(inspect?: (role: string, context: Record<string, unknown>) => void,
  dependency = false) {
  return vi.fn(async ({ messages, system }: ChatJsonInput) => {
    const { context, specialistInterpretations } = JSON.parse(String(messages![1].content));
    const role = specialistInterpretations ? "director" :
      Object.entries(specialistJobs).find(([, job]) => system.startsWith(job))?.[0];
    if (!role) throw Error("Missing specialist");
    inspect?.(role, context);
    if (messages!.length === 2) return { read: { collection: "pages", ids: ["landing"] } };
    expect(JSON.parse(String(messages!.at(-1)!.content)).content).toContain("Original site page");
    if (!specialistInterpretations) return {
      notes: "Independent review", findings: [{ observation: "Details missing", implication: "Confusion",
        uncertainty: "Demand unknown", sources: ["pages:landing"] }],
    };
    expect(Object.keys(specialistInterpretations)).toEqual(Object.keys(specialistJobs));
    const previousRevision = context.team.recommendations[0]?.revision ?? 0;
    return { notes: "Director review", opportunities: [proposal], strategy: {
      objective: "Improve discovery", audience: "Customers", offer: "Offer", channels: ["Website"],
      rationale: "Relevant evidence", measure: "Track demand", window: "Month", continuity: "Keep observing",
      decisions: [{ id: opportunity, previousRevision, disposition: "change", reason: "Test the offer",
        dependsOn: dependency && context.reviewScope === "Full cycle" ? ["missing"] : [], proposalIndex: 0 }],
    } };
  });
}

let root: string, historyRoot: string, pinRoot: string;
beforeEach(() => {
  vi.stubEnv("AI_GATEWAY_URL", "https://gateway.invalid");
  vi.stubEnv("AI_GATEWAY_TOKEN", "test");
  root = mkdtempSync(join(process.cwd(), ".test-marketing-owner-context-"));
  historyRoot = join(root, "history");
  pinRoot = join(root, "pins");
  for (const dir of [historyRoot, pinRoot]) mkdirSync(dir, { mode: 0o700 });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const store = () => historyStore(historyRoot, mapping);
const runtime = (source?: MarketingOwnerContextSource, infer = simulate()) =>
  marketingRuntime(historyRoot, mapping, vi.fn(), infer, source);
type Reviewer = Parameters<typeof marketingMeasurementReviews>[2]["reviewMeasurement"];
const approved: Reviewer = (snapshot, snapshotBinding) => ({
  status: "reviewed", snapshotBinding, measure: snapshot.item.measure, unit: "enquiries",
});
const issue = (loadCurrentContext: MarketingOwnerContextSource, reviewMeasurement: Reviewer = approved,
  historyVersion = store().load().version) => marketingMeasurementReviews(historyRoot, pinRoot, {
  loadCurrentContext, reviewMeasurement,
}).issue({ scope, opportunity, historyVersion, planRevision: 0 });

it("sends exact scoped inputs to all nine roles, detached before awaiting WAH, and issues only from that cycle", async () => {
  const snapshot = capture();
  const authored = currentContext();
  const roles = new Set<string>();
  const infer = simulate((role, context) => {
    roles.add(role);
    expect(context.ownerContext).toEqual({ storyJson, facts: [
      { scope: "business", factId: "availability", value: authored.facts[0].value, kind: "constraint" },
      { scope: "business", factId: "target", value: "Qualified demand", kind: "goal" },
      { scope: "site", factId: "availability", value: "Site availability as stated", kind: "fact" },
    ] });
    expect(context.brief).toEqual({ projectId: scope.project, siteId: scope.site, domain: "site.invalid" });
    expect(JSON.stringify(context)).not.toMatch(/legacy sibling|knowledgeScope|fixture-owner|private-org|private-designation|ownerContextDigest|contextRevision|storyRevision/);
  });
  const source = vi.fn(async () => authored);
  const app = runtime(source, infer);
  app.initialize(0, []);
  const pending = app.runOwnerReview("full", snapshot);
  snapshot.pages[0] = { id: "foreign", title: "Sibling page" };
  snapshot.context.ownerContext = { storyJson: "caller story" };
  expect(await pending).toBe("reviewed");
  expect(roles).toEqual(new Set([...Object.keys(specialistJobs), "director"]));
  expect(infer).toHaveBeenCalledTimes(18);
  expect(source.mock.calls).toEqual([[scope], [scope]]);
  const cycle = store().load().history!.cycles[0];
  expect(cycle).toMatchObject({ key: "full", affectedOnly: false, ownerContextDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(app.evidence(opportunity, 1, capture()).originals).toEqual({ "pages:landing": capture().pages[0] });
  expect(await runtime(() => ({ ...authored, facts: [...authored.facts].reverse() })).runOwnerReview("full", capture())).toBe("replay");
  await expect(app.run("full", capture())).rejects.toThrow("conflicting");
  await expect(runtime(() => ({ ...authored, storyJson: "{}" })).runOwnerReview("full", capture())).rejects.toThrow("conflicting");
  const reviewer = vi.fn(approved);
  const result = await issue(() => currentContext(), reviewer);
  expect(result).toMatchObject({ status: "reviewed", items: [{ proposal }] });
  expect(await issue(() => currentContext(), reviewer)).toEqual(result);
  for (const exposed of [app.read(), reviewer.mock.calls[0][0], result]) {
    expect(JSON.stringify(exposed)).not.toMatch(/ownerContext|Business availability|Needs a clear offer/);
    expect(JSON.stringify(exposed)).not.toContain(cycle.ownerContextDigest);
  }
});

it("fails before inference on absent, invalid, colliding or foreign sources and captures", async () => {
  const authored = currentContext();
  const infer = simulate();
  runtime(undefined, infer).initialize(0, []);
  for (const raw of [undefined, { ...authored, scope: { ...scope, site: "sibling" } },
    { ...authored, owner: null }, { ...authored, owner: { ...owner, actorId: "other" } },
    { ...authored, storyRevision: 0 }, { ...authored, storyJson: "[]" }, { ...authored, storyJson: "not-json" },
    { ...authored, facts: [{ ...authored.facts[0], value: " " }] },
    { ...authored, facts: [{ ...authored.facts[0], revision: 0 }] },
    { ...authored, facts: [{ ...authored.facts[0], revision: 12 }] },
    { ...authored, facts: [{ ...authored.facts[0], siteId: "sibling" }] },
    { ...authored, facts: [authored.facts[0], { ...authored.facts[0], revision: 42 }] },
    { ...authored, planRevision: 1 }]) {
    await expect(runtime(() => raw, infer).runOwnerReview("invalid", capture())).rejects.toThrow();
  }
  const app = runtime(() => authored, infer);
  const bad = capture();
  bad.context.ownerContext = undefined;
  await expect(app.runOwnerReview("collision", bad)).rejects.toThrow("Reserved");
  bad.context = capture().context;
  Object.assign(bad.context.brief as object, { ownerContext: authored });
  await expect(app.runOwnerReview("brief", bad)).rejects.toThrow("Reserved");
  bad.context = { ...capture().context, priorReviews: [{ projectId: scope.project, siteId: "sibling", cutoff }] };
  await expect(app.runOwnerReview("foreign", bad)).rejects.toThrow();
  await expect(runtime(undefined, infer).runOwnerReview("missing", capture())).rejects.toThrow("required");
  const unowned = marketingRuntime(historyRoot, { ...mapping, site: "unowned", owner: null }, vi.fn(), infer, () => authored);
  unowned.initialize(0, []);
  const unownedSnapshot = capture();
  unownedSnapshot.context.brief = { projectId: scope.project, siteId: "unowned" };
  await expect(unowned.runOwnerReview("unowned", unownedSnapshot)).rejects.toThrow("designated owner");
  expect(infer).not.toHaveBeenCalled();
  expect(store().load().version).toBe(1);
});

it("keeps old answers and actor identities in private history across bound reviews", async () => {
  const roles = new Set<string>();
  const app = runtime(currentContext, simulate((role, context) => {
    roles.add(role);
    expect(JSON.stringify(context)).not.toMatch(/fixture-owner|superseded answer|private-event/);
    expect(context.ownerContext).toMatchObject({ storyJson });
  }));
  app.initialize(0, []);
  await app.reply("private-event", { actor: owner.actorId, at: cutoff, fact: "availability", baseRevision: 0,
    kind: "unsolicited", value: "superseded answer" }, capture());
  await app.runOwnerReview("fresh", capture());
  expect(roles.size).toBe(9);
  expect(store().load().history!.team.events[0].payload.value).toBe("superseded answer");
});

it("does not finish inference or replay a failed key across a context or local head change", async () => {
  const authored = currentContext();
  const infer = simulate(role => {
    if (role === "director") authored.facts[0].value = "Changed during inference";
  });
  const app = runtime(() => authored, infer);
  app.initialize(0, []);
  await expect(app.runOwnerReview("full", capture())).rejects.toThrow("context changed");
  expect(store().load().history!.cycles).toEqual([]);
  expect(app.read().status).toBe("failed");
  await expect(app.runOwnerReview("full", capture())).rejects.toThrow("Conflicting");
  expect(infer).toHaveBeenCalledTimes(18);
  const moving = runtime(() => {
    const { version, history } = store().load();
    store().commit(version, history!);
    return authored;
  }, infer);
  await expect(moving.runOwnerReview("next", capture())).rejects.toThrow("head changed");
  expect(infer).toHaveBeenCalledTimes(18);
});

it("does not overwrite an intervening local write after all nine roles have started", async () => {
  const infer = simulate(role => {
    if (role === "director") {
      const { version, history } = store().load();
      if (version === 2) {
        delete history!.reviewAttempt;
        store().commit(version, history!);
      }
    }
  });
  const app = runtime(currentContext, infer);
  app.initialize(0, []);
  await expect(app.runOwnerReview("full", capture())).rejects.toThrow("Stale review");
  expect(infer).toHaveBeenCalledTimes(18);
  expect(store().load()).toMatchObject({ version: 3, history: { cycles: [] } });
  expect(store().load().history!.reviewAttempt).toBeUndefined();
});

it("checks the current values even at identical revisions before and after a reviewer", async () => {
  const app = runtime(currentContext);
  app.initialize(0, []);
  await app.runOwnerReview("full", capture());
  const reviewer = vi.fn(approved);
  const authored = currentContext();
  for (const changed of [{ storyJson: "{}" }, { facts: [{ ...authored.facts[0], value: "Changed" }, ...authored.facts.slice(1)] },
    { facts: [{ ...authored.facts[0], revision: 10 }, ...authored.facts.slice(1)] },
    { owner: { ...owner, organizationId: "other" } }]) {
    await expect(issue(() => ({ ...authored, ...changed }), reviewer)).rejects.toThrow(/original cycle/i);
  }
  expect(reviewer).not.toHaveBeenCalled();
  await expect(issue(() => authored, vi.fn(() => {
    authored.storyJson = "{}";
    return { status: "hold", reason: "No agreed unit" };
  }))).rejects.toThrow("context changed");
  expect(readdirSync(pinRoot)).toEqual([]);
});

it("does not backfill a read-only full proposal", async () => {
  const app = runtime(currentContext);
  app.initialize(0, []);
  await app.run("read-only-full", capture());
  expect(app.read().items[0].status).toBe("proposed");
  await expect(app.runOwnerReview("read-only-full", capture())).rejects.toThrow("conflicting");
  const reviewer = vi.fn(approved);
  await expect(issue(currentContext, reviewer)).rejects.toThrow(/original cycle/i);
  expect(reviewer).not.toHaveBeenCalled();
  expect(readdirSync(pinRoot)).toEqual([]);
});

it("does not use the last full director binding for a proposal created by partial reconsideration", async () => {
  const app = runtime(currentContext, simulate(undefined, true));
  app.initialize(0, []);
  await app.runOwnerReview("full", capture());
  await app.reply("first-reply", { actor: owner.actorId, at: cutoff, fact: "missing", baseRevision: 0,
    kind: "unsolicited", value: "Answer" }, capture());
  expect(app.read().items[0].status).toBe("proposed");
  const reviewer = vi.fn(approved);
  await expect(issue(currentContext, reviewer)).rejects.toThrow(/original cycle/i);
  expect(reviewer).not.toHaveBeenCalled();
  expect(readdirSync(pinRoot)).toEqual([]);
});
