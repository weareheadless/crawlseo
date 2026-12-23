# Brandscript: one shared story for every app

Status: plan, 2026-12-22. Owner of the decision: the user. Joint work between
CrawlSEO (`/SEO`) and the weareheadless platform (`weareheadless/platform`).

## Goal

CrawlSEO stops treating content as keywords to place and starts treating it as
a story to tell: every recommendation, brief and draft says which customer it
speaks to, what that customer wants, what stands in the way, why this business
is the right guide, and what to do next (StoryBrand SB7). The story belongs to
the owner, is edited in the platform, and is read by every app: CrawlSEO,
Editorial, Cicero, market research, the webmaster.

## Principles

- One record. The owner's business profile on the platform is the source of
  truth (`docs/OWNER-KNOWLEDGE.md` on the platform: "the platform owns the
  owner's declarations; the business-knowledge document is the projection the
  rest of the product reads"). The brandscript is part of it.
- System proposes, owner accepts. CrawlSEO drafts a brandscript from evidence;
  nothing reaches a prompt as a business fact until the owner accepts it.
- Proof is never invented. Guide authority and stakes cite owner facts or
  verified trust evidence; an empty proof slot stays empty.
- Same for every tenant. Sites differ only in their accepted record. No flags,
  config keys, tenant cases or rollout lists.
- Story where it sells, answer where it informs. Commercial pages get the full
  SB7 shape; answer-first (AEO/blog) pages keep the answer on top and take the
  story lightly (guide proof + transitional CTA).

## The field

One new business-knowledge field, `brandscript`, published like the others
(provenance, `publicationUse`, locale, revision, withdrawal):

```
brandscript: {
  oneLiner: string                      // problem + solution + result
  segments: [                           // 1 to 3
    {
      key: string                       // stable id, e.g. "remote-investor"
      name: string                      // owner's words
      desire: string                    // the ONE thing they want
      problem: { external, internal, philosophical: string }
      villain?: string
      empathy: string                   // "we understand ..."
      proof: string[]                   // each cites an owner fact or trust evidence
      plan: [string, string, string]    // 3 steps
      directCta: string                 // must be one of conversionGoals
      transitionalCta?: string
      stakes: string                    // light, opportunity cost
      success: string
      searchStages?: string[]           // optional: how this hero searches at each stage
    }
  ]
}
```

## Fix first: make the knowledge trustworthy

These ship before the brandscript, because the brandscript inherits the trust
model:

1. Prompts read accepted facts only. `lib/site/brief.ts` falls back to the
   working revision today, so AI proposals reach every analysis prompt as
   business facts. Read owner-confirmed / accepted facts; pass AI observations
   only as labelled "unconfirmed" or not at all.
2. Define the fields. The research proposal prompt names fields without
   meaning, so `audienceMotivations` fills with search queries and `concerns`
   with analyst notes. Give each field a one-line definition, shared from one
   place.
3. One source for services and voice. Editorial brief and platform context read
   `SiteProfile.services` and `EDITORIAL_VOICE`; read the knowledge document,
   with `SiteProfile` only as fallback.
4. Contract matches code. `contracts/business-knowledge-v1.schema.json` lists
   11 fields; code and evidence-provider accept 15. Bring the contract to 15
   (16 with `brandscript`).
5. Publish what the owner already gave, without renaming it. The platform keeps
   `facts` out of the document because no field means "the owner's own
   statements" (platform `docs/SPEC.md` 7.7: nothing is renamed into a field it
   does not mean). Add that field, `ownerStatements`, owner-confirmed: it is the
   proof pool the brandscript may cite. `audience` stays unpublished; the
   brandscript segments are the field that means it, and the drafter reads the
   free text from the site context it already receives.

## Flow

```
CrawlSEO drafts  ──►  working revision (ai_observation, internal_only)
                        │  platform reads it via owner-context (view=working)
                        ▼
WAH Settings: "Your customers and story"   owner edits / accepts
                        │  publishOwnerKnowledge (existing channel, originSystem weareheadless)
                        ▼
knowledge document: brandscript (owner_confirmed, approved)
                        │
      ┌─────────────────┼───────────────────┬──────────────────┐
  CrawlSEO monthly   CrawlSEO editor     Editorial brief     Cicero / market
  audit + cards      brief + check       (evidence manifest)  research (later)
```

- Drafter (CrawlSEO): one Flash call per site, from the accepted profile,
  owner facts, the money pages in the crawl, and GSC queries that convert.
  Runs when no brandscript exists, and is offered again by the monthly review
  when evidence contradicts the accepted one (a proposal, never an overwrite).
- Owner surface (platform): a section on Settings under Business profile. Shows
  the draft per segment, editable, with "Accept story". Accepting publishes
  through the existing knowledge write. CrawlSEO's own business page shows the
  accepted brandscript read-only, with a link to edit in WAH.

## What uses it in CrawlSEO

- Monthly review: the pack carries the accepted brandscript. The analyst scores
  each money page on the 7-row SB7 checklist (hero clear, internal problem
  named, empathy plus proof, 3-step plan, one direct CTA, stakes and success)
  and every intervention names the segment and the SB7 element it fixes.
- Opportunities: each card is mapped to a segment and a story stage (problem
  aware → guide/plan → direct CTA). Cards with no segment stay valid; the
  label is information, not a gate.
- Editor brief and check: the brief carries the segment's brandscript slice,
  the direct CTA, the proof pool and prohibited claims. The draft is scored on
  the checklist before the owner approves it.

## Lockstep contract change

Adding `brandscript` touches four places that must change together:

- CrawlSEO `businessKnowledgeFieldsSchema` (strict) and the JSON contract.
- Platform `owner-knowledge.ts` `FIELDS` / `declarationValues`.
- Platform `owner-context` `declared` payload.
- evidence-provider `businessField` enum and manifest (for Editorial).

CrawlSEO ships the field first (accepts it, nobody writes it yet), then the
platform writes it.

## Phases and proof

0. Knowledge trust fixes (both sides). Proof: Susi and Atelier briefs contain
   only accepted/owner facts; unit tests per fix.
1. Field and contract (CrawlSEO, then evidence-provider). Proof: contract
   tests; a platform write with `brandscript` is accepted and read back.
2. Drafter (CrawlSEO). Proof: drafts for Susi and Atelier where every proof
   line cites a fact, every direct CTA is a conversion goal, 1 to 3 segments.
3. Owner surface (platform). Proof: on a disposable tenant, draft shown, edited,
   accepted, published, read back by CrawlSEO as owner_confirmed.
4. Consumers (CrawlSEO monthly review, cards, editor brief). Proof: replay Susi
   and Atelier; interventions name segment and SB7 element, briefs carry the
   CTA and proof, nothing invented.
5. Editorial and Cicero read it (later, via evidence-provider and the brand
   route).
