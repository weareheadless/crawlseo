import { Prisma, type PrismaClient } from "@prisma/client";
import type { ServicePrincipalContext } from "@/lib/auth/service-credentials";
import { claimConnectorBudget, connectorBudget, settleConnectorBudget } from "@/lib/connectors/service";
import { executeDataForSeoCompetitiveRequest } from "@/lib/dataforseo/client";
import { buildCompetitiveRequest, competitiveLocale, competitiveScope, type CompetitiveRequest } from "@/lib/dataforseo/competitive-requests";
import { parseCompetitiveResponse } from "@/lib/dataforseo/competitive-response";
import { storeEvidenceRecord } from "@/lib/funnel/evidence";
import { approvedMapsPoints, type ApprovedGeography } from "@/lib/projects/maps-points";
import { businessKnowledgeFields } from "@/lib/site/context";
import { lookupCompetitiveObservations } from "./competitive-observations";
import {
  investigateCompetition, measurementSources, observationBatches, validateMeasurement, type Measurement,
} from "./competitive-investigation";
import type { BundleSectionResult } from "./monthly-bundle";
import { requireBundlePurchase, type BundleAuthority } from "./bundle-authority";
import { bundleKey } from "./schedule";

type Collection = BundleAuthority & {
  checkScheduledPurchase?: () => Promise<boolean>;
  languageCode: string;
  locationCode: number | null;
  remainingMicros: number;
  resumeMeasurements?: unknown[];
};

type Dependencies = {
  investigate: typeof investigateCompetition;
  execute: typeof executeDataForSeoCompetitiveRequest;
};

type Receipt = {
  scope: string;
  measurement: Measurement;
  estimateMicros: number;
  reservationId?: string;
  rawResponseId?: string;
  evidenceId?: string;
  dispatched: boolean;
  costMicros: number;
  costUnknown?: boolean;
  status: "skipped" | "reused" | "refused" | "malformed" | "empty" | "ok" | "failed";
  reason?: string;
  returned?: number;
  unparseable?: number;
  totalAvailable?: number | null;
};

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function checkAuthority(db: PrismaClient, input: Collection, geography: ApprovedGeography, choice: Measurement) {
  const { projectId, siteId } = input;
  if (choice.request.kind === "maps") {
    const current = await approvedMapsPoints(db, { projectId, siteId, at: new Date() });
    const point = current.points.find((entry) => entry.id === choice.pointId);
    if (!point || current.revision !== geography.revision || current.acceptanceId !== geography.acceptanceId ||
        point.latitude !== choice.request.latitude || point.longitude !== choice.request.longitude ||
        point.zoom !== choice.request.zoom) throw new Error("Maps authority changed before dispatch");
  }
  await requireBundlePurchase(db, input);
}

