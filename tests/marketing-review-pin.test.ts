import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyPath, historyStore, type History } from "@/lib/research/marketing-cycle";
import { newTeam } from "@/lib/research/marketing-team";
import { strategyView } from "@/lib/research/marketing-runtime";
import { confirmMarketingPlan, pinMarketingProposal } from "@/lib/research/marketing-confirmation";
import { marketingMeasurementReviews } from "@/lib/research/marketing-measurement-review";
import { resolveMarketingOwnerContext } from "@/lib/research/marketing-owner-context";
import { marketingReviewPins } from "@/lib/research/marketing-review-pin";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), linkSync: vi.fn(fs.linkSync) };
});

const scope = { business: "fixture-business", project: "fixture-project", site: "fixture-site" };
const owner = { actorId: "fixture-owner", organizationId: "fixture-org", designationId: "fixture-designation" };
const revisions = { historyVersion: 1, planRevision: 0, contextRevision: 7, storyRevision: 2 };
const request = { scope, owner, ...revisions, opportunity: "offer", unit: "qualified inquiries" };
const mapping = { ...scope, owner: owner.actorId };
const proposal = {
  title: "Test visibility", case: "People need to find the offer", change: "Show the offer",
  uncertainty: "Demand might vary", observation: "The page omits the offer", ownerRole: "Check the offer",
  measure: "Count qualified inquiries", sources: ["pages:page", "context"],
};
const cutoff = "2026-12-25T00:00:00Z";
const evidence = { source: "pages:page", label: "Original reviewed page", url: "https://fixture.invalid/page", date: cutoff };
const recommendation = { id: "offer", revision: 1, dependsOn: [], reasoning: "Director explanation" };
const objective = "Improve discovery";
const command = {
  scope, actorId: owner.actorId, designationId: owner.designationId, decisionId: "decision",
  revision: 1, previousRevision: 0, opportunity: "offer", recommendationRevision: 1, cycle: "cycle-1",
  proposalIndex: 0, objective, proposal, metric: proposal.measure, unit: request.unit,
  historyVersion: 1, contextRevision: 7, storyRevision: 2, reason: "Private decision explanation",
};
const authority = {
  scope: mapping, organizationId: owner.organizationId, designationId: owner.designationId,
  decisionId: "decision", planRevision: 1, contextRevision: 7, storyRevision: 2,
};
const receipt = { decisionId: command.decisionId, planRevision: 1, historyVersion: 2 };

function reviewed(target: Parameters<typeof newTeam>[0] = mapping): History {
  const strategy = {
    objective, audience: "Customers", offer: "Offer", channels: [], rationale: "Private analysis",
    measure: "Plan measure", window: "Month", continuity: "Keep watching", decisions: [{
      id: recommendation.id, previousRevision: 0, disposition: "continue" as const, reason: recommendation.reasoning,
      dependsOn: [], proposalIndex: 0,
    }],
  };
  return {
    team: newTeam(target, 0, [recommendation]),
    cycles: [{
      key: "cycle-1", cutoff, planRevision: 0, affectedOnly: false, decision: strategy,
      output: { opportunities: [proposal], strategy, privateDetail: "private-director-output" },
      reports: { search: { findings: [{ sources: [evidence.source] }] } } as History["cycles"][number]["reports"],
      reviewedEvents: [], evidence: [evidence, { source: "pages:unrelated", label: "Unrelated evidence" }],
    }],
    outcomes: [],
  };
}

let sandbox: string, historyRoot: string, pinRoot: string;
let ownerContextDigest: string;
const adapter = () => {
  const pins = marketingReviewPins(historyRoot, pinRoot);
  return { ...pins, issue: (input: unknown) => pins.issue(input, undefined, ownerContextDigest) };
};
const store = () => historyStore(historyRoot, mapping);
const pinFiles = () => readdirSync(pinRoot).filter(name => name.startsWith("marketing-review-pin."));
const pinPath = () => join(pinRoot, pinFiles()[0]);
beforeEach(async () => {
  sandbox = mkdtempSync(join(process.cwd(), ".test-review-pin-"));
  historyRoot = join(sandbox, "history");
  pinRoot = join(sandbox, "pins");
  for (const dir of [historyRoot, pinRoot]) mkdirSync(dir, { mode: 0o700 });
  ownerContextDigest = (await resolveMarketingOwnerContext(() => reviewContext, scope)).digest;
  store().commit(0, boundHistory());
});
afterEach(() => {
  vi.mocked(linkSync).mockReset();
  vi.mocked(fsyncSync).mockReset();
  rmSync(sandbox, { recursive: true, force: true });
});

