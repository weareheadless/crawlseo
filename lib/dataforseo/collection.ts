import type { PrismaClient } from "@prisma/client";

import {
  executeDataForSeoKeywordOverview,
  executeDataForSeoKeywordSuggestions,
  executeDataForSeoRelatedKeywords,
  executeDataForSeoOrganicSerp,
  performDataForSeoOperation,
  REFERRING_DOMAINS_LIMIT,
} from "@/lib/dataforseo/client";
import { ingestAiVisibility, type AiVisibilityObservation } from "@/lib/dataforseo/ai-visibility-adapter";
import { resolveRankedResult, type ResolvedResult } from "@/lib/dataforseo/serp-attribution";
import { extractSerpCompetitors } from "@/lib/dataforseo/serp-competitors";
import { storeEvidenceRecord, type EvidenceDimensions } from "@/lib/funnel/evidence";
import { decryptCredential } from "@/lib/encryption";
import { claimConnectorBudget, projectConnectorBudget, reserveProjectConnectorBudget, settleConnectorBudget, ConnectorError } from "@/lib/connectors/service";
import type { ServicePrincipalContext } from "@/lib/auth/service-credentials";
import { createHash } from "node:crypto";
import { canonicalKeyword } from "@/lib/research/keyword-identity";

/**
 * Paid collection primitives (plan §2.2, Wave 0.5).
 *
 * One implementation used by both the collection scripts and the join runner, so
 * a follow-up join and a manual run record the same evidence with the same
 * provenance. Every provider call stores a RawProviderResponse first; provider
 * metrics are refused without one.
 */

export type BundleCollectionContext = {
  siteId: string;
  runId: string;
  expectedMicros: number;
  /** Only an explicit resume can replace a claim released before dispatch. */
  retryReleased?: boolean;
  beforeDispatch: (estimateMicros: number) => Promise<void>;
  recordCharge: (micros: number, uncertain?: boolean) => void;
};

export const DISCOVERY_PRODUCTS = ["keyword_related", "keyword_suggestions"] as const;
export type DiscoveryProduct = typeof DISCOVERY_PRODUCTS[number];

export type CollectionInput = {
  projectId: string;
  siteId: string | null;
  queries: string[];
  languageCode: string;
  locationCode: number;
  domain?: string;
  /** SERP device; rankings differ between desktop and mobile. */
  device?: "desktop" | "mobile";
  /**
   * Recorded for audit. Bundle purchases are identified by the run and
   * provider targets, independently of the attempt that claimed them.
   */
  attempt?: string;
  /** A bundle plans and reserves each source independently. Other callers collect both. */
  discoveryProduct?: DiscoveryProduct;
  /**
   * The cluster each query belongs to, when the caller already resolved it.
   *
   * CMP-003 writes `competitor_rank` rows alongside a snapshot. Their cluster is a
   * stored membership fact; rather than make this collector read the membership
   * table on every SERP, the caller that knows it passes it. A query missing from
   * this map is stored unclustered, never guessed.
   */
  clusterByQuery?: Map<string, string>;
  bundle?: BundleCollectionContext;
};

export type CollectedEvidence = {
  id: string;
  kind: string;
  observedAt: Date;
  dimensions: unknown;
  metrics: unknown;
};

export type CollectionOutput = { evidence: CollectedEvidence[]; spentMicros: number };

export type CollectionDb = Pick<PrismaClient, "rawProviderResponse" | "evidenceRecord" | "providerCredential"> &
  Parameters<typeof storeEvidenceRecord>[0];

const microsOf = (value: number | null | undefined) => (value == null ? 0 : value);

function collectionTargets(detail: Record<string, unknown>): string[] {
  // Discovery, SERP and AI Overview dispatch one target per call, even when
  // the collector was given a longer list. Only keyword metrics buy a batch.
  const single = detail.seed ?? detail.query ?? detail.question;
  const values = typeof single === "string" ? [single] : Array.isArray(detail.queries) ? detail.queries : [];
  return values.filter((value): value is string => typeof value === "string").map(canonicalKeyword).sort();
}

/**
 * Every paid call reserves against the project's DS-08 allowance before it runs
 * and settles the actual cost after. Without this the monthly ledger never sees
 * the spend (Atelier showed $0.50 remaining after ~$0.16 had been spent).
 *
 * The reservation idempotency key is per (operation, target, period), so the
 * ledger counts a target once per budget period even if it is collected twice.
 * A prior settled reservation is not settled again.
 */
