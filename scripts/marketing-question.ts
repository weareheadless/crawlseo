/** Local #42 exchange verifier. Accept only the pinned synthetic transcript. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fixture from "../docs/fixtures/marketing-question-v1.json";
import { currentFact, newTeam, receiveFact, requestFact } from "../lib/research/marketing-team";
import { historyStore } from "../lib/research/marketing-cycle";

const input = JSON.parse(readFileSync(0, "utf8"));
for (const key of ["fixture", "scope", "initial", "events"] as const) assert.deepEqual(input[key], fixture[key]);
assert.equal(input.steps.length, fixture.steps.length);
const root = mkdtempSync(join(tmpdir(), "owner-exchange-"));
try {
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
  const { id: question, ...details } = initial.question;
  for (const req of initial.requests) {
    assert.equal(req.question, question);
    requestFact(first.history!.team, scope, req.role as "copywriter" | "social_media_manager", {
      ...details, question, revision: req.revision, opportunityRevision: initial.opportunity.revision,
    });
  }
  store.commit(first.version, first.history!);
  const steps = fixture.steps.map(({ expect, ...step }, index) => {
    const { actual: platform, ...observed } = input.steps[index];
    assert.deepEqual(observed, step);
    const { capacity, ...event } = input.events[step.event];
    const { version, history } = store.load();
    const team = history!.team;
    const result = receiveFact(team, scope, step.event, { ...event, value: step.replaceCapacity ?? capacity });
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
  assert.deepEqual(input.actual, fixture.expected);
  console.log(JSON.stringify({ steps, actual, platformOnly: { authorizations, jobsCreated, sends, publications } }));
} finally { rmSync(root, { recursive: true, force: true }); }
