import type { Prisma, PrismaClient } from "@prisma/client";
import type { ChatUsage } from "@/lib/ai/chat";
import { taskTarget } from "@/lib/opportunities/decision-view";
import { lookupCompetitiveObservations } from "./competitive-observations";
import { readAnalyticsHistory } from "./investigation-analytics";

type Scope = { siteId: string; projectId: string; cutoff: Date };
type Page = { id: string; url: string; version: string; observedAt: Date };
type Lead = { question: string; uncertainty: string; sources: string[] };
type Thread = Lead & { id: string; recordedAt: string };
type Origin = { runId: string; cutoff: string; tool: string; offset: number; total: number; id: string };
type Read = { tool: string; offset: number; total: number; returned: number; ids: string[]; filter?: string;
  work?: { id: string; original: string }[];
  analytics?: { id: string; original: string; origin?: Origin }[] };
type History = { id: string; completedAt: Date; receipt: Receipt };
type Receipt = {
  version: 1;
  cutoff: string;
  presented: string[];
  presentedPages: { id: string; url: string; version: string }[];
  leads: Lead[];
  resolved: { id: string; reason: string; sources: string[] }[];
  reads: Read[];
  inference: { model: string | null; provider: string | null; status: "ok" | "error"; costMicros: number | null;
    promptTokens?: number; completionTokens?: number; reasoningTokens?: number }[];
};

const INVENTORY_BATCH = 40;
const HISTORY_BATCH = 64;
const THREAD_BATCH = 20;
const SOURCE_CHARS = 6000;
export const MAX_INVESTIGATION_READS = 4;

function offsetOf(value: unknown) {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid read offset");
  return value;
}

function text(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Expected non-empty investigation text");
  return value.trim();
}

function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an investigation object");
  return value as Record<string, unknown>;
}