export async function withResearchBudget<T>(
  projectId: string,
  input: {
    operation: string;
    detail: Record<string, unknown>;
    run: () => Promise<T>;
    costOf: (result: T) => number;
    /**
     * Expected cost to reserve. Reserving the full per-operation ceiling blocks a
     * $0.012 call whenever less than $0.10 remains, which is what made every
     * collection fail silently near the end of the monthly allowance.
     */
    expectedMicros?: number;
    bundle?: BundleCollectionContext;
    costKnown?: (result: T) => boolean;
    beforeDispatch?: () => Promise<void>;
  }
): Promise<{ result: T; spentMicros: number; actualMicros: number | null; skippedSettle: boolean }> {
  const principal = { projectId } as ServicePrincipalContext;
  if (input.bundle) {
    const budget = await projectConnectorBudget(principal);
    if (!budget.configured || !budget.allowanceMicros || budget.currency !== "USD") {
      throw new ConnectorError("A USD research allowance is required before paid collection", 409);
    }
    const detail = {
      ...input.detail,
      siteId: input.bundle.siteId,
      runId: input.bundle.runId,
    };
    const { locale, device } = input.detail;
    const targets = collectionTargets(detail);
    const keyHash = createHash("sha256").update(JSON.stringify({ locale, device, targets })).digest("hex").slice(0, 32);
    const expectedMicros = input.bundle.expectedMicros;
    if (!Number.isSafeInteger(expectedMicros) || expectedMicros <= 0) {
      throw new ConnectorError("Bundle collection estimate must be a positive safe integer", 400);
    }
    const { reservation, created } = await claimConnectorBudget(principal, {
      siteId: input.bundle.siteId,
      period: budget.period,
      policyRevision: budget.policyRevision,
      idempotencyKey: `bundle-collect:${input.operation}:${input.bundle.runId}:${input.bundle.siteId}:${keyHash}`,
      amountMicros: String(expectedMicros),
      currency: "USD",
      operation: input.operation,
      detail,
    }, {
      retryReleased: input.bundle.retryReleased === true,
      bundle: {
        runId: input.bundle.runId,
        overlaps: (prior) => {
          if (!prior || typeof prior !== "object" || Array.isArray(prior)) return true;
          const previous = collectionTargets(prior);
          return !previous.length || (prior.locale === locale && prior.device === device &&
            previous.some(target => targets.includes(target)));
        },
      },
    });
    if (!created) throw new ConnectorError("Bundle collection reservation already exists; refusing duplicate dispatch", 409);
    try {
      await input.bundle.beforeDispatch(expectedMicros);
    } catch (error) {
      await settleConnectorBudget(principal, reservation.id, { status: "released" });
      throw error;
    }

    let charged = false;
    try {
      const result = await input.run();
      const candidateCost = input.costOf(result);
      const known = (input.costKnown?.(result) ?? true)
        && Number.isSafeInteger(candidateCost)
        && candidateCost >= 0;
      const spentMicros = known ? candidateCost : expectedMicros;
      input.bundle.recordCharge(spentMicros, !known);
      charged = true;
      try {
        await settleConnectorBudget(principal, reservation.id, known
          ? { status: "settled", actualCostMicros: String(spentMicros) }
          : { status: "uncertain" });
      } catch (error) {
        try {
          await settleConnectorBudget(principal, reservation.id, { status: "uncertain" });
        } catch { /* Keep the original settlement error. */ }
        throw error;
      }
      return { result, spentMicros, actualMicros: known ? candidateCost : null, skippedSettle: false };
    } catch (error) {
      if (!charged) {
        // A provider throw is ambiguous once dispatch has begun; retain the estimate.
        const estimate = expectedMicros;
        input.bundle.recordCharge(estimate, true);
        try {
          await settleConnectorBudget(principal, reservation.id, { status: "uncertain" });
        } catch { /* The charge was recorded; preserve the original failure. */ }
      }
      throw error;
    }
  }
  const budget = await projectConnectorBudget(principal);
  if (!budget.configured || !budget.allowanceMicros || budget.currency !== "USD") {
    throw new ConnectorError("A USD research allowance is required before paid collection", 409);
  }
  const period = budget.period;
  const key = `collect:${input.operation}:${createHash("sha256").update(JSON.stringify({ ...input.detail, period })).digest("hex").slice(0, 32)}`;
  const reservation = await reserveProjectConnectorBudget(principal, {
    period,
    policyRevision: budget.policyRevision,
    idempotencyKey: key,
    amountMicros: String(Math.min(input.expectedMicros ?? Number(budget.maxOperationMicros ?? 0), Number(budget.maxOperationMicros ?? 0))),
    currency: "USD",
    operation: input.operation,
    detail: input.detail,
  }, { requireNew: true });
  const reservedMicros = Math.min(
    input.expectedMicros ?? Number(budget.maxOperationMicros ?? 0),
    Number(budget.maxOperationMicros ?? 0),
  );
  let dispatched = false;
  try {
    try {
      await input.beforeDispatch?.();
    } catch (error) {
      try {
        await settleConnectorBudget(principal, reservation.id, { status: "released", detail: { reason: "before_dispatch_failed" } });
      } catch { /* Keep the reservation if release could not be confirmed. */ }
      throw error;
    }
    dispatched = true;
    const result = await input.run();
    const candidateCost = input.costOf(result);
    const known = (input.costKnown?.(result) ?? true)
      && Number.isSafeInteger(candidateCost)
      && candidateCost >= 0;
    if (known) {
      const spentMicros = candidateCost;
      await settleConnectorBudget(principal, reservation.id, { status: "settled", actualCostMicros: String(spentMicros) });
      return { result, spentMicros, actualMicros: spentMicros, skippedSettle: false };
    }
    await settleConnectorBudget(principal, reservation.id, { status: "uncertain" });
    return { result, spentMicros: reservedMicros, actualMicros: null, skippedSettle: false };
  } catch (error) {
    if (dispatched) {
      try {
        await settleConnectorBudget(principal, reservation.id, { status: "uncertain" });
      } catch { /* The reservation remains committed if uncertainty cannot be recorded. */ }
    }
    throw error;
  }
}