function inNewProcess(method: "issue" | "confirm", ...args: unknown[]) {
  return JSON.parse(execFileSync(process.execPath, [
    "--import", "tsx", "-e",
    `const { marketingReviewPins } = require(${JSON.stringify(resolve("lib/research/marketing-review-pin.ts"))});
     const [history, pins, method, ...args] = JSON.parse(process.argv[1]);
     console.log(JSON.stringify(marketingReviewPins(history, pins)[method](...args)));`,
    JSON.stringify([historyRoot, pinRoot, method, ...args]),
  ], { encoding: "utf8" }));
}

it("persists the exact WAH review shape before returning; survives separate processes and a lost confirmation reply", () => {
  const review = inNewProcess("issue", request, null, ownerContextDigest);
  expect(review).toEqual({
    scope, owner, ...revisions, status: "reviewed",
    items: [{ ...recommendation, cycle: "cycle-1", proposalIndex: 0, status: "proposed", cutoff,
      contributors: ["search"], planRevision: 0, objective, proposal, measure: proposal.measure, unit: request.unit }],
    evidence: [{ ...evidence, cycle: "cycle-1" }],
  });
  expect(readdirSync(pinRoot)).toEqual(pinFiles());
  expect(statSync(pinPath()).mode & 0o777).toBe(0o600);
  expect(adapter().issue(request)).toEqual(review);
  expect(store().load().version).toBe(1);
  inNewProcess("confirm", authority, command); // Simulate caller losing the reply.
  rmSync(pinRoot, { recursive: true });
  expect(inNewProcess("confirm", authority, command)).toEqual({ state: "replay", receipt });
  expect(() => adapter().confirm({ ...authority, organizationId: "another-org" }, command)).toThrow("Conflicting confirmation");
  expect(store().load().version).toBe(2);
  expect(store().load().history!.privateConfirmations).toEqual([{ command, authority }]);
  expect(() => adapter().confirm(authority, { ...command, reason: "Changed" })).toThrow();
  const strategy = JSON.stringify(strategyView(store().load().history!, mapping));
  for (const privateValue of [owner.organizationId, owner.designationId, command.reason, "privateConfirmations", "checksum"])
    expect(strategy).not.toContain(privateValue);
  expect(JSON.stringify(review)).not.toMatch(/private-director-output|Unrelated evidence|Private analysis|checksum/);
});

it("never replays a legacy organization-less receipt through the pinned adapter", () => {
  writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(reviewed()));
  const legacyAuthority = {
    scope: mapping, designationId: authority.designationId, decisionId: authority.decisionId,
    planRevision: authority.planRevision, contextRevision: authority.contextRevision, storyRevision: authority.storyRevision,
  };
  const pin = pinMarketingProposal(historyRoot, mapping, {
    contextRevision: request.contextRevision, storyRevision: request.storyRevision,
    opportunity: request.opportunity, unit: request.unit, designationId: owner.designationId,
  });
  expect(confirmMarketingPlan(historyRoot, legacyAuthority, command, pin)).toEqual({ state: "recorded", receipt });
  expect(confirmMarketingPlan(historyRoot, legacyAuthority, command)).toEqual({ state: "replay", receipt });
  expect(() => adapter().confirm(authority, command)).toThrow("Conflicting confirmation");
  expect(store().load().version).toBe(2);
});

