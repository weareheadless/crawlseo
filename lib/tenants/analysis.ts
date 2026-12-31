import { Prisma, type PrismaClient } from "@prisma/client";

import { buildJoinCollectors } from "@/lib/dataforseo/join-collectors";
import { refreshFunnelForSite } from "@/lib/funnel/backfill";
import { runAcquisitionPlan, type HypothesisCandidate } from "@/lib/funnel/acquisition";
import { activeSiteEvidence } from "@/lib/funnel/evidence";
import { currentPerformanceWindow } from "@/lib/funnel/gsc-performance";
import { readQueryPagePerformance } from "@/lib/funnel/gsc-performance";
import { runJoinFollowUps } from "@/lib/funnel/join-runner";
import { lockKnowledgeSource } from "@/lib/projects/business-knowledge";
import { extractBusinessKnowledgeFromSite } from "@/lib/projects/business-knowledge-extract";
import { hasUsableKnowledgeFields } from "@/lib/projects/business-knowledge-facts";
import { normalizeResearchCadence } from "@/lib/research/policy";
import { researchCadenceWindow } from "@/lib/research/schedule";
import { createResearchRun } from "@/lib/research/service";
import { MissingSiteContextError, readBusinessKnowledgeSplit, resolveSiteContext } from "@/lib/site/context";

/**
 * What "a tenant has been analysed" means, defined once.
 *
 * Every step below used to be something an operator did by hand, per tenant, in a
 * script: extract business knowledge, create a research run, run the joins,
 * refresh the funnel. So a tenant was analysed only if someone remembered, and the
 * difference between a tenant that looked complete and one that looked thin was
 * mostly which scripts had been run for it.
 *
 * This module is the definition. The worker, the CLI and the API all call it, so a
 * new tenant is analysed by the same steps as the first one, and a gap is reported
 * rather than discovered months later.
 */

export type TenantStepStatus = "ok" | "missing" | "blocked" | "fixed" | "pending" | "failed";

export type TenantStep = {
  step: "site-records" | "site-context" | "topics" | "business-knowledge" | "crawl" | "research" | "acquisition" | "joins" | "funnel";
  status: TenantStepStatus;
  detail: string;
};

export type TenantAnalysis = {
  siteId: string;
  domain: string;
  projectId: string | null;
  /** True when nothing is missing or blocked: the tenant has a complete analysis. */
  ready: boolean;
  retired?: boolean;
  steps: TenantStep[];
  /** Present when a bootstrap pass extracted the site's own facts. */
  extraction?: Awaited<ReturnType<typeof extractBusinessKnowledgeFromSite>> | null;
};

// These are the limits of the research brief. Keep phrases intact; the analyst
// decides what they mean, including which markets and search forms apply.
const MAX_SEEDS = 12;
const MAX_SEED_LENGTH = 120;
export function researchSeeds(phrases: string[]) {
  const distinct = new Map<string, string>();
  for (const phrase of phrases) {
    const value = phrase.trim().replace(/\s+/g, " ");
    if (value && !distinct.has(value.toLowerCase())) distinct.set(value.toLowerCase(), value);
  }
  const topics = [...distinct.values()].filter((value) => value.length <= MAX_SEED_LENGTH).slice(0, MAX_SEEDS);
  return { topics, omitted: distinct.size - topics.length };
}

async function deriveTopics(db: PrismaClient, projectId: string, siteId: string) {
  const knowledge = await readBusinessKnowledgeSplit(db, projectId);
  const fields = (knowledge?.trustedFields ?? {}) as Record<string, { value?: unknown }>;
  const list = (key: string): string[] => {
    const value = fields[key]?.value;
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : [];
  };
  const services = list("services");
  if (services.length) return { ...researchSeeds(services), source: "declared services" };
  // Rank observed queries by total impressions across the site's stored rows.
  const observed = await db.keyword.groupBy({
    by: ["query"],
    where: { siteId, site: { projectId, retiredAt: null, project: { retiredAt: null } }, query: { not: "" } },
    _sum: { impressions: true },
    orderBy: [{ _sum: { impressions: "desc" } }, { query: "asc" }],
  });
  if (observed.length) return { ...researchSeeds(observed.map(({ query }) => query)), source: "observed queries" };
  return { ...researchSeeds(list("differentiators")), source: "declared differentiators" };
}

