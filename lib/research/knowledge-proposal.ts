import type { PrismaClient } from "@prisma/client";

import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";
import { businessKnowledgeFieldDefinitions, writeBusinessKnowledge, type BusinessKnowledgeFields } from "@/lib/projects/business-knowledge";
import { isTrustedKnowledgeFact, knowledgeFactMeta, knowledgeFactValue } from "@/lib/projects/business-knowledge-facts";
import { requireResearchDispatch, rethrowDispatchLoss, type ResearchDispatch } from "@/lib/research/dispatch-authority";

/**
 * Research → business knowledge, as a proposal the owner still has to accept.
 *
 * Findings say what buyers care about in their own words. That is knowledge the
 * why-leg should be able to cite, but it is not owner-confirmed fact: the write
 * goes in as `research_observation` / `advised` / `internal_only`, next to a
 * source URL, and a confirmed field is never overwritten. There is no review
 * queue table — the working revision and its provenance status are the queue.
 */

/** Fields the proposal may write. Everything else stays the owner's or intake's. */
const PROPOSABLE_FIELDS = [
  "businessName", "services", "location", "serviceArea", "differentiators",
  "audienceMotivations", "concerns", "conversionGoals", "voice", "prohibitedClaims",
] as const;

/** Provenance statuses that mean a person already settled the value. */
const CONFIRMED_STATUSES = new Set(["owner_confirmed", "admin_confirmed", "verified"]);