export async function collectKeywordMetrics(db: CollectionDb, input: CollectionInput): Promise<CollectionOutput> {
  if (input.bundle && input.siteId !== input.bundle.siteId) throw new ConnectorError("Bundle site does not match collection site", 409);
  const { result: overview, spentMicros: spent, actualMicros } = await withResearchBudget(input.projectId, {
    operation: "dataforseo:keyword_metrics",
    detail: {
      queries: input.bundle ? input.queries : input.queries.slice(0, 20),
      locale: `${input.languageCode}:${input.locationCode}`,
      attempt: input.attempt ?? null,
    },
    expectedMicros: 20_000,
    bundle: input.bundle,
    run: () =>
      executeDataForSeoKeywordOverview({
        projectId: input.projectId,
        keywords: input.queries,
        languageCode: input.languageCode,
        locationCode: input.locationCode,
      }),
    costOf: (result) => microsOf(result.costMicros),
    costKnown: (result) => result.costMicros != null,
  });
  const raw = await db.rawProviderResponse.create({
    data: {
      provider: "dataforseo",
      product: "dataforseo_labs",
      endpoint: "keyword_overview/live",
      providerTaskId: overview.providerTaskId,
      locale: `${input.languageCode}:${input.locationCode}`,
      requestedAt: new Date(),
      deliveredAt: new Date(),
      costMicros: actualMicros === null ? null : BigInt(actualMicros),
      status: "succeeded",
      payload: overview.result as never,
    },
    select: { id: true },
  });

  const evidence: CollectedEvidence[] = [];
  for (const metric of overview.result) {
    if (!metric.keyword) continue;
    const metrics: Record<string, { value: number | null; unit: string; source: "provider" }> = {};
    if (typeof metric.volume === "number") metrics["provider:volume"] = { value: metric.volume, unit: "searches/month", source: "provider" };
    if (typeof metric.difficulty === "number") metrics["provider:difficulty"] = { value: metric.difficulty, unit: "score", source: "provider" };
    if (typeof metric.cpc === "number") metrics["provider:cpc"] = { value: metric.cpc, unit: "currency", source: "provider" };
    if (typeof metric.competition === "number") metrics["provider:competition"] = { value: metric.competition, unit: "score", source: "provider" };
    if (Object.keys(metrics).length === 0) continue;
    const stored = await storeEvidenceRecord(db, {
      projectId: input.projectId,
      siteId: input.siteId,
      kind: "keyword_metrics",
      observedAt: new Date(),
      producer: "dataforseo",
      rawResponseId: raw.id,
      // Locale is part of the measurement's identity: the same phrase has a
      // different volume in another market, so a cached result is only reusable
      // for the scope it was bought in.
      dimensions: { query: metric.keyword, locale: `${input.languageCode}:${input.locationCode}`, product: "keyword_overview" },
      metrics,
    });
    evidence.push({
      id: stored.id,
      kind: "keyword_metrics",
      observedAt: new Date(),
      dimensions: { query: metric.keyword, locale: `${input.languageCode}:${input.locationCode}`, product: "keyword_overview" },
      metrics,
    });
  }
  return { evidence, spentMicros: spent };
}

/**
 * Discovery: ask the provider which keywords exist around a seed, when Search
 * Console has nothing to expand from.
 *
 * A site with two measured queries has no query universe, so buying volume for
 * those two answers nothing. This reads the market's own vocabulary around the
 * business's services and places, and stores it as ordinary keyword evidence -
 * the topic map already treats a provider-only keyword as real demand with zero
 * first-party impressions.
 */
export async function collectKeywordDiscovery(
  db: CollectionDb,
  input: CollectionInput
): Promise<CollectionOutput> {
  if (input.bundle && input.siteId !== input.bundle.siteId) throw new ConnectorError("Bundle site does not match collection site", 409);
  const evidence: CollectedEvidence[] = [];
  let spent = 0;
  const locale = `${input.languageCode}:${input.locationCode}`;
  const sources = [
    {
      product: "keyword_related" as const,
      endpoint: "related_keywords/live",
      run: (seed: string) =>
        executeDataForSeoRelatedKeywords({
          projectId: input.projectId,
          seed,
          languageCode: input.languageCode,
          locationCode: input.locationCode,
        }),
    },
    {
      product: "keyword_suggestions" as const,
      endpoint: "keyword_suggestions/live",
      run: (seed: string) =>
        executeDataForSeoKeywordSuggestions({
          projectId: input.projectId,
          keyword: seed,
          languageCode: input.languageCode,
          locationCode: input.locationCode,
          limit: 20,
        }),
    },
  ];

  for (const seed of input.queries) {
    for (const source of sources) {
      if (input.discoveryProduct && input.discoveryProduct !== source.product) continue;
      const { result, spentMicros, actualMicros } = await withResearchBudget(input.projectId, {
        operation: `dataforseo:${source.product}`,
        detail: { ...(input.bundle ? { queries: input.queries } : {}), seed, locale, attempt: input.attempt ?? null },
        expectedMicros: 12_000,
        bundle: input.bundle,
        run: () => source.run(seed),
        costOf: (value) => microsOf(value.costMicros),
        costKnown: (value) => value.costMicros != null,
      });
      spent += spentMicros;
      const raw = await db.rawProviderResponse.create({
        data: {
          provider: "dataforseo",
          product: "dataforseo_labs",
          endpoint: source.endpoint,
          providerTaskId: result.providerTaskId,
          locale,
          requestedAt: new Date(),
          deliveredAt: new Date(),
          costMicros: actualMicros === null ? null : BigInt(actualMicros),
          status: "succeeded",
          payload: result.result as never,
        },
        select: { id: true },
      });
      for (const metric of result.result) {
        if (!metric.keyword) continue;
        const metrics: Record<string, { value: number | null; unit: string; source: "provider" }> = {};
        if (typeof metric.volume === "number") metrics["provider:volume"] = { value: metric.volume, unit: "searches/month", source: "provider" };
        if (typeof metric.difficulty === "number") metrics["provider:difficulty"] = { value: metric.difficulty, unit: "score", source: "provider" };
        if (typeof metric.cpc === "number") metrics["provider:cpc"] = { value: metric.cpc, unit: "currency", source: "provider" };
        if (typeof metric.competition === "number") metrics["provider:competition"] = { value: metric.competition, unit: "score", source: "provider" };
        if (Object.keys(metrics).length === 0) continue;
        const dimensions = { query: metric.keyword, seed, locale, product: source.product };
        const stored = await storeEvidenceRecord(db, {
          projectId: input.projectId,
          siteId: input.siteId,
          kind: "keyword_metrics",
          observedAt: new Date(),
          producer: "dataforseo",
          rawResponseId: raw.id,
          dimensions,
          metrics,
        });
        evidence.push({ id: stored.id, kind: "keyword_metrics", observedAt: new Date(), dimensions, metrics });
      }
    }
  }
  return { evidence, spentMicros: spent };
}