type ProfileSnapshot = { id: string; updatedAt: Date; projectId: string | null; language: string; topics: Prisma.JsonValue };

// An owner may have created, edited or removed the profile while pages were
// being read. Fill only the gaps seen at the start of this bootstrap.
async function fillProfile(
  db: PrismaClient,
  site: { id: string; domain: string; projectId: string | null; siteProfile: ProfileSnapshot | null },
  language: string,
  topics: string[],
) {
  const { id: siteId, domain, projectId, siteProfile: snapshot } = site;
  if (!projectId) return false;
  return db.$transaction(async (tx) => {
    await lockKnowledgeSource(tx, projectId, siteId, domain);
    if (!snapshot) {
      const created = await tx.siteProfile.createMany({
        data: [{ siteId, projectId, language, topics }],
        skipDuplicates: true,
      });
      return created.count === 1;
    }
    if (snapshot.projectId !== null && snapshot.projectId !== projectId) return false;
    const updated = await tx.siteProfile.updateMany({
      where: {
        id: snapshot.id, siteId, projectId: snapshot.projectId, updatedAt: snapshot.updatedAt, language: snapshot.language,
        topics: { equals: snapshot.topics ?? Prisma.AnyNull },
      },
      data: { ...(!snapshot.language.trim() ? { language } : {}), ...(topics.length ? { topics } : {}) },
    });
    return updated.count === 1;
  });
}

export type TenantAnalysisOptions = {
  /** Perform the fixes that can be performed now. Without it, this is a read. */
  apply?: boolean;
  /** Read-only bootstrap for evaluation: extract and report, never write. */
  dryRun?: boolean;
  /** Bootstrap knowledge/context/topics but leave research queueing to the caller. */
  skipResearch?: boolean;
  /** Skip paid acquisition and joins during a bootstrap-only pass. */
  bootstrapOnly?: boolean;
  /** Ceiling for the join's paid collectors. */
  maxJoinSpendMicros?: number;
  /** Ceiling for the observed-performance acquisition pass. */
  maxAcquisitionSpendMicros?: number;
  /** Who triggered the work, recorded on created runs. */
  requestedBy?: string | null;
  now?: Date;
};

function step(entry: TenantStep): TenantStep {
  return entry;
}

function analysisReady(steps: TenantStep[]) {
  return steps.every(({ status }) => status === "ok" || status === "fixed");
}

function matchesSite(site: { id: string; projectId: string | null; domain: string }, context: {
  siteId: string; projectId: string | null; domain: string;
}) {
  return context.siteId === site.id && context.projectId === site.projectId && context.domain === site.domain;
}

function researchStep(run: {
  id: string; status: string; sourceCount: number; findingCount: number; errorCode: string | null;
} | null, afterQueue = false): TenantStep {
  if (!run) return { step: "research", status: "missing", detail: "no matching market research run in this window" };
  const detail = `run ${run.id}: ${run.status}, ${run.sourceCount} source(s), ${run.findingCount} finding(s)`;
  if (run.status === "QUEUED" || run.status === "RUNNING") return { step: "research", status: "pending", detail };
  if (run.status === "COMPLETED" && (run.sourceCount > 0 || run.findingCount > 0)) {
    return { step: "research", status: "ok", detail };
  }
  return {
    step: "research", status: afterQueue && run.status === "FAILED" ? "failed" : "missing",
    detail: `${detail}; ${run.errorCode ?? "incomplete research"}`,
  };
}