it("does not let the command supply or reconstruct the pin, or use the pin as authority", () => {
  expect(() => adapter().confirm(authority, command)).toThrow("Missing original review pin");
  expect(pinFiles()).toHaveLength(0);
  adapter().issue(request);
  for (const input of [undefined, { ...authority, organizationId: "other" }, { ...authority, decisionId: "other" },
    { ...authority, designationId: "other" }, { ...authority, storyRevision: 3 }])
    expect(() => adapter().confirm(input, command)).toThrow();
  for (const input of [{ ...command, unit: "other" }, { ...command, objective: "other" },
    { ...command, historyVersion: 9 }, { ...command, extra: true }])
    expect(() => adapter().confirm(authority, input)).toThrow();
  expect(store().load().version).toBe(1);
  expect(adapter().confirm(authority, command)).toEqual({ state: "recorded", receipt });
});

it("requires matching grants, unit, exact expected plan/head and native scope without upgrading read-only history", () => {
  expect(() => adapter().issue({ ...request, planRevision: 1 })).toThrow();
  expect(() => adapter().issue({ ...request, historyVersion: 2 })).toThrow();
  expect(() => adapter().issue({ ...request, unit: undefined })).toThrow();
  expect(() => adapter().issue({ ...request, extra: "untrusted" })).toThrow();
  const sibling = { ...scope, site: "other" };
  const siblingMapping = { ...sibling, owner: owner.actorId };
  const unowned = { ...scope, site: "read-only", owner: null };
  historyStore(historyRoot, unowned).commit(0, reviewed(unowned));
  expect(() => adapter().issue({ ...request, scope: { ...scope, site: unowned.site } })).toThrow("Wrong mapping");
  adapter().issue(request);
  for (const variant of [{ ...request, unit: "rate" }, { ...request, contextRevision: 8 },
    ...Object.keys(owner).map(field => ({ ...request, owner: { ...owner, [field]: "changed" } }))])
    expect(() => adapter().issue(variant)).toThrow();
  historyStore(historyRoot, siblingMapping).commit(0, boundHistory(siblingMapping));
  expect(() => adapter().confirm({ ...authority, scope: siblingMapping }, { ...command, scope: sibling })).toThrow();
  expect(pinFiles()).toHaveLength(1);
  adapter().issue({ ...request, scope: sibling });
  expect(pinFiles()).toHaveLength(2);
  expect(store().load().version).toBe(1);
  expect(historyStore(historyRoot, unowned).load().version).toBe(1);
});