// Inventory is the last known version of every URL, including pages absent
// from a later limited crawl. An unknown hash cannot prove identical content.
export async function openInvestigation(db: PrismaClient, input: Scope) {
  const { siteId, projectId } = input;
  const cutoff = new Date(input.cutoff);
  const site = { id: siteId, projectId, retiredAt: null, project: { retiredAt: null,
    status: "ACTIVE" as const, workspace: { status: "ACTIVE" as const } } };
  const check = async () => {
    if (!Number.isFinite(cutoff.getTime()) || !siteId || !projectId ||
        !await db.site.findFirst({ where: site, select: { id: true } })) {
      throw new Error("Invalid investigation scope");
    }
  };
  await check();
  const pages = await db.$queryRaw<Page[]>`
      SELECT DISTINCT ON (p.url) p.id, p.url, c."finishedAt" AS "observedAt",
        encode(sha256(convert_to(json_build_array(p.url, coalesce(p."contentHash", p.id), p.title, p."statusCode",
          p.description, p.canonical, p."robotsMeta", p.indexable)::text, 'UTF8')), 'hex') AS version
      FROM "AuditPage" p JOIN "Crawl" c ON c.id = p."crawlId"
      JOIN "Site" s ON s.id = c."siteId" JOIN "Project" t ON t.id = s."projectId"
      WHERE s.id = ${siteId} AND t.id = ${projectId} AND s."retiredAt" IS NULL AND t."retiredAt" IS NULL
        AND c.status = 'COMPLETED' AND c."finishedAt" <= ${cutoff}
      ORDER BY p.url, c."finishedAt" DESC, p.id`;
  const current = new Set(pages.map(page => page.version));
  async function* priorInvestigations() {
    let cursor = new Date(0);
    let cursorId = "";
    for (;;) {
      const batch: History[] = await db.$queryRaw<History[]>`
      SELECT r.id, r."completedAt", (r.report #> '{plan,investigation}') - 'reads' - 'inference' AS receipt
      FROM "ResearchRun" r JOIN "Site" s ON s.id = r."siteId" JOIN "Project" t ON t.id = s."projectId"
      WHERE s.id = ${siteId} AND t.id = ${projectId} AND r."projectId" = t.id
        AND s."retiredAt" IS NULL AND t."retiredAt" IS NULL
        AND r.status IN ('COMPLETED','PARTIAL') AND r."completedAt" <= ${cutoff}
        AND r."createdAt" <= ${cutoff} AND r."updatedAt" <= ${cutoff}
        AND r.report #>> '{plan,investigation,version}' = '1'
        AND (r."completedAt", r.id) > (${cursor}, ${cursorId})
      ORDER BY r."completedAt", r.id LIMIT ${HISTORY_BATCH}`;
      for (const row of batch) yield row;
      if (batch.length < HISTORY_BATCH) return;
      const last = batch[batch.length - 1];
      cursor = last.completedAt;
      cursorId = last.id;
    }
  }
  const seen = new Set<string>();
  const lastPresented = new Map<string, number>();
  const open = new Map<string, Thread>();
  for await (const { id, completedAt, receipt } of priorInvestigations()) {
    if (!(Date.parse(receipt.cutoff) <= cutoff.getTime())) continue;
    for (const key of receipt.presented) if (current.has(key)) seen.add(key);
    for (const page of receipt.presentedPages ?? []) lastPresented.set(page.url, completedAt.getTime());
    for (const item of receipt.resolved) open.delete(item.id);
    receipt.leads.forEach((lead, i) => {
      const key = `${id}:${i}`;
      open.set(key, { ...lead, id: key, recordedAt: completedAt.toISOString() });
    });
  }
  const threads = [...open.values()].reverse();
  // Frequently changing pages must not starve the rest of a large inventory.
  const unseen = pages.filter(page => !seen.has(page.version)).sort((a, b) =>
    (lastPresented.get(a.url) ?? 0) - (lastPresented.get(b.url) ?? 0));
  const ordered = [...unseen, ...pages.filter(page => seen.has(page.version))];
  const presented = new Set<string>();
  const available = new Set<string>();
  const visibleThreads = new Set<string>();
  const reads: Read[] = [];
  // Syncs update rows in place. Pin the version offered for excerpt reads;
  // persist only the bounded material actually shown to the investigator.
  const analytics = new Map<string, string>();
  const inference: Receipt["inference"] = [];
  function recordAttempt({ model, provider, status }: { model?: string; provider?: string; status: "ok" | "error" }, usage?: ChatUsage) {
    inference.push({ model: model ?? null, provider: provider ?? null, status, costMicros: usage?.costMicros ?? null,
      promptTokens: usage?.promptTokens, completionTokens: usage?.completionTokens, reasoningTokens: usage?.reasoningTokens });
  }
  function inventory(offset: number) {
    const batch = ordered.slice(offset, offset + INVENTORY_BATCH);
    for (const page of batch) presented.add(page.version);
    return batch.map(({ id, url, observedAt, version }) => ({ id, url, observedAt, previouslyPresented: seen.has(version) }));
  }
  function questions(offset: number) {
    const batch = threads.slice(offset, offset + THREAD_BATCH);
    for (const thread of batch) visibleThreads.add(thread.id);
    return batch;
  }
  const initial = {
    cutoff: cutoff.toISOString(), totalPages: pages.length, unseenVersions: unseen.length,
    inventory: inventory(0), openQuestions: threads.length, threads: questions(0),
  };
  async function read(value: unknown) {
    await check();
    if (reads.length >= MAX_INVESTIGATION_READS) throw new Error("Investigation read allowance exhausted");
    const args = object(value);
    const tool = text(args.tool);
    const offset = offsetOf(args.offset);
    function result(total: number, returned: number, ids: string[], data: unknown, filter?: string,
      snapshots?: Pick<Read, "analytics" | "work">) {
      const record = { tool, offset, total, returned, ids, filter };
      reads.push({ ...record, ...snapshots });
      return { ...record, data, readsLeft: MAX_INVESTIGATION_READS - reads.length,
        remaining: Math.max(0, total - offset - returned) };
    }
    if (tool === "inventory" || tool === "threads") {
      const batch = tool === "inventory" ? inventory(offset) : questions(offset);
      return result(tool === "inventory" ? pages.length : threads.length, batch.length, batch.map(row => row.id), batch);
    }
    if (tool === "gsc" || tool === "ga4") {
      const { total, rows } = await readAnalyticsHistory(db, { projectId, siteId, cutoff }, tool, offset);
      const batch = [];
      const observed = [];
      let chars = 0;
      for (const row of rows) {
        const original = analytics.get(row.id) ?? JSON.stringify(row);
        const size = original.length;
        if (chars + size > SOURCE_CHARS && batch.length) break;
        analytics.set(row.id, original);
        if (size > SOURCE_CHARS) {
          batch.push({ id: row.id, size, read: "analyticsExcerpt" });
          break;
        }
        batch.push(JSON.parse(original));
        observed.push({ id: row.id, original });
        chars += size;
        available.add(row.id);
      }
      return result(total, batch.length, batch.map(row => row.id), batch, undefined, { analytics: observed });
    }
    if (tool === "analyticsExcerpt") {
      const id = text(args.id);
      const original = analytics.get(id);
      if (!original) throw new Error("Unknown analytics row");
      const excerpt = original.slice(offset, offset + SOURCE_CHARS);
      if (excerpt) available.add(id);
      return result(original.length, excerpt.length, [id], { excerpt }, id, { analytics: excerpt ? [{ id, original: excerpt }] : [] });
    }
    if (tool === "priorAnalytics") {
      const thread = text(args.thread);
      const id = text(args.id);
      if (!visibleThreads.has(thread) || !open.get(thread)?.sources.includes(id)) throw new Error("Unknown thread citation");
      const runId = thread.slice(0, thread.lastIndexOf(":"));
      const run = await db.researchRun.findFirst({
        where: { id: runId, projectId, siteId, site, status: { in: ["COMPLETED", "PARTIAL"] },
          createdAt: { lte: cutoff }, updatedAt: { lte: cutoff }, completedAt: { lte: cutoff } },
        select: { report: true },
      });
      const receipt = (run?.report as { plan?: { investigation?: Receipt } } | null)?.plan?.investigation;
      const matches = receipt && Date.parse(receipt.cutoff) <= cutoff.getTime()
        ? (receipt.reads ?? []).flatMap(read => (read.analytics ?? []).filter(item => item.id === id)
          .map(item => ({ origin: item.origin ?? { runId, cutoff: receipt.cutoff, id,
            tool: read.tool, offset: read.offset, total: read.total }, original: item.original }))) : [];
      const match = matches[offset];
      if (!match) return result(matches.length, 0, [], null);
      const citation = `archive:${runId}:${reads.length}`;
      available.add(citation);
      return result(matches.length, 1, [citation], match, JSON.stringify({ thread, id }), { analytics: [{ id: citation, ...match }] });
    }
    if (tool === "decisions") {
      const where: Prisma.MonthlyInitiativeWhereInput = {
        review: { projectId, siteId, site, status: "valid", cutoff: { lte: cutoff }, createdAt: { lte: cutoff }, updatedAt: { lte: cutoff } },
        createdAt: { lte: cutoff }, decidedAt: { lte: cutoff },
        decision: { in: ["accepted", "parked", "rejected"] },
      };
      const [total, rows] = await Promise.all([
        db.monthlyInitiative.count({ where }),
        db.monthlyInitiative.findMany({
          where, skip: offset, take: THREAD_BATCH, orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
          select: { id: true, reviewId: true, title: true, outcome: true, decision: true,
            decisionReason: true, decidedAt: true, successMeasure: true, reviewDate: true },
        }),
      ]);
      for (const row of rows) available.add(row.id);
      return result(total, rows.length, rows.map(row => row.id), rows);
    }
    if (tool === "work") {
      // These rows are mutable. Withhold versions edited after the cutoff;
      // never project today's delivery status into an earlier investigation.
      const where: Prisma.TaskWhereInput = {
        createdAt: { lte: cutoff }, updatedAt: { lte: cutoff },
        opportunity: {
          projectId, siteId, site, createdAt: { lte: cutoff }, updatedAt: { lte: cutoff },
          decidedAt: { lte: cutoff }, status: { in: ["accepted", "in_progress", "delivered", "closed"] },
        },
      };
      const [total, tasks] = await Promise.all([
        db.task.count({ where }),
        db.task.findMany({
          where, skip: offset, take: THREAD_BATCH, orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
          select: { id: true, title: true, status: true, updatedAt: true, plan: true,
            opportunity: { select: { id: true, status: true, decidedAt: true, initiativeId: true } } },
        }),
      ]);
      const rows = tasks.map(({ plan, ...task }) => ({ ...task, target: taskTarget(plan) }));
      const ids = rows.map(row => row.id);
      for (const id of ids) available.add(id);
      const observed = rows.map(row => ({ id: row.id, original: JSON.stringify(row) }));
      return result(total, rows.length, ids, rows, undefined, { work: observed });
    }
    if (tool === "outcomes" || tool === "outcome") {
      const where = {
        task: { createdAt: { lte: cutoff }, opportunity: { projectId, siteId, site, createdAt: { lte: cutoff } } },
        createdAt: { lte: cutoff }, baselineObservedAt: { lte: cutoff }, afterObservedAt: { lte: cutoff },
      };
      if (tool === "outcomes") {
        const [total, rows] = await Promise.all([
          db.outcomeObservation.count({ where }),
          db.outcomeObservation.findMany({
            where, skip: offset, take: THREAD_BATCH, orderBy: [{ afterObservedAt: "desc" }, { id: "asc" }],
            select: { id: true, taskId: true, baselineObservedAt: true, afterObservedAt: true, verdict: true,
              task: { select: { opportunityId: true } } },
          }),
        ]);
        return result(total, rows.length, rows.map(row => row.id), rows);
      }
      const id = text(args.id);
      const row = await db.outcomeObservation.findFirst({
        where: { ...where, id },
        select: { taskId: true, baselineObservedAt: true, baselineMetrics: true, afterObservedAt: true,
          afterMetrics: true, verdict: true, createdAt: true },
      });
      if (!row) return result(0, 0, [], null);
      const original = JSON.stringify(row);
      const excerpt = original.slice(offset, offset + SOURCE_CHARS);
      if (excerpt) available.add(id);
      return result(original.length, excerpt.length, [id], { excerpt }, id);
    }
    if (tool === "sources" || tool === "source") {
      const where = {
        run: { siteId, projectId, site, createdAt: { lte: cutoff } },
        createdAt: { lte: cutoff }, retrievedAt: { lte: cutoff },
      };
      if (tool === "sources") {
        const url = args.url === undefined ? undefined : text(args.url);
        const [total, rows] = await Promise.all([
          db.researchSource.count({ where: { ...where, url } }),
          db.researchSource.findMany({
            where: { ...where, url }, orderBy: [{ retrievedAt: "desc" }, { id: "asc" }],
            skip: offset, take: THREAD_BATCH,
            select: { id: true, url: true, title: true, retrievedAt: true, provider: true },
          }),
        ]);
        return result(total, rows.length, rows.map(row => row.id), rows, url);
      }
      const id = text(args.id);
      const source = await db.researchSource.findFirst({
        where: { ...where, id },
        select: { runId: true, url: true, title: true, publishedAt: true, retrievedAt: true,
          provider: true, language: true, contentHash: true, excerpt: true },
      });
      if (!source) return result(0, 0, [], null);
      const { excerpt, ...metadata } = source;
      const part = excerpt?.slice(offset, offset + SOURCE_CHARS) ?? null;
      if (part?.trim()) available.add(id);
      return result(excerpt?.length ?? 0, part?.length ?? 0, [id], { ...metadata, excerpt: part }, id);
    }
    if (tool === "page") {
      const id = text(args.id);
      const page = await db.auditPage.findFirst({
        where: { id, crawl: { site, status: "COMPLETED", finishedAt: { lte: cutoff } } },
        select: { url: true, title: true, statusCode: true, contentText: true, contentHash: true,
          crawl: { select: { finishedAt: true } } },
      });
      if (!page) return result(0, 0, [], null);
      const { contentText, ...metadata } = page;
      const excerpt = contentText?.slice(offset, offset + SOURCE_CHARS) ?? null;
      if (excerpt?.trim()) available.add(id);
      return result(contentText?.length ?? 0, excerpt?.length ?? 0, [id], { ...metadata, excerpt }, id);
    }
    if (tool === "competition") {
      const field = text(args.field);
      if (field !== "query" && field !== "url" && field !== "domain") throw new Error("Invalid competition filter");
      const filter = text(args.value);
      const history = await lookupCompetitiveObservations(db, { projectId, siteId, cutoff, [field]: filter });
      const rows = [
        ...history.organic.map(row => ({ surface: "organic", row })),
        ...history.localPack.map(row => ({ surface: "localPack", row })),
        ...history.aiAnswers.map(row => ({ surface: "ai", row })),
        ...history.competitiveSnapshots.map(row => ({ surface: row.requestKind, row })),
      ];
      const index = offsetOf(args.index);
      const item = rows[index];
      if (!item) return result(0, 0, [], { observations: rows.length, coverage: history.coverage });
      const id = item.row.evidenceId;
      const evidence = await db.evidenceRecord.findFirst({
        where: { id, projectId, siteId, site, rawResponseId: item.row.rawResponseId },
        select: { rawResponse: { select: { costMicros: true } } },
      });
      if (!evidence) throw new Error("Observation no longer available");
      const original = JSON.stringify(item);
      const excerpt = original.slice(offset, offset + SOURCE_CHARS);
      if (excerpt) available.add(id);
      return result(original.length, excerpt.length, [id], {
        index, observations: rows.length, coverage: history.coverage, excerpt,
        responseCostMicros: evidence.rawResponse?.costMicros?.toString() ?? null,
      }, JSON.stringify({ field, filter, index }));
    }
    throw new Error("Unknown investigation tool");
  }
  function finish(raw: unknown): Receipt {
    const answer = object(raw);
    function entries(key: string) {
      const value = answer[key];
      if (value === undefined) return [];
      if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
      return value.map(object);
    }
    function references(value: unknown) {
      if (!Array.isArray(value) || !value.every(id => typeof id === "string" && available.has(id))) {
        throw new Error("Cite only inspected page, source, analytics, decision, work, outcome or competition IDs");
      }
      return value as string[];
    }
    const leads = entries("leads").map(row => ({
      question: text(row.question), uncertainty: text(row.uncertainty), sources: references(row.sources),
    }));
    const resolved = entries("resolved").map(row => {
      const id = text(row.id);
      const sources = references(row.sources);
      if (!visibleThreads.has(id) || !sources.length) throw new Error("Resolution requires a visible thread and inspected evidence");
      return { id, reason: text(row.reason), sources };
    });
    const presentedPages = ordered.filter(page => presented.has(page.version))
      .map(({ id, url, version }) => ({ id, url, version }));
    return { version: 1, cutoff: initial.cutoff, presented: [...presented], presentedPages,
      leads, resolved, reads: [...reads], inference };
  }
  function omissions() {
    return { plan_inventory: pages.length - presented.size, plan_threads: threads.length - visibleThreads.size };
  }
  return { initial, read, finish, omissions, recordAttempt };
}

export type Investigation = Awaited<ReturnType<typeof openInvestigation>>;