const MAX_FINDINGS = 8;
const MAX_SUMMARY_CHARS = 600;
const MAX_FIELD_ITEMS = 30;
const MAX_ITEM_CHARS = 500;
/** Fields where a search-query form or an analyst note is obviously misplaced. */
const CUSTOMER_VOICE_FIELDS = new Set(["audienceMotivations", "concerns"]);
const ANALYST_NOTE_PREFIX = /^(?:finding|evidence|source|observation|insight|analysis)\s*[:\-]/i;
const SINGLE_VALUE_FIELDS = new Set(["businessName", "location", "voice"]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalisedItem(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function isSearchQueryOrAnalystNote(value: string, queryForms: ReadonlySet<string>): boolean {
  const trimmed = value.trim();
  return queryForms.has(normalisedItem(trimmed)) || ANALYST_NOTE_PREFIX.test(trimmed);
}

export type KnowledgeProposalResult = {
  /** Fields written to a new working revision. */
  proposed: string[];
  /** Fields left alone because a person already confirmed them. */
  skippedConfirmed: string[];
  /** Fields the model re-proposed unchanged: no revision was written for them. */
  unchanged: string[];
  /** Proposals the contract refused, with the reason. */
  rejected: Array<{ field: string; reason: string }>;
  /** Revision written, or null when nothing changed. */
  revision: number | null;
  /** Findings sent to the model, and how many the run had. */
  findingsSent: number;
  findingsTotal: number;
  /** Bounded inputs and values shortened or omitted from a proposal. */
  truncations: {
    findingsOmitted: number;
    summariesShortened: number;
    valueItemsOmitted: number;
    valueCharactersRemoved: number;
  };
  /** Set when the step could not run at all (not configured, no findings). */
  note: string | null;
};

export async function proposeKnowledgeFromResearch(
  db: PrismaClient,
  opts: { projectId: string; siteId: string; runId: string; dispatch?: ResearchDispatch }
): Promise<KnowledgeProposalResult> {
  if (opts.dispatch) {
    if (opts.dispatch.projectId !== opts.projectId || opts.dispatch.siteId !== opts.siteId || opts.dispatch.runId !== opts.runId) {
      throw new Error("RESEARCH_RUN_DISPATCH_MISMATCH");
    }
    await requireResearchDispatch(db, opts.dispatch);
  }
  const beforeAttempt = opts.dispatch
    ? () => requireResearchDispatch(db, opts.dispatch!)
    : undefined;
  const empty: KnowledgeProposalResult = {
    proposed: [], skippedConfirmed: [], unchanged: [], rejected: [],
    revision: null, findingsSent: 0, findingsTotal: 0,
    truncations: { findingsOmitted: 0, summariesShortened: 0, valueItemsOmitted: 0, valueCharactersRemoved: 0 },
    note: null,
  };

  const site = await db.site.findFirst({
    where: { id: opts.siteId, projectId: opts.projectId, retiredAt: null, project: { retiredAt: null } },
    select: { id: true, domain: true },
  });
  if (!site) return { ...empty, note: "the site is not active for this project" };

  const findings = await db.researchFinding.findMany({
    where: {
      runId: opts.runId,
      run: {
        projectId: opts.projectId,
        siteId: opts.siteId,
        site: { projectId: opts.projectId, retiredAt: null, project: { retiredAt: null } },
        project: { retiredAt: null },
      },
    },
    select: { id: true, type: true, theme: true, summary: true, demandQueries: true, evidenceSourceIds: true },
    // Newest first: the bound below must not keep the oldest findings and drop
    // the ones this run just produced.
    orderBy: { createdAt: "desc" },
  });
  if (findings.length === 0) return { ...empty, note: "the run produced no findings" };

  const head = await db.businessKnowledgeDocument.findUnique({
    where: { projectId: opts.projectId },
    select: { id: true, logicalId: true, revision: true, acceptedRevision: true },
  });
  let currentFields: Record<string, unknown> = {};
  let acceptedFields: Record<string, unknown> = {};
  if (head) {
    if (!Number.isInteger(head.revision) || head.revision < 1) {
      return { ...empty, findingsTotal: findings.length, note: "the working knowledge revision is malformed" };
    }
    const workingRevision = await db.businessKnowledgeRevision.findUnique({
      where: { documentId_revision: { documentId: head.id, revision: head.revision } },
      select: { fields: true },
    });
    if (!workingRevision || !isObjectRecord(workingRevision.fields)) {
      return { ...empty, findingsTotal: findings.length, note: "the working knowledge revision is missing or malformed" };
    }
    currentFields = workingRevision.fields;
    if (head.acceptedRevision != null) {
      if (!Number.isInteger(head.acceptedRevision) || head.acceptedRevision < 1 || head.acceptedRevision > head.revision) {
        return { ...empty, findingsTotal: findings.length, note: "the accepted knowledge revision is malformed" };
      }
      const pinnedRevision = await db.businessKnowledgeRevision.findUnique({
        where: { documentId_revision: { documentId: head.id, revision: head.acceptedRevision } },
        select: { fields: true },
      });
      if (!pinnedRevision || !isObjectRecord(pinnedRevision.fields)) {
        return { ...empty, findingsTotal: findings.length, note: "the accepted knowledge revision is missing or malformed" };
      }
      acceptedFields = pinnedRevision.fields;
    }
  }

  const config = contentWriterConfig();
  if (!config) return { ...empty, findingsTotal: findings.length, note: "the content model is not configured" };

  const currentValues = Object.fromEntries(
    PROPOSABLE_FIELDS
      .filter((field) => Object.hasOwn(currentFields, field))
      .map((field) => [field, knowledgeFactValue(currentFields[field])])
  );

  // Every finding's source URLs are needed to attribute a proposed field to the
  // page that supports it.
  const sourceIds = [...new Set(findings.flatMap((finding) =>
    Array.isArray(finding.evidenceSourceIds)
      ? finding.evidenceSourceIds.filter((id): id is string => typeof id === "string")
      : []
  ))];
  const sources = sourceIds.length
    ? await db.researchSource.findMany({
        where: {
          id: { in: sourceIds },
          runId: opts.runId,
          run: {
            projectId: opts.projectId,
            siteId: opts.siteId,
            site: { projectId: opts.projectId, retiredAt: null, project: { retiredAt: null } },
            project: { retiredAt: null },
          },
        },
        select: { id: true, url: true },
      })
    : [];
  const urlBySource = new Map(sources.map((source) => [source.id, source.url]));

  const sent = findings.slice(0, MAX_FINDINGS);
  const truncations = {
    findingsOmitted: findings.length - sent.length,
    summariesShortened: sent.filter((finding) => finding.summary.length > MAX_SUMMARY_CHARS).length,
    valueItemsOmitted: 0,
    valueCharactersRemoved: 0,
  };
  const payload = sent.map((finding, index) => ({
    index,
    type: finding.type,
    theme: finding.theme,
    summary: finding.summary.slice(0, MAX_SUMMARY_CHARS),
    demandQueries: finding.demandQueries ?? [],
    sourceUrls: (Array.isArray(finding.evidenceSourceIds) ? finding.evidenceSourceIds : [])
      .filter((id): id is string => typeof id === "string")
      .map((id) => urlBySource.get(id))
      .filter((url): url is string => Boolean(url)),
  }));
  const queryForms = new Set(
    payload.flatMap((entry) => (Array.isArray(entry.demandQueries) ? entry.demandQueries : []))
      .filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
      .map(normalisedItem)
  );

  const system = [
    "You maintain a company's business-knowledge document from market research findings.",
    "Return only facts the findings actually support, in the language of the findings.",
    "Never restate a finding's opinion as a confirmed business fact, and never invent a number, price, or legal rule.",
    `Allowed fields: ${PROPOSABLE_FIELDS.join(", ")}.`,
    "Field meanings:",
    businessKnowledgeFieldDefinitions(PROPOSABLE_FIELDS),
    "businessName, location and voice are single strings; the others are short lists.",
    "Return exactly one JSON object: { updates: [{ field, value, finding_indexes: [n] }] }.",
    "Omit a field when the findings add nothing to it. Return { updates: [] } when nothing is supported.",
  ].join("\n");

  let decoded: unknown;
  try {
    decoded = await chatJson({
      config,
      system,
      user: JSON.stringify({ current: currentValues, findings: payload }),
      attempts: 3,
      beforeAttempt,
    });
  } catch (error) {
    rethrowDispatchLoss(error);
    return { ...empty, findingsTotal: findings.length, findingsSent: sent.length, truncations,
      note: error instanceof Error ? error.message.slice(0, 240) : "the model call failed" };
  }

  const rows = Array.isArray((decoded as { updates?: unknown })?.updates) ? (decoded as { updates: unknown[] }).updates : [];
  const changes: Record<string, unknown> = {};
  const proposed: string[] = [];
  const skippedConfirmed: string[] = [];
  const unchanged: string[] = [];
  const rejected: Array<{ field: string; reason: string }> = [];

  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      rejected.push({ field: "unknown", reason: "proposal entry is not an object" });
      continue;
    }
    const row = raw as { field?: unknown; value?: unknown; finding_indexes?: unknown };
    const field = typeof row.field === "string" ? row.field : "";
    if (!(PROPOSABLE_FIELDS as readonly string[]).includes(field)) {
      rejected.push({ field: field || "unknown", reason: "field is not proposable from research" });
      continue;
    }
    const scalar = SINGLE_VALUE_FIELDS.has(field);
    if (
      (scalar && (typeof row.value !== "string" || !row.value.trim())) ||
      (!scalar && (!Array.isArray(row.value) || row.value.length === 0 ||
        row.value.some((item) => typeof item !== "string" || !item.trim())))
    ) {
      rejected.push({ field, reason: scalar ? "value must be a non-empty string" : "value must be a non-empty list of strings" });
      continue;
    }
    const existing = currentFields[field];
    if (
      Object.hasOwn(acceptedFields, field) ||
      (existing &&
        (isTrustedKnowledgeFact(existing) || CONFIRMED_STATUSES.has(knowledgeFactMeta(existing).provenanceStatus)))
    ) {
      skippedConfirmed.push(field);
      continue;
    }

    const rawItems = Array.isArray(row.value) ? row.value as string[] : [row.value as string];
    const guardCustomerVoice = CUSTOMER_VOICE_FIELDS.has(field);
    const keptItems = guardCustomerVoice
      ? rawItems.filter((item) => !isSearchQueryOrAnalystNote(item, queryForms))
      : rawItems;
    if (guardCustomerVoice && rawItems.length > 0 && keptItems.length === 0) {
      rejected.push({ field, reason: "value reads as a search query or an analyst note, not the customer's own voice" });
      continue;
    }
    const boundedItems = keptItems.slice(0, MAX_FIELD_ITEMS);
    if (Array.isArray(row.value)) truncations.valueItemsOmitted += keptItems.length - boundedItems.length;
    truncations.valueCharactersRemoved += boundedItems.reduce(
      (removed, item) => removed + Math.max(0, item.trim().length - MAX_ITEM_CHARS),
      0
    );
    const value = Array.isArray(row.value)
      ? boundedItems.map((item) => item.trim().slice(0, MAX_ITEM_CHARS))
      : boundedItems.length > 0 ? boundedItems[0]!.slice(0, MAX_ITEM_CHARS) : null;
    if (!value || (Array.isArray(value) && value.length === 0)) {
      rejected.push({ field, reason: "no usable value" });
      continue;
    }

    // The write must be attributable: a proposal that names no finding index has
    // no evidence URI, and the owner cannot check where it came from.
    const indexes = Array.isArray(row.finding_indexes) ? row.finding_indexes : [];
    if (
      indexes.length === 0 ||
      indexes.some((index) => !Number.isInteger(index) || (index as number) < 0 || (index as number) >= sent.length)
    ) {
      rejected.push({ field, reason: "finding indexes must be a non-empty list of valid finding indexes" });
      continue;
    }
    const evidenceUri = indexes
      .flatMap((index) => payload[index as number].sourceUrls)
      .find((url): url is string => typeof url === "string");
    if (!evidenceUri) {
      rejected.push({ field, reason: "no source URL could be attributed" });
      continue;
    }

    const previous = knowledgeFactValue(existing).join("; ");
    const next = Array.isArray(value) ? value.join("; ") : value;
    if (previous && previous === next) {
      unchanged.push(field);
      continue;
    }

    const now = new Date().toISOString();
    changes[field] = {
      value,
      provenance: {
        kind: "research_observation",
        sourceId: "research-bridge",
        originSystem: "crawlseo",
        originRecordId: opts.runId.slice(0, 100),
        originRevision: null,
        actor: { type: "researcher", id: "research-bridge" },
        status: "advised",
        recordedAt: now,
        observedAt: now,
        evidenceUri,
      },
      publicationUse: "internal_only",
    };
    proposed.push(field);
  }

  if (proposed.length === 0) {
    return {
      proposed, skippedConfirmed, unchanged, rejected, revision: null,
      findingsSent: sent.length, findingsTotal: findings.length, truncations, note: null,
    };
  }

  const project = await db.project.findUniqueOrThrow({ where: { id: opts.projectId }, select: { workspaceId: true } });
  try {
    const written = await writeBusinessKnowledge(
      {
        workspaceId: project.workspaceId,
        projectId: opts.projectId,
        documentId: head?.logicalId ?? `business-${opts.projectId}`,
        expectedRevision: head?.revision ?? 0,
        idempotencyKey: `research-bridge:${opts.runId}`,
        reason: "Proposed from market research findings; unverified, not owner-confirmed",
        changes: changes as BusinessKnowledgeFields,
      },
      {
        credentialId: "internal-research-bridge",
        servicePrincipalId: "research-bridge",
        workspaceId: project.workspaceId,
        projectId: opts.projectId,
        scopes: ["document:write"],
      },
      undefined,
      { client: db, siteId: opts.siteId, domain: site.domain, dispatch: opts.dispatch }
    );
    return {
      proposed, skippedConfirmed, unchanged, rejected, revision: written.revision,
      findingsSent: sent.length, findingsTotal: findings.length, truncations, note: null,
    };
  } catch (error) {
    rethrowDispatchLoss(error);
    return { proposed: [], skippedConfirmed, unchanged, rejected, revision: null, findingsSent: sent.length, findingsTotal: findings.length, truncations,
      note: error instanceof Error ? error.message.slice(0, 240) : "the knowledge write failed" };
  }
}