it.each([false, true])("handles an interleaved create-only race (conflicting=%s)", async conflicting => {
  const realLink = (await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync;
  vi.mocked(linkSync).mockImplementationOnce((source, target) => {
    adapter().issue({ ...request, unit: conflicting ? "other unit" : request.unit });
    realLink(source, target);
  });
  if (conflicting) expect(() => adapter().issue(request)).toThrow("Conflicting review pin");
  else expect(adapter().issue(request).items[0].unit).toBe(request.unit);
  expect(readdirSync(pinRoot)).toEqual(pinFiles());
  expect(pinFiles()).toHaveLength(1);
  expect(adapter().issue({ ...request, unit: conflicting ? "other unit" : request.unit }).items[0].unit)
    .toBe(conflicting ? "other unit" : request.unit);
});

it("refuses to return a review if history advances during publication, or confirm the old pin", async () => {
  const realLink = (await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync;
  vi.mocked(linkSync).mockImplementationOnce((source, target) => {
    store().commit(1, reviewed());
    realLink(source, target);
  });
  expect(() => adapter().issue(request)).toThrow("Expected review head moved");
  expect(() => adapter().issue(request)).toThrow("Expected review head moved");
  expect(() => adapter().confirm(authority, command)).toThrow();
  expect(store().load().history!.privateConfirmations).toBeUndefined();
});

it.each(["failed", "missing", "collision-with-missing"] as const)("rejects a %s write without returning a review", variant => {
  vi.mocked(linkSync).mockImplementationOnce(() => {
    if (variant !== "missing") throw Object.assign(Error("Fixture link failure"), {
      code: variant === "failed" ? "EACCES" : "EEXIST",
    });
  });
  expect(() => adapter().issue(request)).toThrow();
  expect(readdirSync(pinRoot)).toEqual([]);
  expect(() => adapter().confirm(authority, command)).toThrow();
});

it("fails closed on a durability error and retries the same published pin", async () => {
  const realSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).fsyncSync;
  const cannotSync = () => { throw Error("Fixture directory fsync failure"); };
  vi.mocked(fsyncSync).mockImplementationOnce(realSync).mockImplementationOnce(cannotSync);
  expect(() => adapter().issue(request)).toThrow("Fixture directory fsync failure");
  expect(pinFiles()).toHaveLength(1);
  vi.mocked(fsyncSync).mockImplementationOnce(cannotSync);
  expect(() => adapter().confirm(authority, command)).toThrow("Fixture directory fsync failure");
  expect(store().load().version).toBe(1);
  expect(adapter().issue(request).items[0].unit).toBe(request.unit);
  expect(adapter().confirm(authority, command)).toEqual({ state: "recorded", receipt });
});

it.each(["corrupt", "copy replacement", "symlink", "public mode", "public directory"] as const)(
  "rejects %s rather than rebuilding a pin", variant => {
    adapter().issue(request);
    const path = pinPath();
    if (variant === "corrupt") writeFileSync(path, readFileSync(path, "utf8").replace(request.unit, "wrong unit"));
    if (variant === "copy replacement" || variant === "symlink") {
      const original = `${path}.original`;
      renameSync(path, original);
      if (variant === "symlink") symlinkSync(original, path);
      else copyFileSync(original, path);
    }
    if (variant === "public mode") chmodSync(path, 0o644);
    if (variant === "public directory") chmodSync(pinRoot, 0o755);
    expect(() => adapter().issue(request)).toThrow();
    expect(() => adapter().confirm(authority, command)).toThrow();
    expect(store().load().version).toBe(1);
  },
);

it("rejects ambiguous reviews and same-version changes to original evidence", () => {
  const original = boundHistory();
  const path = historyPath(historyRoot, mapping, 1);
  writeFileSync(path, JSON.stringify({ ...original, cycles: [...original.cycles, ...original.cycles] }));
  expect(() => adapter().issue(request)).toThrow("Ambiguous review cycle");
  expect(pinFiles()).toHaveLength(0);
  writeFileSync(path, JSON.stringify(original));
  adapter().issue(request);
  original.cycles[0].evidence![0].label = "Different original";
  writeFileSync(path, JSON.stringify(original));
  expect(() => adapter().issue(request)).toThrow("Conflicting review pin");
  expect(() => adapter().confirm(authority, command)).toThrow("Review no longer matches original pin");
});

it("refuses issuance if any cited original other than context is missing", () => {
  const incomplete = boundHistory();
  incomplete.cycles[0].evidence = [{ source: "pages:unrelated", label: "Not the cited page" }];
  writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(incomplete));
  expect(() => adapter().issue(request)).toThrow("Missing original evidence");
  expect(pinFiles()).toHaveLength(0);
});

const selector = { scope, opportunity: request.opportunity, historyVersion: 1, planRevision: 0 };
const reviewAuthority = { scope, owner, contextRevision: 7, storyRevision: 2, planRevision: 0 };
const reviewContext = { ...reviewAuthority, storyJson: '{"message":"Approved story"}', facts: [] };
type ReviewSources = Parameters<typeof marketingMeasurementReviews>[2];
const approved = (snapshot: Parameters<ReviewSources["reviewMeasurement"]>[0], snapshotBinding: string) => ({
  status: "reviewed", snapshotBinding, measure: snapshot.item.proposal.measure, unit: request.unit,
});

function measurementIssuer(overrides: Partial<ReviewSources> = {}) {
  return marketingMeasurementReviews(historyRoot, pinRoot, {
    loadCurrentContext: () => reviewContext,
    reviewMeasurement: approved,
    ...overrides,
  });
}

function boundHistory(target: Parameters<typeof newTeam>[0] = mapping) {
  const history = reviewed(target);
  history.cycles[0].ownerContextDigest = ownerContextDigest;
  return history;
}