export async function collectSerpSnapshots(db: CollectionDb, input: CollectionInput): Promise<CollectionOutput> {
  if (input.bundle && input.siteId !== input.bundle.siteId) throw new ConnectorError("Bundle site does not match collection site", 409);
  const evidence: CollectedEvidence[] = [];
  let spent = 0;
  const domain = (input.domain ?? "").replace(/^www\./, "");

  for (const query of input.queries) {
    const { result: serp, spentMicros: callSpent, actualMicros } = await withResearchBudget(input.projectId, {
      operation: "dataforseo:serp_snapshot",
      detail: {
        ...(input.bundle ? { queries: input.queries } : {}),
        query,
        locale: `${input.languageCode}:${input.locationCode}`,
        device: input.device ?? "desktop",
        attempt: input.attempt ?? null,
      },
      expectedMicros: 5_000,
      bundle: input.bundle,
      run: () =>
        executeDataForSeoOrganicSerp({
          projectId: input.projectId,
          keyword: query,
          languageCode: input.languageCode,
          locationCode: input.locationCode,
          device: input.device,
        }),
      costOf: (result) => microsOf(result.costMicros),
      costKnown: (result) => result.costMicros != null,
    });
    spent += callSpent;
    const raw = await db.rawProviderResponse.create({
      data: {
        provider: "dataforseo",
        product: "serp",
        endpoint: "google/organic/live/advanced",
        providerTaskId: serp.providerTaskId,
        locale: `${input.languageCode}:${input.locationCode}`,
        requestedAt: new Date(),
        deliveredAt: new Date(),
        costMicros: actualMicros === null ? null : BigInt(actualMicros),
        status: "succeeded",
        payload: serp.result as never,
      },
      select: { id: true },
    });
    // Resolve first: on live output every organic `url` is an opaque
    // `google.com/goto` wrapper, so a filter alone would discard the whole SERP.
    // The resolver recovers the real host from the item's breadcrumb; the URL is
    // kept only when the provider did not truncate it.
    const ranked = (serp.result.organic ?? [])
      .map((item) => ({ item, resolved: resolveRankedResult(item) }))
      .filter((entry): entry is { item: typeof entry.item; resolved: ResolvedResult } => entry.resolved != null)
      .map(({ item, resolved }) => ({ ...item, resolvedUrl: resolved.url, resolvedDomain: resolved.domain }));
    // CMP-003: the competitor extraction lives in one place, shared with the
    // backfill over SERPs that were paid for before these rows existed.
    const extraction = extractSerpCompetitors({ organic: serp.result.organic, domain });
    const ourPosition = extraction.ourPosition;
    // An empty (or all-wrapper) result set is not evidence that competitors cover
    // the query. It is evidence of nothing, which is what an absent dimension
    // says. A board must never read that as a gap.
    const observed = extraction.observed;
    const covered = observed && extraction.competitors.length > 0;

    const metrics: Record<string, { value: number; unit: string; source: "provider" }> = {
      "provider:organicResults": { value: ranked.length, unit: "count", source: "provider" },
    };
    if (ourPosition > 0) metrics["provider:position"] = { value: ourPosition, unit: "rank", source: "provider" };
    // Ordered domains, so a competitor leaderboard reads this snapshot instead of
    // buying a second SERP for the same query.
    const topDomains = ranked.map((item) => item.resolvedDomain).filter((value, index, all) => all.indexOf(value) === index);
    const firstUrl = ranked.find((item) => item.resolvedUrl != null)?.resolvedUrl ?? null;
    const dimensions: EvidenceDimensions = {
      query,
      device: input.device ?? "desktop",
      // Locale is part of the observation's identity: a SERP is bought for one
      // market, and a later bundle may only reuse it for the same market.
      locale: `${input.languageCode}:${input.locationCode}`,
      topUrl: firstUrl,
      topDomains,
    };
    if (observed) dimensions.competitorCovered = covered ? "true" : "false";
    const stored = await storeEvidenceRecord(db, {
      projectId: input.projectId,
      siteId: input.siteId,
      kind: "serp_snapshot",
      observedAt: new Date(),
      producer: "dataforseo",
      rawResponseId: raw.id,
      dimensions,
      metrics,
    });
    evidence.push({ id: stored.id, kind: "serp_snapshot", observedAt: new Date(), dimensions, metrics });

    // CMP-003: the same snapshot already says who ranks where, so the competitor
    // rows are written from this response rather than bought with a second call.
    // Only domains above us are stored: for a query we lead, nobody is above us.
    const competitorRows = extraction.competitors;

    for (const competitor of competitorRows) {
      // The cluster is a stored membership fact the caller resolved, not something
      // to infer here: a query with no accepted membership stays unclustered.
      const competitorDimensions: EvidenceDimensions = {
        query,
        domain: competitor.domain,
        url: competitor.url,
        rankAbsolute: competitor.position,
        device: input.device ?? "desktop",
        locale: `${input.languageCode}:${input.locationCode}`,
        // The moment of the sample is part of the observation's identity: two
        // monthly samples are two measurements, not one re-stated.
        observedAt: new Date().toISOString().slice(0, 10),
      };
      const clusterSlug = input.clusterByQuery?.get(query);
      if (clusterSlug) competitorDimensions.cluster = clusterSlug;
      await storeEvidenceRecord(db, {
        projectId: input.projectId,
        siteId: input.siteId,
        kind: "competitor_rank",
        observedAt: new Date(),
        producer: "dataforseo",
        rawResponseId: raw.id,
        dimensions: competitorDimensions,
        metrics: { "provider:position": { value: competitor.position, unit: "rank", source: "provider" } },
      });
    }
  }
  return { evidence, spentMicros: spent };
}