export async function inspectTenant(db: PrismaClient, siteId: string, now = new Date()): Promise<TenantAnalysis> {
  const site = await db.site.findUnique({
    where: { id: siteId },
    select: {
      id: true,
      domain: true,
      projectId: true,
      userId: true,
      retiredAt: true,
      project: { select: { retiredAt: true, researchBudgetTimeZone: true } },
      siteProfile: { select: { topics: true, projectId: true } },
      researchPolicy: { select: { enabled: true, cadence: true, revision: true } },
    },
  });
  if (!site) throw new Error(`Site ${siteId} not found`);

  const steps: TenantStep[] = [];

  const retiredAt = site.retiredAt ?? site.project?.retiredAt;
  if (retiredAt) {
    return {
      siteId: site.id,
      domain: site.domain,
      projectId: site.projectId,
      ready: true,
      retired: true,
      steps: [step({
        step: "site-records",
        status: "ok",
        detail: `retired ${retiredAt.toISOString().slice(0, 10)}; kept for audit, not analysed`,
      })],
    };
  }

  if (!site.projectId || !site.project || (site.siteProfile?.projectId != null && site.siteProfile.projectId !== site.projectId)) {
    return {
      siteId: site.id, domain: site.domain, projectId: site.projectId, ready: false,
      steps: [{ step: "site-records", status: "blocked", detail: "missing active project or mismatched site profile" }],
    };
  }

  // 1. One site record per domain. Two rows split a tenant's history: the crawl
  //    lands on one, research on the other, and every report is half a tenant.
  const duplicates = await db.site.count({
    // A retired tombstone is not a competing record: it is kept for audit and
    // excluded from analysis, so it does not split this tenant's history.
    where: { domain: site.domain, id: { not: site.id }, retiredAt: null, OR: [{ projectId: null }, { project: { retiredAt: null } }] },
  });
  steps.push(duplicates > 0
    ? step({ step: "site-records", status: "blocked", detail: `${duplicates} other site record(s) share ${site.domain}; history is split` })
    : step({ step: "site-records", status: "ok", detail: "one site record" }));

  // 2. The site's own facts: language, audience market, location.
  const context = await resolveSiteContext(db, site.id).catch((error) => {
    if (error instanceof MissingSiteContextError) return null;
    throw error;
  });
  if (context && !matchesSite(site, context)) {
    steps.push(step({ step: "site-context", status: "failed", detail: "site ownership or domain changed during inspection" }));
  } else if (!context) {
    steps.push(step({ step: "site-context", status: "blocked", detail: "no language: set it on the site profile" }));
  } else if (!context.audienceCountry) {
    // A local business sells where it sits, so the business market is a defensible
    // default and is recorded as the fallback. It only blocks when neither is known.
    steps.push(context.country
      ? step({
          step: "site-context",
          status: "ok",
          detail: `${context.language}/${context.country} (audience market unset; measuring the business market)`,
        })
      : step({
          step: "site-context",
          // Not merely "missing": this is the one gap that stops the whole
          // pipeline. With no country the bundle cannot plan, so no paid evidence
          // is ever bought and the tenant gets no competitor data, no demand
          // outside Search Console and no content opportunities — which reads on
          // the board as "this site has nothing to do". Measured 2026-11-25: the
          // three tenants without a country had 0, 0 and 4 open opportunities
          // against 11-22 for the ones with one.
          status: "blocked",
          detail:
            "no country for this site, so the paid bundle cannot plan and nothing downstream is measured: " +
            "set the business market on the site profile, or re-extract business knowledge from the crawl " +
            "(the extractor now reads the about/contact pages where the country is usually stated)",
        }));
  } else {
    steps.push(step({
      step: "site-context",
      status: "ok",
      detail: `${context.language}/${context.audienceCountry} (audience), business in ${context.country ?? "unknown"}`,
    }));
  }

  // 3. Research needs topics; without them a run has nothing to ask about.
  const topics = Array.isArray(site.siteProfile?.topics)
    ? site.siteProfile.topics.filter((topic): topic is string => typeof topic === "string" && topic.trim().length > 0)
    : [];
  steps.push(topics.length > 0
    ? step({ step: "topics", status: "ok", detail: `${topics.length} configured topic(s)` })
    : step({ step: "topics", status: "blocked", detail: "no research topics: the run has nothing to ask about" }));

  // 4. Business knowledge: the why-leg's business facts.
  const knowledge = site.projectId ? await readBusinessKnowledgeSplit(db, site.projectId) : null;
  const trusted = hasUsableKnowledgeFields(knowledge?.trustedFields);
  const observed = hasUsableKnowledgeFields(knowledge?.unconfirmedFields);
  steps.push(
    knowledge && (trusted || observed)
      ? step({ step: "business-knowledge", status: "ok", detail: `revision ${knowledge.revision} (${trusted ? "trusted facts available" : "unconfirmed observations only"})` })
      : step({
          step: "business-knowledge",
          status: "missing",
          detail: knowledge
            ? "knowledge document has no usable business facts: the why-leg has nothing to cite"
            : "no knowledge document: the why-leg has no business facts",
        })
  );

  // 5. A crawl that actually covered the site. "COMPLETED" only means the job
  //    stopped; a cap or a challenge can leave most of the site unobserved.
  const crawl = await db.crawl.findFirst({
    where: { siteId: site.id, status: "COMPLETED" },
    orderBy: { finishedAt: "desc" },
    select: { id: true, finishedAt: true, pagesFound: true, maxPages: true },
  });
  if (!crawl) {
    steps.push(step({ step: "crawl", status: "missing", detail: "no completed crawl" }));
  } else {
    const capped = crawl.maxPages > 0 && crawl.pagesFound >= crawl.maxPages;
    steps.push(step({
      step: "crawl",
      status: capped ? "missing" : "ok",
      detail: capped
        ? `${crawl.pagesFound} pages reached the ${crawl.maxPages}-page cap: coverage is incomplete`
        : `${crawl.pagesFound} pages crawled ${crawl.finishedAt?.toISOString().slice(0, 10) ?? ""}`,
    }));
  }

  // 6. A research run inside the cadence window.
  const cadence = normalizeResearchCadence(site.researchPolicy?.cadence);
  const window = !site.researchPolicy || cadence === "manual" ? null : researchCadenceWindow(cadence, now, site.project.researchBudgetTimeZone ?? "UTC");
  const disabled = site.researchPolicy?.enabled === false;
  const lastRun = disabled ? null : await db.researchRun.findFirst({
    where: { projectId: site.projectId, siteId: site.id, kind: "MARKET",
      policyRevision: site.researchPolicy?.revision ?? 0,
      ...(window ? { trigger: "SCHEDULED", scheduleKey: window.key } : { trigger: { in: ["MANUAL", "API"] } }) },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true, findingCount: true, sourceCount: true, errorCode: true },
  });
  steps.push(disabled ? step({ step: "research", status: "ok", detail: "research disabled by the owner" }) : researchStep(lastRun));

  // 7. Opportunities that have a why but no how are waiting for the join.
  const unjoined = site.projectId
    ? await db.opportunity.count({
        where: { projectId: site.projectId, siteId: site.id, status: "detected", evidenceCompleteness: { in: ["why", "none"] } },
      })
    : 0;
  steps.push(unjoined === 0
    ? step({ step: "joins", status: "ok", detail: "no opportunity is waiting for a how leg" })
    : step({ step: "joins", status: "missing", detail: `${unjoined} opportunity(ies) have a why leg and no how leg` }));

  // 8. The board itself.
  const detected = site.projectId
    ? await db.opportunity.count({ where: { projectId: site.projectId, siteId: site.id, status: "detected" } })
    : 0;
  // A completed investigation can leave no open work. Coverage is checked above.
  steps.push(step({ step: "funnel", status: "ok", detail: `${detected} detected opportunity(ies)` }));

  return {
    siteId: site.id,
    domain: site.domain,
    projectId: site.projectId,
    ready: analysisReady(steps),
    steps,
  };
}