describe("measurement issuance with an original owner context binding", () => {
it("requires a binding even from a direct producer and rechecks the saved binding at confirmation", async () => {
  const pins = marketingReviewPins(historyRoot, pinRoot);
  expect(() => Reflect.apply(pins.issue, pins, [request])).toThrow();
  expect(() => pinMarketingProposal(historyRoot, mapping, {
    contextRevision: request.contextRevision, storyRevision: request.storyRevision,
    opportunity: request.opportunity, unit: request.unit, designationId: owner.designationId,
  })).toThrow(/original cycle/i);
  expect(pinFiles()).toHaveLength(0);
  await measurementIssuer().issue(selector);
  const changed = boundHistory();
  changed.cycles[0].ownerContextDigest = "0".repeat(64);
  writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(changed));
  expect(() => pins.confirm(authority, command)).toThrow(/original cycle/i);
  expect(() => pins.issue(request, undefined, "0".repeat(64))).toThrow("Conflicting review pin");
  expect(store().load().version).toBe(1);
});

it("binds the exact proposal and originals without exposing a unit, then uses the existing pin shape", async () => {
  const readAuthority = vi.fn(() => reviewContext);
  const reviewMeasurement = vi.fn<ReviewSources["reviewMeasurement"]>((snapshot, binding) => {
    expect(snapshot).toEqual({
      ...reviewAuthority, historyVersion: 1, opportunity: "offer",
      item: {
        ...recommendation, cycle: "cycle-1", proposalIndex: 0, status: "proposed", cutoff,
        contributors: ["search"], planRevision: 0, objective, proposal, measure: proposal.measure,
      },
      evidence: [{ ...evidence, cycle: "cycle-1" }],
    });
    expect(pinFiles()).toHaveLength(0);
    return approved(snapshot, binding);
  });
  const result = await measurementIssuer({ loadCurrentContext: readAuthority, reviewMeasurement }).issue(selector);
  expect(result).toEqual(adapter().issue(request));
  expect(readAuthority.mock.calls).toEqual([[scope], [scope]]);
  expect(reviewMeasurement).toHaveBeenCalledOnce();
  const original = readFileSync(pinPath());
  expect(await measurementIssuer().issue(selector)).toEqual(result);
  await expect(measurementIssuer({ reviewMeasurement: (snapshot, binding) => ({
    ...approved(snapshot, binding), unit: "percentage",
  }) }).issue(selector)).rejects.toThrow("Conflicting review pin");
  expect(pinFiles()).toHaveLength(1);
  expect(readFileSync(pinPath())).toEqual(original);
  expect(store().load().version).toBe(1);
});

it("accepts only selectors and resolves complete independent authority before reviewing", async () => {
  const loadCurrentContext = vi.fn(() => reviewContext);
  const reviewMeasurement = vi.fn(approved);
  const issuer = measurementIssuer({ loadCurrentContext, reviewMeasurement });
  for (const extra of [{ unit: request.unit }, { measure: proposal.measure }, { owner }, { storyRevision: 2 }, { command }, { text: "issue it" }])
    await expect(issuer.issue({ ...selector, ...extra })).rejects.toThrow();
  await expect(issuer.issue({ ...selector, scope: { ...scope, owner: owner.actorId } })).rejects.toThrow();
  expect(loadCurrentContext).not.toHaveBeenCalled();

  for (const authority of [undefined, reviewAuthority, { ...reviewContext, storyRevision: 0 },
    { ...reviewContext, owner: { ...owner, organizationId: "" } },
    { ...reviewContext, scope: { ...scope, site: "sibling" } }, { ...reviewContext, planRevision: 1 }]) {
    await expect(measurementIssuer({ loadCurrentContext: () => authority, reviewMeasurement }).issue(selector)).rejects.toThrow();
  }
  await expect(measurementIssuer({ reviewMeasurement }).issue({ ...selector, historyVersion: 2 })).rejects.toThrow("Expected review head moved");
  expect(reviewMeasurement).not.toHaveBeenCalled();
  expect(pinFiles()).toHaveLength(0);
});

it.each([
  { owner: { ...owner, actorId: "another-owner" } },
  { owner: { ...owner, organizationId: "another-org" } },
  { owner: { ...owner, designationId: "another-designation" } },
  { contextRevision: 8 }, { storyRevision: 3 }, { planRevision: 1 },
])("rejects an independent authority change during review: %j", async change => {
  const current = structuredClone(reviewContext);
  const issuer = measurementIssuer({
    loadCurrentContext: async () => current,
    reviewMeasurement: async (snapshot, binding) => {
      // Mutate the authority source's original object, not the parsed snapshot.
      Object.assign(current, change);
      return approved(snapshot, binding);
    },
  });
  await expect(issuer.issue(selector)).rejects.toThrow(/authority/);
  expect(pinFiles()).toHaveLength(0);
});

it.each(["proposal", "objective", "measure", "evidence", "head", "duplicate", "missing evidence", "binding"] as const)(
  "rejects changed or unusable history after review: %s", async changed => {
    const replacement = boundHistory();
    const issuer = measurementIssuer({
      reviewMeasurement: async (snapshot, binding) => {
        const [cycle] = replacement.cycles;
        if (changed === "head") {
          store().commit(1, replacement);
        } else {
          if (changed === "proposal" || changed === "measure") {
            const output = cycle.output as { opportunities: (typeof proposal)[] };
            output.opportunities = [{ ...proposal, [changed === "measure" ? "measure" : "title"]: "Changed" }];
          }
          if (changed === "objective") cycle.decision.objective = "Changed objective";
          if (changed === "evidence") cycle.evidence = [{ ...evidence, label: "Changed original" }];
          if (changed === "missing evidence") cycle.evidence = [];
          if (changed === "duplicate") replacement.cycles.push(cycle);
          if (changed === "binding") delete cycle.ownerContextDigest;
          writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(replacement));
        }
        return approved(snapshot, binding);
      },
    });
    await expect(issuer.issue(selector)).rejects.toThrow();
    expect(pinFiles()).toHaveLength(0);
  },
);

