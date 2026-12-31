/** Local #42 exchange verifier. Accept only the pinned synthetic transcript. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import fixture from "../docs/fixtures/marketing-question-v1.json";
import { currentFact, newTeam, receiveFact, requestFact } from "../lib/research/marketing-team";
import { historyStore } from "../lib/research/marketing-cycle";

const adapter = process.argv[2];
const bytes = readFileSync(0);
const input = JSON.parse(bytes.toString());
for (const key of ["fixture", "scope", "initial", "events"] as const) assert.deepEqual(input[key], fixture[key]);
assert.equal(input.steps.length, fixture.steps.length);
async function main() {
  const wah = adapter ? (await import(pathToFileURL(adapter).href)).openWah(bytes) : undefined;
  const root = mkdtempSync(join(tmpdir(), "owner-exchange-"));
  try {
    verify(root, wah);
  } finally {
    rmSync(root, { recursive: true, force: true });
    wah?.close();
  }
}

type Adapter = {
  request(scope: typeof fixture.scope, role: string, request: object): string;
  answer(scope: typeof fixture.scope, event: string, payload: object): object;
  snapshot(): { scope: object; actual: object; questions: object; requests: object;
    events: Record<string, object>; reviews: object };
  recordReview(scope: typeof fixture.scope, review: object): string;
};

function verify(root: string, wah?: Adapter) {
  const { scope, initial, control, siblingSite } = fixture;
  const stores = [scope, { ...scope, site: siblingSite }, control].map(mapping => {
    const store = historyStore(root, mapping);
    const team = newTeam(mapping, initial.planRevision, [initial.opportunity, initial.unrelated]
      .map(item => ({ ...item, reasoning: initial.question.reason })));
    store.commit(0, { team, cycles: [], outcomes: [] });
    return store;
  });
  const [store, ...controls] = stores;
  const before = controls.map(s => s.load());
  const first = store.load();
  if (wah) {
    const empty = wah.snapshot();
    assert.deepEqual(empty.scope, scope);
    for (const rows of [empty.questions, empty.requests, empty.events, empty.reviews])
      assert.equal(Object.keys(rows).length, 0);
  }
  const { id: question, ...details } = initial.question;
  for (const req of initial.requests) {
    assert.equal(req.question, question);
    const request = {
      ...details, question, revision: req.revision, opportunityRevision: initial.opportunity.revision,
    };
    const status = requestFact(first.history!.team, scope, req.role as "copywriter" | "social_media_manager", request);
    assert.equal(status, "open");
    if (wah) assert.equal(wah.request(scope, req.role, request), status);
  }
  store.commit(first.version, first.history!);
  const steps = fixture.steps.map(({ expect, ...step }, index) => {
    const original = input.events[step.event];
    const submitted = { ...original, capacity: step.replaceCapacity ?? original.capacity };
    const { actual: platform, ...observed } = wah
      ? { ...step, actual: wah.answer(scope, step.event, submitted) } : input.steps[index];
    assert.deepEqual(observed, step);
    const recorded = wah ? wah.snapshot().events[step.event] : original;
    assert.deepEqual(recorded, original);
    const { capacity, ...event } = step.replaceCapacity ? submitted : recorded;
    const { version, history } = store.load();
    const team = history!.team;
    const result = receiveFact(team, scope, step.event, { ...event, value: capacity });
    const actual = { result, factRevision: currentFact(team, initial.fact.id)?.revision,
      O1: team.reviews.filter(r => r.opportunity === initial.opportunity.id).length };
    assert.deepEqual(actual, expect);
    assert.deepEqual(platform, actual);
    store.commit(version, history!);
    return actual;
  });
  const team = store.load().history!.team;
  assert.deepEqual(controls.map(s => s.load()), before);
  const actual = {
    ownerQuestions: team.questions.length, requestingRoles: new Set(team.questions.flatMap(q => q.requests.map(r => r.role))).size,
    sourceEvents: team.events.filter(e => e.result === "accepted").map(e => e.key),
    retainedStaleEvents: team.events.filter(e => e.result === "retained_stale").map(e => e.key),
    currentCapacity: currentFact(team, initial.fact.id)?.payload.value,
    reconsiderations: Object.fromEntries(team.recommendations.map(r => [r.id, team.reviews.filter(v => v.opportunity === r.id).length])),
    unchangedSites: before.map(s => s.history!.team.scope.site), planRevision: team.planRevision,
  };
  const { authorizations, jobsCreated, sends, publications, ...projection } = fixture.expected;
  assert.deepEqual(actual, projection);
  if (wah) {
    for (const review of [...team.reviews].reverse()) {
      const beforeReturn = wah.snapshot();
      assert.throws(() => wah.recordReview({ ...scope, site: siblingSite }, review));
      assert.throws(() => wah.recordReview(scope, { ...review, opportunity: initial.unrelated.id }));
      assert.deepEqual(wah.snapshot(), beforeReturn);
      assert.equal(wah.recordReview(scope, review), "recorded");
      const afterReturn = wah.snapshot();
      assert.equal(wah.recordReview(scope, review), "replay");
      assert.deepEqual(wah.snapshot(), afterReturn);
    }
  }
  const final = wah ? wah.snapshot() : input;
  assert.deepEqual(final.actual, fixture.expected);
  if (wah) {
    assert.deepEqual(final.events, fixture.events);
    assert.equal(Object.keys(final.reviews).length, team.reviews.length);
  }
  console.log(JSON.stringify({ mode: wah ? "roundtrip" : "transcript", steps, actual,
    platformOnly: { authorizations, jobsCreated, sends, publications } }));
}
void main();
