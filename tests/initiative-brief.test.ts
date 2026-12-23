import { describe, expect, it, vi } from "vitest";

import {
  SHARED_WRITING_RULES,
  composeInitiativeInstructions,
  editorialRules,
  initiativeOperatorInstructions,
  type InitiativeBriefInput,
} from "@/lib/agent-tasks/initiative-brief";

const INITIATIVE: InitiativeBriefInput = {
  title: "Recover the commercial pages",
  outcome: "Each buying page answers the query it ranks for.",
  pages: ["/guides/puerto-aventuras", " /buy/villa "],
  doneWhen: "Both pages answer their own query in the first two paragraphs.",
  successMeasure: "Non-brand clicks to the guide rise over one month.",
  reviewDate: new Date("2027-01-15T00:00:00Z"),
  size: "medium",
};

const fact = (value: string | string[], publicationUse: string) => ({
  value,
  provenance: { kind: "owner_input", status: "owner_confirmed" },
  publicationUse,
});

describe("the initiative brief", () => {
  it("states the outcome, the pages, done-when, the measure and the date", () => {
    const text = composeInitiativeInstructions(INITIATIVE, {});

    expect(text).toContain("This task delivers one accepted monthly initiative.");
    expect(text).toContain("INITIATIVE\nRecover the commercial pages\nSize: medium");
    expect(text).toContain("OUTCOME\nEach buying page answers the query it ranks for.");
    // A page is trimmed, never re-spelled: the review stores paths, and the
    // writer needs them as they are.
    expect(text).toContain("PAGES\n- /guides/puerto-aventuras\n- /buy/villa");
    expect(text).toContain("DONE WHEN\nBoth pages answer their own query in the first two paragraphs.");
    expect(text).toContain("SUCCESS MEASURE\nNon-brand clicks to the guide rise over one month.");
    expect(text).toContain("REVIEW DATE\n2027-01-15");
  });

  it("returns the body only, because the prompt builder prints the header", () => {
    const text = composeInitiativeInstructions(INITIATIVE, {});
    expect(text.startsWith("OPERATOR INSTRUCTIONS")).toBe(false);
    expect(text.startsWith("This task delivers")).toBe(true);
  });

  it("asks for the pages when the review named none, instead of inventing them", () => {
    const text = composeInitiativeInstructions({ ...INITIATIVE, pages: [] }, {});
    expect(text).toContain("Choose the pages the outcome needs and say why in design-notes.md.");
    expect(text).not.toContain("PAGES\n- ");
  });

  it("falls back to the honest wording when a field is blank", () => {
    const text = composeInitiativeInstructions({ ...INITIATIVE, doneWhen: "  ", successMeasure: "" }, {});
    expect(text).toContain("DONE WHEN\nWhen the outcome above is true on every page listed.");
    expect(text).toContain("SUCCESS MEASURE\nThe review named no measure; report what evidence would show the outcome.");
  });

  it("carries the owner's voice, the claims to avoid and the audience's concerns", () => {
    const fields = {
      voice: fact("Warm, direct, first person.", "approved"),
      prohibitedClaims: fact(["Never promise a guaranteed return"], "prohibited"),
      concerns: fact(["Is Puerto Aventuras safe for families?"], "internal_only"),
    };

    const rules = editorialRules(fields);
    expect(rules).toEqual([
      "Write in the owner's voice: Warm, direct, first person.",
      "Do not make these claims: Never promise a guaranteed return",
      "The reader's own concerns, to answer rather than avoid: Is Puerto Aventuras safe for families?",
    ]);
    const text = composeInitiativeInstructions(INITIATIVE, fields);
    for (const rule of rules) expect(text).toContain(rule);
  });

  it("says when the business stores no editorial rules and still gives the shared ones", () => {
    const text = composeInitiativeInstructions(INITIATIVE, {});
    expect(text).toContain("EDITORIAL RULES\nNo editorial rules are stored for this business; follow the rules below.");
    expect(text).toContain(SHARED_WRITING_RULES[0]!);
    expect(text).toContain(SHARED_WRITING_RULES[1]!);
    expect(text).toContain(SHARED_WRITING_RULES[2]!);
  });

  it("omits the size line when the review did not state one", () => {
    const text = composeInitiativeInstructions({ ...INITIATIVE, size: undefined }, {});
    expect(text).toContain("INITIATIVE\nRecover the commercial pages\n\nOUTCOME");
    expect(text).not.toContain("Size:");
  });

  it("reads the rules from the project's accepted knowledge revision", async () => {
    const db = {
      businessKnowledgeDocument: {
        findUnique: vi.fn(async () => ({
          revision: 2,
          acceptedRevision: 2,
          revisions: [
            { revision: 2, fields: { voice: fact("Plain and concrete.", "approved") } },
          ],
        })),
      },
    };

    const text = await initiativeOperatorInstructions(db as never, "proj-1", INITIATIVE);

    expect(text).toContain("Write in the owner's voice: Plain and concrete.");
    expect(db.businessKnowledgeDocument.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: "proj-1" } })
    );
  });

  it("reads the owner's working facts but not an unconfirmed observation", async () => {
    const db = {
      businessKnowledgeDocument: {
        findUnique: vi.fn(async () => ({
          revision: 1,
          acceptedRevision: null,
          revisions: [{
            revision: 1,
            fields: {
              voice: fact("Plain and concrete.", "approved"),
              concerns: {
                value: ["AI guess: buyers worry about the price"],
                provenance: { kind: "ai_observation", status: "assumed" },
                publicationUse: "internal_only",
              },
            },
          }],
        })),
      },
    };

    const text = await initiativeOperatorInstructions(db as never, "proj-1", INITIATIVE);

    expect(text).toContain("Write in the owner's voice: Plain and concrete.");
    expect(text).not.toContain("AI guess: buyers worry about the price");
  });

  it("writes the shared rules only when the site has no project", async () => {
    const db = { businessKnowledgeDocument: { findUnique: vi.fn(async () => null) } };

    const text = await initiativeOperatorInstructions(db as never, null, INITIATIVE);

    // Without a project there is nothing to look up, and the shared rules still
    // apply; the brief never becomes empty.
    expect(db.businessKnowledgeDocument.findUnique).not.toHaveBeenCalled();
    expect(text).toContain("No editorial rules are stored for this business");
    expect(text).toContain(SHARED_WRITING_RULES[0]!);
  });

  const brandscriptValue = () => ({
    oneLiner: "Retapisser un fauteuil pour lui redonner sa place.",
    segments: [
      {
        key: "heritage-owners",
        name: "Propriétaires attachés à leur mobilier",
        desire: "Garder un fauteuil qui a une histoire",
        problem: { external: "Le tissu est usé", internal: "Je crains de devoir m'en séparer", philosophical: "Un meuble ancien mérite d'être sauvé" },
        empathy: "Nous comprenons l'attachement à un meuble de famille.",
        proof: ["Chaque siège est retapissé à la main dans l'atelier [ownerStatements:0]"],
        plan: ["Décrire le siège", "Choisir le tissu", "Récupérer le fauteuil restauré"],
        directCta: "Demander un devis",
        transitionalCta: "Lire le guide des tissus",
        stakes: "Un fauteuil oublié au grenier",
        success: "Un fauteuil qui se transmet encore",
        searchStages: ["retapisser un fauteuil"],
      },
    ],
  });

  it("carries the matching story slice, direct CTA, trusted proof pool and prohibited claims", () => {
    const fields = {
      brandscript: { value: brandscriptValue(), provenance: { kind: "owner_input", status: "owner_confirmed" }, publicationUse: "approved" },
      ownerStatements: fact(["Chaque siège est retapissé à la main dans l'atelier."], "approved"),
      verifiedTrustEvidence: fact(["Atelier ouvert depuis 1988"], "approved"),
      prohibitedClaims: fact(["Ne jamais promettre un délai garanti"], "prohibited"),
    };
    const text = composeInitiativeInstructions(INITIATIVE, fields, {});

    expect(text).toContain("STORY SLICE");
    expect(text).toContain("Owner-accepted brandscript (trusted).");
    expect(text).toContain("No page or job mapped this work to a segment; segments available as context (do not invent a different story): heritage-owners — Propriétaires attachés à leur mobilier");
    expect(text).not.toContain("Segment: heritage-owners");
    expect(text).not.toContain("Direct CTA:");
    expect(text).toContain("TRUSTED PROOF POOL\n- Atelier ouvert depuis 1988\n- Chaque siège est retapissé à la main dans l'atelier.");
    expect(text).toContain("Prohibited claims: Ne jamais promettre un délai garanti");
  });

  it("labels an AI draft story unconfirmed without promoting its proof to trusted facts", async () => {
    const db = {
      businessKnowledgeDocument: {
        findUnique: vi.fn(async () => ({
          revision: 1,
          acceptedRevision: null,
          revisions: [{
            revision: 1,
            fields: {
              brandscript: {
                value: brandscriptValue(),
                provenance: { kind: "ai_observation", status: "assumed" },
                publicationUse: "internal_only",
              },
              ownerStatements: fact(["Chaque siège est retapissé à la main dans l'atelier."], "approved"),
            },
          }],
        })),
      },
    };
    const text = await initiativeOperatorInstructions(db as never, "proj-1", INITIATIVE);
    expect(text).toContain("Draft story, unconfirmed");
    expect(text).toContain("No page or job mapped this work to a segment");
    expect(text).not.toContain("Segment: heritage-owners");
    expect(text).not.toContain("[ownerStatements:0]");
    expect(text).toContain("TRUSTED PROOF POOL\n- Chaque siège est retapissé à la main dans l'atelier.");
  });
});