it("rejects a selection change during the second authority lookup", async () => {
  const readAuthority = vi.fn().mockResolvedValueOnce(reviewContext).mockImplementationOnce(async () => {
    const replacement = boundHistory();
    replacement.cycles[0].evidence = [{ ...evidence, label: "Changed after review" }];
    writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(replacement));
    return reviewContext;
  });
  await expect(measurementIssuer({ loadCurrentContext: readAuthority }).issue(selector)).rejects.toThrow("no longer matches");
  expect(pinFiles()).toHaveLength(0);
});

it("does not return a review if the selected evidence changes during pin publication", async () => {
  const realLink = (await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync;
  vi.mocked(linkSync).mockImplementationOnce((source, target) => {
    const replacement = boundHistory();
    replacement.cycles[0].evidence = [{ ...evidence, label: "Changed during publication" }];
    writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(replacement));
    realLink(source, target);
  });
  await expect(measurementIssuer().issue(selector)).rejects.toThrow("no longer matches");
  await expect(measurementIssuer().issue(selector)).rejects.toThrow("Conflicting review pin");
  expect(() => adapter().confirm(authority, command)).toThrow("Review no longer matches original pin");
  expect(store().load().version).toBe(1);
});

it("does not return a bound review if the cycle binding changes during pin publication", async () => {
  const realLink = (await vi.importActual<typeof import("node:fs")>("node:fs")).linkSync;
  vi.mocked(linkSync).mockImplementationOnce((source, target) => {
    const replacement = boundHistory();
    delete replacement.cycles[0].ownerContextDigest;
    writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(replacement));
    realLink(source, target);
  });
  await expect(measurementIssuer().issue(selector)).rejects.toThrow(/original cycle/i);
  expect(() => adapter().confirm(authority, command)).toThrow(/original cycle/i);
  const original = readFileSync(pinPath());
  await expect(measurementIssuer().issue(selector)).rejects.toThrow(/original cycle/i);
  expect(readFileSync(pinPath())).toEqual(original);
});