export async function collectBacklinkProfile(
  db: CollectionDb,
  input: { projectId: string; siteId: string | null; domain: string }
): Promise<CollectionOutput> {
  const { result: backlinks, spentMicros: spent } = await withResearchBudget(input.projectId, {
    operation: "dataforseo:backlink_profile",
    detail: { domain: input.domain.replace(/^www\./, "") },
    expectedMicros: 40_000,
    run: () =>
      performDataForSeoOperation(input.projectId, {
        kind: "BACKLINKS_OVERVIEW",
        domain: input.domain.replace(/^www\./, ""),
      }),
    costOf: (result) => microsOf(result.costMicros),
  });
  const raw = await db.rawProviderResponse.create({
    data: {
      provider: "dataforseo",
      product: "backlinks",
      endpoint: "summary/live",
      providerTaskId: backlinks.providerTaskId,
      locale: null,
      requestedAt: new Date(),
      deliveredAt: new Date(),
      costMicros: BigInt(spent),
      status: "succeeded",
      payload: backlinks.result as never,
    },
    select: { id: true },
  });
  const value = backlinks.result as Record<string, unknown>;
  const metrics: Record<string, { value: number; unit: string; source: "provider" }> = {};
  for (const [key, unit] of [["totalBacklinks", "count"], ["referringDomains", "count"], ["referringIps", "count"], ["dofollow", "count"], ["nofollow", "count"]] as const) {
    if (typeof value[key] === "number") metrics[`provider:${key}`] = { value: value[key] as number, unit, source: "provider" };
  }
  if (Object.keys(metrics).length === 0) return { evidence: [], spentMicros: spent };
  const dimensions = { scope: "own_domain", domain: input.domain.replace(/^www\./, "") };
  const stored = await storeEvidenceRecord(db, {
    projectId: input.projectId,
    siteId: input.siteId,
    kind: "backlink_profile",
    observedAt: new Date(),
    producer: "dataforseo",
    rawResponseId: raw.id,
    dimensions,
    metrics,
  });
  return { evidence: [{ id: stored.id, kind: "backlink_profile", observedAt: new Date(), dimensions, metrics }], spentMicros: spent };
}

/**
 * CMP-007: the domains linking to a target, for the link-target gap.
 *
 * **Why one row per domain set, not one row per linking domain.** A referring set
 * is a single observation of one target at one moment: 200 domains arrived from one
 * paid call, with one receipt and one cost. Storing 200 `competitor_rank`-shaped
 * rows would multiply the provenance chain with no reader that wants it — the gap
 * is computed over the whole set. So the set is stored as `backlink_profile` with
 * `scope: "competitor_referring_domains"`, the domain list in `dimensions.domains`
 * and the count in `provider:referringDomains`. Every element still points at the
 * same raw response, so the same domain cannot appear without a receipt.
 *
 * The provider's own per-domain facts travel in `dimensions.domains` as compact
 * `domain:rank` pairs only when the caller needs them; the gap computation reads
 * `provider:referringDomains` for the count and the domain list for the set.
 */
