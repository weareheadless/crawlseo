import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  monthlyInitiative: { findFirst: vi.fn() },
  opportunity: { findFirst: vi.fn() },
  site: { findFirst: vi.fn() },
  acceptInitiative: vi.fn(),
  decideInitiative: vi.fn(),
  decideCard: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    monthlyInitiative: mocks.monthlyInitiative,
    opportunity: mocks.opportunity,
    site: mocks.site,
  },
}));
vi.mock("@/lib/funnel/monthly-initiative-accept", () => ({
  acceptMonthlyInitiativeForSite: mocks.acceptInitiative,
  decideMonthlyInitiativeForSite: mocks.decideInitiative,
}));
vi.mock("@/lib/opportunities/decide", () => ({
  decideOpportunityAsExecutor: mocks.decideCard,
}));

import { POST as decide } from "@/app/api/internal/platform/projects/[projectId]/opportunities/[opportunityId]/decision/route";

const original = process.env.PLATFORM_INTERNAL_TOKEN;
const TOKEN = "platform-secret";
const PROJECT = "project-1";
const SITE = "site-1";
const INITIATIVE = "initiative-1";
const CARD = "card-1";

function req(body: unknown, token: string | null = TOKEN): Request {
  return new Request(`https://crawlseo.test/api/internal/platform/projects/${PROJECT}/opportunities/x/decision`, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function params(opportunityId = INITIATIVE) {
  return { params: Promise.resolve({ projectId: PROJECT, opportunityId }) };
}

describe("the platform opportunity decision route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PLATFORM_INTERNAL_TOKEN = TOKEN;
    mocks.monthlyInitiative.findFirst.mockResolvedValue({ id: INITIATIVE, decision: "pending", review: { siteId: SITE } });
    mocks.opportunity.findFirst.mockResolvedValue({ id: CARD });
    mocks.site.findFirst.mockResolvedValue({ id: SITE });
    mocks.acceptInitiative.mockResolvedValue({
      initiativeId: INITIATIVE,
      decision: "accepted",
      agentTaskId: null,
      leadTaskId: null,
      leadOpportunityId: null,
      cardsAccepted: 2,
      cardsAlreadyAccepted: 0,
      cardsLeftParked: 0,
      externallyManaged: true,
      message: "This Action is managed in the weareheadless platform. Approve, dismiss or publish it there.",
    });
    mocks.decideInitiative.mockResolvedValue(undefined);
    mocks.decideCard.mockResolvedValue({
      schemaVersion: "1.0",
      projectId: PROJECT,
      siteId: SITE,
      opportunityId: CARD,
      decision: "park",
      status: "parked",
      taskId: null,
      decidedBy: "Dana",
    });
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PLATFORM_INTERNAL_TOKEN;
    else process.env.PLATFORM_INTERNAL_TOKEN = original;
  });

  it("accepts a pending initiative through the initiative acceptance gate", async () => {
    const response = await decide(
      req({ decision: "accept", decidedBy: "Dana" }),
      params(INITIATIVE),
    );
    expect(response.status).toBe(200);
    expect(mocks.acceptInitiative).toHaveBeenCalledWith(
      expect.anything(),
      { siteId: SITE, initiativeId: INITIATIVE, decidedBy: "Dana" },
    );
    expect(await response.json()).toMatchObject({
      itemType: "monthly_initiative",
      initiativeId: INITIATIVE,
      decision: "accepted",
      status: "accepted",
      cardsAccepted: 2,
      externallyManaged: true,
    });
    expect(mocks.decideCard).not.toHaveBeenCalled();
  });

  it("parks or rejects an initiative without touching its cards", async () => {
    for (const [operation, stored] of [["park", "parked"], ["reject", "rejected"]] as const) {
      vi.clearAllMocks();
      mocks.monthlyInitiative.findFirst.mockResolvedValue({ id: INITIATIVE, decision: "pending", review: { siteId: SITE } });
      const response = await decide(
        req({ decision: operation, decidedBy: "Dana", reason: "Not this quarter." }),
        params(INITIATIVE),
      );
      expect(response.status).toBe(200);
      expect(mocks.decideInitiative).toHaveBeenCalledWith(expect.anything(), {
        siteId: SITE,
        initiativeId: INITIATIVE,
        decision: stored,
        decidedBy: "Dana",
        reason: "Not this quarter.",
      });
      expect(await response.json()).toMatchObject({
        itemType: "monthly_initiative",
        initiativeId: INITIATIVE,
        decision: stored,
        status: stored,
      });
      expect(mocks.acceptInitiative).not.toHaveBeenCalled();
      expect(mocks.decideCard).not.toHaveBeenCalled();
    }
  });

  it("routes a card id to the same executor decision path, with the project's site", async () => {
    mocks.monthlyInitiative.findFirst.mockResolvedValue(null);
    const response = await decide(
      req({ decision: "park", decidedBy: "Dana", reason: "Later." }),
      params(CARD),
    );
    expect(response.status).toBe(200);
    expect(mocks.decideCard).toHaveBeenCalledWith(expect.anything(), PROJECT, {
      siteId: SITE,
      opportunityId: CARD,
      decision: "park",
      decidedBy: "Dana",
      reason: "Later.",
    });
    expect(await response.json()).toMatchObject({
      itemType: "opportunity",
      opportunityId: CARD,
      decision: "park",
      status: "parked",
    });
  });

  it("answers 404 for an id in neither table", async () => {
    mocks.monthlyInitiative.findFirst.mockResolvedValue(null);
    mocks.opportunity.findFirst.mockResolvedValue(null);
    const response = await decide(req({ decision: "accept", decidedBy: "Dana" }), params("missing"));
    expect(response.status).toBe(404);
  });

  it("refuses an unauthenticated request and an invalid decision body", async () => {
    expect((await decide(req({ decision: "accept", decidedBy: "Dana" }, null), params(INITIATIVE))).status).toBe(401);
    expect((await decide(req({ decision: "approve", decidedBy: "Dana" }), params(INITIATIVE))).status).toBe(400);
    expect((await decide(req({ decision: "accept", decidedBy: "  " }), params(INITIATIVE))).status).toBe(400);
    expect(mocks.acceptInitiative).not.toHaveBeenCalled();
  });

  it("turns a gate refusal into the right status", async () => {
    mocks.acceptInitiative.mockRejectedValue(new Error("initiative is already accepted; only a pending initiative can be accepted"));
    const response = await decide(req({ decision: "accept", decidedBy: "Dana" }), params(INITIATIVE));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("already accepted") });
  });
});