/**
 * Bring the tenant to a complete analysis, and report what could not be fixed yet.
 *
 * Idempotent: running it twice changes nothing the second time. Steps that need a
 * job (research) are queued and reported as `pending`; the caller re-runs the
 * pipeline after the job completes rather than waiting here.
 */
export async function ensureTenantAnalysis(
  db: PrismaClient,
  siteId: string,
  opts: TenantAnalysisOptions = {}
): Promise<TenantAnalysis> {
  const before = await inspectTenant(db, siteId, opts.now);
  if (before.retired || (!opts.apply && !opts.dryRun) || before.steps.some((entry) =>
    (entry.step === "site-records" && entry.status === "blocked") || entry.status === "failed")) return before;
  const persist = Boolean(opts.apply) && !opts.dryRun;

  const site = await db.site.findUniqueOrThrow({
    where: { id: siteId, domain: before.domain, projectId: before.projectId, retiredAt: null, ...(before.projectId ? { project: { retiredAt: null } } : {}) },
    select: {
      id: true, domain: true, projectId: true, userId: true,
      project: { select: { researchBudgetTimeZone: true } },
      researchPolicy: { select: { enabled: true, cadence: true } },
      siteProfile: { select: { id: true, updatedAt: true, projectId: true, topics: true, language: true } },
    },
  });
  const steps = [...before.steps];
  const replace = (entry: TenantStep) => {
    const index = steps.findIndex((existing) => existing.step === entry.step);
    // A step that only exists during an apply pass (acquisition) has no placeholder
    // in the read-only report; dropping it silently hid the work and its cost.
    if (index >= 0) steps[index] = entry;
    else steps.push(entry);
  };

  if (!site.projectId || (site.siteProfile?.projectId != null && site.siteProfile.projectId !== site.projectId)) {
    replace(step({ step: "site-context", status: "failed", detail: "site profile ownership changed during bootstrap" }));
    return { ...before, ready: false, steps };
  }
  const readContext = async () => {
    try {
      const context = await resolveSiteContext(db, site.id);
      if (!matchesSite(site, context)) {
        replace(step({ step: "site-context", status: "failed", detail: "site ownership or domain changed during bootstrap" }));
        return null;
      }
      return context;
    } catch (error) {
      if (error instanceof MissingSiteContextError) return null;
      throw error;
    }
  };
  let context = await readContext();
  if (steps.some((entry) => entry.status === "failed")) return { ...before, ready: false, steps };
  const knowledgeMissing = steps.find((entry) => entry.step === "business-knowledge")?.status === "missing";
  const languageMissing = !context;

  // Bootstrap: a site with no profile and no knowledge document is not a broken
  // tenant, it is an unconfigured one. Its own pages are the only source for its
  // language and topics, so extraction runs before anything needs them.
  let extraction: Awaited<ReturnType<typeof extractBusinessKnowledgeFromSite>> | null = null;
  if ((knowledgeMissing || languageMissing) && site.projectId) {
    try {
      extraction = await extractBusinessKnowledgeFromSite(db, {
        projectId: site.projectId,
        siteId: site.id,
        dryRun: opts.dryRun,
        languageOnly: !knowledgeMissing,
      });
      if (knowledgeMissing) {
        const count = extraction.extracted.length - extraction.preserved.length;
        const coverage = `${extraction.pagesRead} page(s) read, ${extraction.crawlPagesNotSent} crawl page(s) omitted, ${extraction.fetchCandidatesNotSent} fetches skipped, ${extraction.pagesUnreadable} unreadable, ${extraction.charactersNotSent} characters omitted`;
        replace(step({
          step: "business-knowledge",
          status: !count || extraction.state === "unchanged" ? "missing" : opts.dryRun ? "ok" : "fixed",
          detail: `${extraction.state}: ${count} new observation(s), ${extraction.preserved.length} preserved, ${extraction.unattributed.length} without a page source; ${coverage}; revision ${extraction.revision}`,
        }));
      }
    } catch (error) {
      replace(step({
        step: knowledgeMissing ? "business-knowledge" : "site-context",
        status: "failed",
        detail: `extraction failed: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
      }));
    }
  }

  const language = context?.language ?? extraction?.contentLanguage;
  if (!language) return { ...before, ready: false, steps, extraction };
  const hasTopics = Array.isArray(site.siteProfile?.topics)
    && site.siteProfile.topics.some((topic) => typeof topic === "string" && topic.trim());
  const seeds = !hasTopics && site.projectId ? await deriveTopics(db, site.projectId, site.id) : null;
  if (persist && (languageMissing || seeds?.topics.length)) {
    const filled = await fillProfile(db, site, language, seeds?.topics ?? []);
    if (!filled) {
      replace(step({ step: languageMissing ? "site-context" : "topics", status: "pending", detail: "site profile changed during bootstrap; owner edits preserved" }));
      return { ...before, ready: false, steps, extraction };
    }
    context = await readContext();
    if (languageMissing && context) {
      const market = context.audienceCountry ?? context.country;
      replace(step({
        step: "site-context",
        status: market ? "fixed" : "blocked",
        detail: `language ${context.language} detected from the site's own pages; ${market ?? "country still missing"}`,
      }));
    }
  }
  if (seeds) {
    replace(step({ step: "topics", status: !seeds.topics.length ? "blocked" : opts.dryRun ? "ok" : "fixed",
      detail: `${seeds.topics.length} topic(s) from ${seeds.source}; ${seeds.omitted} omitted by brief limits` }));
  }

  // Evaluation asks only for the same bootstrap the monthly path performs; it
  // must not queue jobs, spend money or write an analysis board.
  if (!context || opts.dryRun) return { ...before, ready: Boolean(context) && before.ready && analysisReady(steps), steps, extraction };

  // Research: queue a run when the last one is outside the cadence window.
  const cadence = normalizeResearchCadence(site.researchPolicy?.cadence);
  if (!opts.skipResearch && site.researchPolicy?.enabled && cadence !== "manual" && site.projectId
    && steps.some((entry) => entry.step === "research" && entry.status === "missing")
    && steps.every((entry) => !["topics", "business-knowledge"].includes(entry.step) || ["ok", "fixed"].includes(entry.status))) {
    // Read the profile again: the bootstrap above may have created it in this same
    // call, and the snapshot taken at the top predates the derived topics. A run
    // created from that snapshot has no topics and fails immediately.
    const freshProfile = await db.siteProfile.findUnique({
      where: {
        siteId: site.id, OR: [{ projectId: null }, { projectId: site.projectId }],
        site: { projectId: site.projectId, retiredAt: null, domain: site.domain, project: { retiredAt: null } },
      },
      select: { projectId: true, topics: true, audience: true },
    });
    const topics = Array.isArray(freshProfile?.topics)
      ? freshProfile.topics.filter((topic): topic is string => typeof topic === "string" && topic.trim().length > 0)
      : [];
    // A site can be provisioned without an owner record (the connector creates
    // some of them), and the scheduled pass already uses a system identity. Failing
    // here made a tenant's research depend on a user row that has nothing to do
    // with the analysis.
    const requestedBy = opts.requestedBy ?? site.userId ?? "tenant-pipeline";
    // One run per cadence window, keyed like the scheduler's, so repeated pipeline
    // passes cannot queue a run each time. That also makes it a scheduled run for
    // the count guard: it is bounded by construction, not by a run counter.
    const windowKey = researchCadenceWindow(cadence, opts.now ?? new Date(), site.project?.researchBudgetTimeZone ?? "UTC").key;
    try {
      if (freshProfile?.projectId != null && freshProfile.projectId !== site.projectId) throw new Error("site profile ownership changed");
      if (!topics.length) throw new Error("no current research topics");
      const run = await createResearchRun(site.id, {
        title: `${site.domain} — ${context.audienceCountry ?? context.country ?? "market"} analysis`,
        kind: "MARKET",
        trigger: "SCHEDULED",
        topics,
        audience: typeof freshProfile?.audience === "string" ? freshProfile.audience : undefined,
        market: context.market ?? undefined,
        language: context.language,
        questions: [],
        recencyDays: 180,
        providers: ["reddit", "news", "competitor"],
      }, requestedBy, windowKey, { projectId: site.projectId, domain: site.domain });
      replace(researchStep(run, true));
    } catch (error) {
      replace(step({
        step: "research",
        status: "failed",
        detail: `could not queue a run: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
      }));
    }
  }

  if (opts.bootstrapOnly) return { ...before, ready: analysisReady(steps), steps, extraction };

  // Performance first: the funnel's windowed projection has to exist before paid
  // collection can be aimed at what the site is actually observed ranking for.
  if (site.projectId) {
    await refreshFunnelForSite(db, site.id, { detectedBy: "tenant-analysis" });
  }

  // Acquisition: enrich observed queries before hypothesised ones. This is the step
  // that was missing — joins bought volume only for ideas a model had already
  // proposed, so the measured phrases and the ranking phrases never met.
  if (!opts.bootstrapOnly && site.projectId) {
    const window = await currentPerformanceWindow(db, site.id);
    if (!window) {
      replace(step({ step: "acquisition", status: "missing", detail: "no performance window: nothing observed to enrich" }));
    } else {
      const performance = await readQueryPagePerformance(db, site.id, window);
      // Search seeds come from the finding's own primary query, never from a
      // display title: a title is a label, and a sentence is not a search phrase.
      const findings = await db.evidenceRecord.findMany({
        where: { ...activeSiteEvidence(site.projectId, site.id), kind: "research_finding" },
        select: { dimensions: true },
      });
      const bySeed = new Map<string, number>();
      for (const row of findings) {
        const query = (row.dimensions as { query?: unknown } | null)?.query;
        if (typeof query !== "string") continue;
        const clean = query.trim();
        if (!clean) continue;
        bySeed.set(clean, (bySeed.get(clean) ?? 0) + 1);
      }
      const hypotheses: HypothesisCandidate[] = [...bySeed.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([query, observations]) => ({ query, observations, opportunityId: "" }));
      const setup = await buildJoinCollectors(db, {
        projectId: site.projectId,
        siteId: site.id,
        domain: site.domain,
        language: context.language,
        country: context.audienceCountry ?? context.country,
      });
      if (!setup) {
        replace(step({ step: "acquisition", status: "missing", detail: "no provider locale: paid measurement is unavailable" }));
      } else {
        try {
          const receipt = await runAcquisitionPlan(db, {
            projectId: site.projectId,
            siteId: site.id,
            window,
            performance,
            hypotheses,
            // The batch collector, not the single-seed derivation used by joins.
            collect: (request) => setup.collectors.keywordBatch!({
              ...request,
              // The site's id is the only allowed tenant boundary here; the
              // collector contract permits null for project-wide acquisition.
              siteId: site.id,
            }),
            maxSpendMicros: opts.maxAcquisitionSpendMicros ?? 300_000,
            locale: `${setup.languageCode}:${setup.locationCode}`,
            now: opts.now,
          });
          // A receipt is a record, not a log line: spend has to be auditable
          // against the decision it was made for.
          await db.acquisitionReceipt.create({
            data: {
              projectId: site.projectId,
              siteId: site.id,
              windowStart: window.start,
              windowEnd: window.end,
              requested: receipt.requested,
              measured: receipt.measured,
              noData: receipt.noData,
              failed: receipt.failed,
              cached: receipt.cached,
              spentMicros: receipt.spentMicros,
              requests: receipt.requests as never,
              skipped: receipt.skipped as never,
            },
          });
          replace(step({
            step: "acquisition",
            status: receipt.measured > 0 ? "fixed" : receipt.requested === 0 ? "ok" : "missing",
            detail: `${receipt.measured}/${receipt.requested} measured (${receipt.cached} cached, ${receipt.noData} no data, ${receipt.failed} failed), $${(receipt.spentMicros / 1e6).toFixed(3)}`,
          }));
          // New measurements change the assessment inputs, so detection runs again.
          if (receipt.measured > 0) {
            await refreshFunnelForSite(db, site.id, { detectedBy: "tenant-acquisition" });
          }
        } catch (error) {
          replace(step({
            step: "acquisition",
            status: "failed",
            detail: `acquisition failed: ${error instanceof Error ? error.message.slice(0, 140) : "unknown"}`,
          }));
        }
      }
    }
  }

  // Joins: attach the how leg to every why-only opportunity.
  if (!opts.bootstrapOnly && steps.find((entry) => entry.step === "joins")?.status === "missing" && site.projectId) {
    const setup = await buildJoinCollectors(db, {
      projectId: site.projectId,
      siteId: site.id,
      domain: site.domain,
      language: context.language,
      country: context.audienceCountry ?? context.country,
    });
    try {
      const result = await runJoinFollowUps(db, {
        projectId: site.projectId,
        siteId: site.id,
        maxSpendMicros: opts.maxJoinSpendMicros ?? 200_000,
        collectors: setup?.collectors,
      });
      replace(step({
        step: "joins",
        status: result.joined.length > 0 ? "fixed" : "ok",
        detail: `${result.joined.length} joined, ${result.skipped.length} skipped, $${(result.spentMicros / 1e6).toFixed(3)}`,
      }));
    } catch (error) {
      replace(step({
        step: "joins",
        status: "failed",
        detail: `join failed: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`,
      }));
    }
  }

  const detected = site.projectId
    ? await db.opportunity.count({ where: { projectId: site.projectId, siteId: site.id, status: "detected" } })
    : 0;
  replace(step({
    step: "funnel",
    status: "ok",
    detail: `${detected} detected opportunity(ies)`,
  }));

  return {
    ...before,
    steps,
    extraction,
    ready: analysisReady(steps),
  };
}