export async function collectReferringDomains(
  db: CollectionDb,
  input: {
    projectId: string;
    siteId: string | null;
    domain: string;
    /** How many domains to ask for; declared so the cost is knowable. */
    limit?: number;
    /** Which competitor this set belongs to, when it is one. */
    competitor?: string | null;
    cluster?: string | null;
  }
): Promise<CollectionOutput> {
  const target = input.domain.replace(/^www\./, "");
  const limit = Math.max(1, Math.min(input.limit ?? REFERRING_DOMAINS_LIMIT, 1000));
  const { result, spentMicros: spent } = await withResearchBudget(input.projectId, {
    operation: "dataforseo:referring_domains",
    detail: { target, limit, competitor: input.competitor ?? null },
    // Measured 2026-11-24: this call is quoted above the backlinks summary, so the
    // reservation must not understate it or the bundle passes its own check and
    // then overspends.
    expectedMicros: 40_000,
    run: () =>
      performDataForSeoOperation(input.projectId, {
        kind: "REFERRING_DOMAINS",
        domain: target,
        limit,
      }),
    costOf: (value) => microsOf(value.costMicros),
  });

  // `performDataForSeoOperation` returns the whole operation; the normalised
  // referring set is `result.result`. Storing the envelope instead was a real bug in
  // the first version of this collector: four paid calls landed with a payload whose
  // `domains` sat one level too deep, and the gap read zero for a site that has 63
  // referring domains.
  const referringSet = result.result as { target?: string; domains?: unknown };
  const domains = Array.isArray(referringSet.domains)
    ? referringSet.domains.filter(
        (row): row is { domain: string; rank: number | null; backlinks: number | null; targetUrl: string | null; linkType: string | null } =>
          row != null && typeof row === "object" && typeof (row as { domain?: unknown }).domain === "string"
      )
    : [];
  const raw = await db.rawProviderResponse.create({
    data: {
      provider: "dataforseo",
      product: "backlinks",
      endpoint: "referring_domains/live",
      providerTaskId: result.providerTaskId,
      locale: null,
      requestedAt: new Date(),
      deliveredAt: new Date(),
      costMicros: BigInt(spent),
      status: "succeeded",
      payload: referringSet as never,
    },
    select: { id: true },
  });

  // A call that returned nothing is still a measurement: "this target had no
  // referring domains in the window" is different from "we did not look". The row
  // is written with a zero count rather than skipped, so a competitor whose set is
  // genuinely empty is not confused with one that was never measured.
  const domainList = domains.map((row) => row.domain).filter((value): value is string => Boolean(value));
  const dimensions: EvidenceDimensions = {
    scope: input.competitor ? "competitor_referring_domains" : "own_referring_domains",
    domain: target,
    domains: domainList,
    // The provider's per-domain rank, so an outreach list can show authority
    // without a second call. Kept as parallel arrays so the dimensions stay
    // JSON scalars, per the evidence contract.
    domainRanks: domains.map((row) => (typeof row.rank === "number" ? row.rank : 0)),
  };
  if (input.competitor) dimensions.competitor = input.competitor;
  if (input.cluster) dimensions.cluster = input.cluster;

  const stored = await storeEvidenceRecord(db, {
    projectId: input.projectId,
    siteId: input.siteId,
    kind: "backlink_profile",
    observedAt: new Date(),
    producer: "dataforseo",
    rawResponseId: raw.id,
    dimensions,
    metrics: {
      "provider:referringDomains": { value: domainList.length, unit: "count", source: "provider" },
    },
  });

  return {
    evidence: [
      {
        id: stored.id,
        kind: "backlink_profile",
        observedAt: new Date(),
        dimensions,
        metrics: { "provider:referringDomains": { value: domainList.length, unit: "count", source: "provider" } },
      },
    ],
    spentMicros: spent,
  };
}

/**
 * AI visibility for a set of questions. `web_search` is on: without it the model
 * cannot cite anyone, so the answer would measure nothing.
 */
export async function collectAiVisibility(
  db: CollectionDb,
  input: { projectId: string; siteId: string | null; queries: string[]; languageCode: string; locationCode: number; domain: string }
): Promise<CollectionOutput> {
  const credential = await db.providerCredential.findFirstOrThrow({
    where: { provider: "dataforseo", status: "ACTIVE" },
    select: { encryptedLogin: true, encryptedPassword: true },
  });
  const auth =
    "Basic " +
    Buffer.from(`${decryptCredential(credential.encryptedLogin)}:${decryptCredential(credential.encryptedPassword)}`).toString("base64");
  const host = input.domain.replace(/^www\./, "").toLowerCase();

  const calls: Array<{ question: string; answer: string; citations: string[]; model: string | null; costUsd: number; taskId: string; payload: unknown }> = [];
  for (const question of input.queries) {
    const { result: call } = await withResearchBudget(input.projectId, {
      operation: "dataforseo:ai_visibility",
      detail: { question, locale: `${input.languageCode}:${input.locationCode}` },
      expectedMicros: 40_000,
      run: () => askChatGpt(auth, question),
      costOf: (result) => Math.round((result?.costUsd ?? 0) * 1_000_000),
    });
    if (!call) continue;
    calls.push(call);
  }
  if (calls.length === 0) return { evidence: [], spentMicros: 0 };
  const spent = Math.round(calls.reduce((sum, call) => sum + call.costUsd, 0) * 1_000_000);

  const askedAt = new Date();
  const observations: AiVisibilityObservation[] = calls.map((call) => {
    const ours = call.citations.filter((url) => url.toLowerCase().includes(host)).length;
    const competitors = call.citations.filter((url) => !url.toLowerCase().includes(host)).length;
    return {
      question: call.question,
      surface: "chatgpt_search",
      model: call.model,
      locale: `${input.languageCode}:${input.locationCode}`,
      askedAt,
      samples: 1,
      citationsOfUs: ours > 0 ? 1 : 0,
      citationsOfCompetitor: competitors > 0 ? 1 : 0,
      denominator: call.citations.length,
      dataset: call.taskId,
      answered: call.answer.length > 0,
      rawExportReference: `dataforseo:${call.taskId}`,
    };
  });
  await ingestAiVisibility(db as never, observations, {
    projectId: input.projectId,
    siteId: input.siteId,
    requestedAt: askedAt,
    costMicros: BigInt(spent),
    providerTaskId: calls[0]?.taskId ?? "ai-visibility",
    payload: calls.map((call) => call.payload),
  });

  const stored = await db.evidenceRecord.findMany({
    where: { projectId: input.projectId, kind: "ai_visibility_observation", observedAt: { gte: askedAt } },
    select: { id: true, kind: true, observedAt: true, dimensions: true, metrics: true },
  });
  return { evidence: stored as CollectedEvidence[], spentMicros: spent };
}