it("exposes an immutable reviewer snapshot, including the proposal and its original evidence", async () => {
  await expect(measurementIssuer({ reviewMeasurement(snapshot) {
    expect(Reflect.set(snapshot.owner, "actorId", "another-owner")).toBe(false);
    expect(Reflect.set(snapshot.item.proposal.sources, 0, "pages:foreign")).toBe(false);
    expect(Reflect.set(snapshot.evidence[0], "label", "New evidence")).toBe(false);
    Object.assign(snapshot.item.proposal, { measure: "Invented measure" });
  } }).issue(selector)).rejects.toThrow(TypeError);
  expect(pinFiles()).toHaveLength(0);
});

it("returns a trusted reason for holding but never creates a pin from a hold or unavailable review", async () => {
  const hold = { status: "hold", reason: "No agreed conversion definition" };
  await expect(measurementIssuer({ reviewMeasurement: async () => hold }).issue(selector)).resolves.toEqual(hold);
  for (const result of [undefined, { status: "hold", reason: " " }, { ...hold, unit: request.unit }])
    await expect(measurementIssuer({ reviewMeasurement: async () => result }).issue(selector)).rejects.toThrow();
  await expect(measurementIssuer({ reviewMeasurement: async () => { throw Error("Reviewer unavailable"); } })
    .issue(selector)).rejects.toThrow("Reviewer unavailable");
  expect(pinFiles()).toHaveLength(0);
});

it("requires a reviewed unit, unchanged measure and binding to this exact snapshot", async () => {
  let foreignBinding: string | undefined;
  const otherContext = { ...reviewContext, storyRevision: 3 };
  const different = boundHistory();
  different.cycles[0].ownerContextDigest = (await resolveMarketingOwnerContext(() => otherContext, scope)).digest;
  writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(different));
  await measurementIssuer({
    loadCurrentContext: () => otherContext,
    reviewMeasurement: (_, binding) => {
      foreignBinding = binding;
      return { status: "hold", reason: "Different story" };
    },
  }).issue(selector);
  expect(foreignBinding).toMatch(/^[0-9a-f]{64}$/);
  writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(boundHistory()));

  for (const change of [{ unit: "" }, { unit: " \t" }, { measure: "Different measure" }, { snapshotBinding: foreignBinding },
    { snapshotBinding: undefined }, { evidence: [evidence] }]) {
    await expect(measurementIssuer({ reviewMeasurement: (snapshot, binding) => ({ ...approved(snapshot, binding), ...change }) })
      .issue(selector)).rejects.toThrow();
  }
  expect(pinFiles()).toHaveLength(0);
});

it("rejects a stale hold when evidence changes during the final authority read", async () => {
  const loadCurrentContext = vi.fn().mockResolvedValueOnce(reviewContext).mockImplementationOnce(() => {
    const changed = boundHistory();
    changed.cycles[0].evidence = [{ ...evidence, label: "Later evidence" }];
    writeFileSync(historyPath(historyRoot, mapping, 1), JSON.stringify(changed));
    return reviewContext;
  });
  await expect(measurementIssuer({
    loadCurrentContext, reviewMeasurement: () => ({ status: "hold", reason: "No suitable unit" }),
  }).issue(selector)).rejects.toThrow("no longer matches");
  expect(pinFiles()).toHaveLength(0);
});

it("keeps one unit under competing reviews and confirms only the winning proposal", async () => {
  const units = [request.unit, "percentage"];
  const results = await Promise.allSettled(units.map(unit => measurementIssuer({
    reviewMeasurement: async (snapshot, binding) => ({ ...approved(snapshot, binding), unit }),
  }).issue(selector)));
  const winner = results.findIndex(result => result.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: new Error("Conflicting review pin") });
  expect(pinFiles()).toHaveLength(1);
  expect(() => adapter().confirm(authority, { ...command, unit: units[1 - winner] })).toThrow();
  expect(store().load().version).toBe(1);
  expect(adapter().confirm(authority, { ...command, unit: units[winner] })).toEqual({ state: "recorded", receipt });
  expect(store().load().version).toBe(2);
});
});