async function dispatch(
  db: PrismaClient, input: Collection, geography: ApprovedGeography, receipt: Receipt,
  execute: Dependencies["execute"],
) {
  const { projectId, siteId, runId, month } = input;
  const { measurement, scope, estimateMicros } = receipt;
  const { request, pointId, sourceEvidenceIds } = measurement;
  const principal = { projectId } as ServicePrincipalContext;
  const budget = await connectorBudget(principal, siteId);
  if (budget.currency !== "USD") throw new Error("Competitive measurements require a USD budget");
  const { reservation, created } = await claimConnectorBudget(principal, {
    siteId, period: budget.period, currency: budget.currency, policyRevision: budget.policyRevision,
    idempotencyKey: `${bundleKey(siteId, month)}:competitive:${scope}`,
    operation: `dataforseo:${request.kind}`, amountMicros: String(estimateMicros),
    detail: {
      runId, scope, request, sourceEvidenceIds,
      ...(pointId ? {
        pointId,
        acceptanceId: geography.acceptanceId,
        knowledgeRevision: geography.revision,
      } : {}),
    },
  }, { retryReleased: input.resumeMeasurements !== undefined });
  receipt.reservationId = reservation.id;
  if (!created) throw new Error(`Existing ${reservation.status} reservation without reusable evidence; reconcile before retrying`);
  try {
    await checkAuthority(db, input, geography, measurement);
  } catch (error) {
    // No request left this process. After dispatch only the provider can establish the charge.
    await settleConnectorBudget(principal, reservation.id, { status: "released" });
    throw error;
  }
  const requestedAt = new Date();
  receipt.dispatched = true;
  receipt.costMicros = estimateMicros;
  receipt.costUnknown = true;
  let providerTaskId: string | null = null;
  try {
    const response = await execute(projectId, request);
    const deliveredAt = new Date();
    providerTaskId = response.providerTaskId;
    receipt.costUnknown = response.costMicros === null;
    receipt.costMicros = response.costMicros ?? estimateMicros;
    const parsed = parseCompetitiveResponse(request, response.rawResponse);
    receipt.status = response.kind === "refused" ? "refused" : parsed.status;
    const succeeded = receipt.status === "ok" || receipt.status === "empty";
    const locale = competitiveLocale(request);
    // Preserve the original envelope even if validation, projection or settlement fails.
    const raw = await db.rawProviderResponse.create({
      data: {
        provider: "dataforseo", product: "competitive", endpoint: buildCompetitiveRequest(request).path,
        providerTaskId, requestedAt, deliveredAt, locale, costMicros: response.costMicros,
        status: succeeded ? "succeeded" : receipt.status,
        payload: (response.rawResponse ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    receipt.rawResponseId = raw.id;
    if (!succeeded || !parsed.parsed) {
      receipt.reason = response.kind === "refused" ? "Provider refused request" : parsed.reason ?? "Malformed response";
      return;
    }
    const result = parsed.parsed;
    receipt.returned = result.items.length;
    receipt.unparseable = result.unparseableEntries;
    receipt.totalAvailable = "total_count" in result ? result.total_count : result.se_results_count;
    const evidence = await storeEvidenceRecord(db, {
      projectId, siteId, kind: "competitive_snapshot", producer: "dataforseo",
      rawResponseId: raw.id, observedAt: deliveredAt, metrics: {},
      dimensions: {
        scope, requestKind: request.kind, requestJson: JSON.stringify(request), locale,
        sourceEvidenceIds, bundleRunId: runId, reservationId: reservation.id,
        ...(pointId ? { pointId, knowledgeRevision: geography.revision, acceptanceId: geography.acceptanceId } : {}),
      },
    });
    receipt.evidenceId = evidence.id;
  } finally {
    await settleConnectorBudget(principal, reservation.id, receipt.costUnknown
      ? { status: "uncertain", providerTaskId }
      : { status: "settled", providerTaskId, actualCostMicros: String(receipt.costMicros) });
  }
}

/** Only called inside an approved monthly bundle. Investigators can decline all measurements. */
export async function collectCompetitiveMeasurements(
  db: PrismaClient, input: Collection,
  deps: Dependencies = { investigate: investigateCompetition, execute: executeDataForSeoCompetitiveRequest },
): Promise<BundleSectionResult & { paidCalls: number }> {
  const { projectId, siteId, domain, languageCode, locationCode } = input;
  const cutoff = new Date();
  const [history, geography, business] = await Promise.all([
    lookupCompetitiveObservations(db, { projectId, siteId, cutoff }),
    approvedMapsPoints(db, { projectId, siteId, at: cutoff }),
    businessKnowledgeFields(db, projectId),
  ]);
  const observations = measurementSources(history);
  const points = geography.points.map(({ id, label }) => ({ id, label }));
  const reusable = new Map<string, string>();
  for (const snapshot of history.competitiveSnapshots) {
    if (snapshot.observedAt.slice(0, 7) === input.month && competitiveScope(snapshot.request) === snapshot.scope) {
      reusable.set(snapshot.scope, snapshot.evidenceId);
    }
  }
  const receipts: Receipt[] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  let costMicros = 0;
  let batches = 0;
  let sent = 0;
  let duplicates = 0;
  let capReached = false;
  let dispatchStopped = false;
  const processChoices = async (context: Parameters<Dependencies["investigate"]>[0], choices: unknown[]) => {
    for (const value of choices) {
      let measurement: Measurement;
      try {
        measurement = input.resumeMeasurements !== undefined
          ? value as Measurement
          : validateMeasurement(value, context, geography);
      } catch (error) {
        issues.push(message(error));
        continue;
      }
      const scope = competitiveScope(measurement.request);
      if (seen.has(scope)) { duplicates++; continue; }
      seen.add(scope);
      const { estimateMicros } = buildCompetitiveRequest(measurement.request);
      const receipt: Receipt = { scope, measurement, estimateMicros, status: "skipped", costMicros: 0, dispatched: false };
      receipts.push(receipt);
      const existingId = reusable.get(scope);
      if (existingId) {
        receipt.status = "reused";
        receipt.evidenceId = existingId;
        continue;
      }
      if (dispatchStopped) {
        receipt.reason = "Dispatch stopped after a reservation or authority failure";
        continue;
      }
      if (costMicros + estimateMicros > input.remainingMicros) {
        capReached = true;
        receipt.reason = "Exceeds remaining bundle cap or monthly allowance";
        issues.push(`${scope}: ${receipt.reason}`);
        continue;
      }
      try {
        await dispatch(db, input, geography, receipt, deps.execute);
      } catch (error) {
        if (!receipt.dispatched) dispatchStopped = true;
        receipt.status = "failed";
        receipt.reason = message(error);
      }
      costMicros += receipt.costMicros;
      if (receipt.reason) issues.push(`${scope}: ${receipt.reason}`);
      if (receipt.costUnknown) issues.push(`${scope}: charge unknown; estimate reserved`);
      if (receipt.costMicros > estimateMicros) issues.push(`${scope}: provider charge exceeded estimate`);
    }
  };

  if (input.resumeMeasurements !== undefined) {
    const context = { domain, business, languageCode, locationCode, remainingMicros: input.remainingMicros, points, observations };
    for (const [index, originalValue] of input.resumeMeasurements.entries()) {
      try {
        if (!originalValue || typeof originalValue !== "object" || !("request" in originalValue)) {
          throw new Error("Invalid original measurement receipt");
        }
        const original = originalValue as Measurement;
        const request = original.request as CompetitiveRequest;
        const candidate = request.kind === "maps"
          ? {
              kind: "maps", keyword: request.keyword, device: request.device, depth: request.depth,
              pointId: original.pointId, sourceEvidenceIds: original.sourceEvidenceIds,
            }
          : {
              kind: request.kind, target: request.target, limit: request.limit, offset: request.offset,
              sourceEvidenceIds: original.sourceEvidenceIds,
            };
        const measurement = validateMeasurement(candidate, context, geography);
        if (request.kind === "maps" &&
            (original.knowledgeRevision !== geography.revision ||
             original.acceptanceId !== geography.acceptanceId)) {
          throw new Error("Original Maps measurement no longer matches accepted geography identity");
        }
        if (competitiveLocale(measurement.request) !== competitiveLocale(request) ||
            competitiveScope(measurement.request) !== competitiveScope(request)) {
          throw new Error("Original measurement no longer matches the current provider locale or accepted geography");
        }
        await processChoices(context, [measurement]);
      } catch (error) {
        issues.push(`Resume measurement ${index + 1} invalidated: ${message(error)}`);
      }
    }
  } else {
    for (const batch of observationBatches(observations)) {
      const remainingMicros = input.remainingMicros - costMicros;
      if (dispatchStopped || (!points.length && !locationCode)) break;
      if (remainingMicros <= 0) {
        capReached = true;
        break;
      }
      const context = { domain, business, languageCode, locationCode, remainingMicros, points, observations: batch };
      batches++;
      try {
        const result = await deps.investigate(context) as { requests?: unknown } | null;
        if (!Array.isArray(result?.requests)) throw new Error("Investigation returned no request list");
        sent += batch.length;
        await processChoices(context, result.requests);
      } catch (error) {
        issues.push(`Investigation batch ${batches}: ${message(error)}`);
      }
    }
  }
  const stored = receipts.filter((receipt) => receipt.dispatched && receipt.evidenceId).length;
  const reused = receipts.filter((receipt) => receipt.status === "reused").length;
  return {
    name: "competitive", status: stored ? "stored" : reused ? "reused" : issues.length ? "failed" : "skipped",
    stored, reused, costMicros, paidCalls: receipts.filter((receipt) => receipt.dispatched).length,
    uncertainMicros: receipts.reduce((sum, row) => sum + (row.costUnknown ? row.costMicros : 0), 0),
    evidenceIds: receipts.flatMap((receipt) => receipt.evidenceId ? [receipt.evidenceId] : []),
    partial: issues.length > 0 || capReached,
    ...(issues.length ? { error: issues.join("; ") } : {}),
    detail: {
      cutoff: cutoff.toISOString(), history: history.coverage, mapsUnavailable: geography.unavailable,
      labsUnavailable: locationCode ? null : "No market", observations: observations.length,
      observationsNotReviewed: observations.length - sent, batches, duplicates, capReached,
      remainingMicros: input.remainingMicros - costMicros, receipts,
    },
  };
}