type AiCall = { question: string; answer: string; citations: string[]; model: string | null; costUsd: number; taskId: string; payload: unknown };

/** One ChatGPT answer with web search; the only shape that can cite sources. */
async function askChatGpt(auth: string, question: string): Promise<AiCall | null> {
  const res = await fetch("https://api.dataforseo.com/v3/ai_optimization/chat_gpt/llm_responses/live", {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify([{ // The question carries its own language; the instruction stays neutral so it
      // does not force a French answer on a non-French site.
      user_prompt: `${question}\n\nCite your sources.`, model_name: "gpt-4o-mini", max_output_tokens: 400, web_search: true }]),
  });
  const json = (await res.json()) as {
    status_code?: number;
    tasks?: Array<{ id?: string; status_code?: number; cost?: number; result?: Array<Record<string, unknown>> }>;
  };
  const task = json.tasks?.[0];
  const result = task?.result?.[0];
  if (json.status_code !== 20000 || task?.status_code !== 20000 || !result) return null;
  const items = (result.items ?? []) as Array<{ sections?: Array<{ type?: string; text?: string }> }>;
  const answer = items
    .flatMap((item) => item.sections ?? [])
    .filter((section) => section.type === "text" && typeof section.text === "string")
    .map((section) => section.text as string)
    .join("\n")
    .trim();
  const citations = ((result.search_results ?? []) as Array<{ url?: string }>)
    .map((row) => row.url)
    .filter((url): url is string => Boolean(url));
  return {
    question,
    answer,
    citations,
    model: typeof result.model_name === "string" ? result.model_name : null,
    costUsd: Number(task.cost ?? 0),
    taskId: task.id ?? "",
    payload: result,
  };
}

/**
 * Derive a keyword Labs actually knows from a phrase it does not.
 *
 * A gap finding names a phrase like "retapisser un siège soi-même"; Labs has no
 * volume for it, so the how-leg join collected nothing. This asks related_keywords
 * for what people do search around the phrase and keeps the candidate that stays
 * closest to it.
 *
 * "Closest" is measured, not listed. The previous rule counted tokens, and a
 * hyphenated compound counted as two: "abat-jour" looked like a phrase and beat
 * "abat-jour sur mesure" on volume, so a chair-upholstery pain point was filed
 * under a 49,500/month lighting head term. Words are now counted the way people
 * count them, and a candidate that reduces a phrase to one word is a head term,
 * not a derivation.
 */
export type DerivedKeywordSpecificity = "exact" | "narrowed" | "expanded";

export type DerivedKeywordChoice = {
  keyword: string;
  volume: number;
  /** Seed words the candidate kept. */
  retained: number;
  /** Seed words the candidate dropped — the qualifiers it lost. */
  dropped: number;
  specificity: DerivedKeywordSpecificity;
};

/**
 * Words as a reader counts them: whitespace-separated, a hyphen kept inside its
 * word, so "abat-jour" is one word and not two.
 */
export function keywordUnits(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
    .filter((word) => word.length > 0);
}

/**
 * Tokens for comparison: a hyphen or an apostrophe separates, so "abat jour" and
 * "abat-jour" are the same phrase written two ways. Short words are dropped
 * because "de", "un" and "la" carry no subject.
 */
export function keywordTokens(value: string): string[] {
  return keywordUnits(value)
    .flatMap((word) => word.split(/[^a-z0-9]+/))
    .filter((token) => token.length >= 3);
}

export function pickDerivedKeyword(
  seed: string,
  candidates: Array<{ keyword: string; volume: number | null }>
): DerivedKeywordChoice | null {
  const seedTokens = new Set(keywordTokens(seed));
  const seedUnits = keywordUnits(seed).length;
  const seedIsPhrase = seedUnits >= 2;
  const scored = candidates
    .filter((candidate) => typeof candidate.volume === "number" && (candidate.volume ?? 0) >= 10 && candidate.keyword.trim().length > 0)
    .map((candidate) => {
      const tokens = new Set(keywordTokens(candidate.keyword));
      const units = keywordUnits(candidate.keyword).length;
      const retained = [...tokens].filter((token) => seedTokens.has(token)).length;
      const dropped = [...seedTokens].filter((token) => !tokens.has(token)).length;
      const specificity: DerivedKeywordSpecificity =
        dropped === 0 && tokens.size === seedTokens.size ? "exact" : dropped === 0 ? "expanded" : "narrowed";
      return {
        keyword: candidate.keyword.trim(),
        volume: candidate.volume as number,
        retained,
        dropped,
        specificity,
        units,
      };
    })
    // Two guards, both about not filing an opportunity under a different query:
    // a one-word answer to a multi-word phrase is the head term we backed off to,
    // and a candidate that keeps less than half the phrase's subject is no longer
    // that phrase. Returning nothing is honest; the join leaves the leg unjoined.
    .filter((candidate) => (seedIsPhrase
      ? candidate.units >= 2
        && candidate.retained >= 1
        && candidate.retained / Math.max(1, candidate.retained + candidate.dropped) >= 0.5
      : true))
    // Fewest qualifiers lost first, then demand. Volume does not rank on its own —
    // it is the signal that rewards being broad, which is what we are avoiding —
    // but among candidates that keep the phrase it is the right tiebreak. Ranking
    // by "says the most" instead produced junk long-tails: a nine-word brand page
    // title outranked the phrase people search.
    .sort((a, b) => a.dropped - b.dropped || b.volume - a.volume);
  const best = scored[0];
  if (!best) return null;
  return {
    keyword: best.keyword,
    volume: best.volume,
    retained: best.retained,
    dropped: best.dropped,
    specificity: best.specificity,
  };
}

/** Phrases to try, longest first: the phrase, its unaccented form, its head terms. */
export function derivationSeeds(seed: string): string[] {
  const clean = seed.trim().replace(/\s+/g, " ");
  const unaccented = clean.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const tokens = unaccented.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 4);
  const head = tokens.slice(0, 2).join(" ");
  const first = tokens[0] ?? "";
  return [...new Set([clean, unaccented, head, first])].filter((value) => value.length >= 3);
}

export async function collectDerivedKeywordMetrics(
  db: CollectionDb,
  input: { projectId: string; siteId: string | null; seed: string; languageCode: string; locationCode: number }
): Promise<CollectionOutput> {
  // Labs has no data for many long phrases ("tapisserie de siège" returns nothing,
  // "tapisserie siege" returns 50/month). Back off from the phrase to its head
  // terms until a suggestion set comes back.
  let related: Awaited<ReturnType<typeof executeDataForSeoKeywordSuggestions>> | null = null;
  let spentMicros = 0;
  let chosen: ReturnType<typeof pickDerivedKeyword> = null;
  for (const candidateSeed of derivationSeeds(input.seed)) {
    let call;
    try {
      call = await withResearchBudget(input.projectId, {
      operation: "dataforseo:keyword_suggestions",
      detail: { seed: candidateSeed, locale: `${input.languageCode}:${input.locationCode}` },
      expectedMicros: 20_000,
      run: () =>
        executeDataForSeoKeywordSuggestions({
          projectId: input.projectId,
          keyword: candidateSeed,
          languageCode: input.languageCode,
          locationCode: input.locationCode,
        }),
        costOf: (result) => result.costMicros ?? 0,
      });
    } catch (error) {
      // A budget refusal is not "no data": surface it instead of pretending the
      // phrase had no suggestions.
      if (error instanceof ConnectorError) throw error;
      continue;
    }
    spentMicros += call.spentMicros;
    if (call.result.result.length === 0) continue;
    related = call.result;
    chosen = pickDerivedKeyword(input.seed, call.result.result);
    if (chosen) break;
  }
  if (!related || !chosen) return { evidence: [], spentMicros };

  const raw = await db.rawProviderResponse.create({
    data: {
      provider: "dataforseo",
      product: "dataforseo_labs",
      endpoint: "keyword_suggestions/live",
      providerTaskId: related.providerTaskId,
      locale: `${input.languageCode}:${input.locationCode}`,
      requestedAt: new Date(),
      deliveredAt: new Date(),
      costMicros: BigInt(spentMicros),
      status: "succeeded",
      payload: { seed: input.seed, chosen, candidates: related.result } as never,
    },
    select: { id: true },
  });

  const match = related.result.find((row) => row.keyword.trim() === chosen!.keyword);
  const metrics: Record<string, { value: number | null; unit: string; source: "provider" }> = {
    "provider:volume": { value: chosen.volume, unit: "searches/month", source: "provider" },
  };
  if (typeof match?.difficulty === "number") metrics["provider:difficulty"] = { value: match.difficulty, unit: "score", source: "provider" };
  if (typeof match?.cpc === "number") metrics["provider:cpc"] = { value: match.cpc, unit: "currency", source: "provider" };
  if (typeof match?.competition === "number") metrics["provider:competition"] = { value: match.competition, unit: "score", source: "provider" };

  const dimensions = {
    query: chosen.keyword,
    derivedFrom: input.seed,
    sharedTokens: chosen.retained,
    specificity: chosen.specificity,
    locale: `${input.languageCode}:${input.locationCode}`,
    product: "keyword_suggestions",
  };
  const stored = await storeEvidenceRecord(db, {
    projectId: input.projectId,
    siteId: input.siteId,
    kind: "keyword_metrics",
    observedAt: new Date(),
    producer: "dataforseo",
    rawResponseId: raw.id,
    dimensions,
    metrics,
  });
  return {
    evidence: [{ id: stored.id, kind: "keyword_metrics", observedAt: new Date(), dimensions, metrics }],
    spentMicros,
  };
}
