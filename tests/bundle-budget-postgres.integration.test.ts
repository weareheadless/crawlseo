import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { db } from "@/lib/db";
import { claimConnectorBudget, ConnectorError, settleConnectorBudget } from "@/lib/connectors/service";
import { withResearchBudget } from "@/lib/dataforseo/collection";
import { postgresIntegrationOptedIn } from "./helpers/postgres-test-guard";

const enabled = postgresIntegrationOptedIn("RUN_MONTHLY_CYCLE_POSTGRES_TESTS");
const integrationDescribe = enabled ? describe : describe.skip;
const ownedWorkspaces = new Set<string>();

integrationDescribe("bundle connector budget PostgreSQL contract", () => {
  beforeAll(async () => {
    const identity = await db.$queryRaw<Array<{ db: string; user: string }>>`
      select current_database() as db, current_user as "user"
    `;
    expect(identity).toEqual([{ db: "mi_cycle", user: "postgres" }]);
  });

  afterEach(async () => {
    for (const id of ownedWorkspaces) {
      await db.workspace.deleteMany({ where: { id } });
      ownedWorkspaces.delete(id);
    }
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it("allows two released successors, then preserves the terminal successor and refuses another dispatch", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const workspace = await db.workspace.create({
      data: { externalOrganizationId: `bundle-budget:${suffix}`, name: `Bundle budget ${suffix}` },
      select: { id: true },
    });
    ownedWorkspaces.add(workspace.id);
    const project = await db.project.create({
      data: {
        workspaceId: workspace.id,
        externalProjectId: `bundle-budget:${suffix}`,
        name: `Bundle budget ${suffix}`,
        monthlyResearchAllowanceMicros: BigInt(100_000),
        maxResearchOperationMicros: BigInt(50_000),
        researchBudgetCurrency: "USD",
        researchBudgetTimeZone: "UTC",
      },
      select: { id: true, researchBudgetRevision: true },
    });
    const site = await db.site.create({
      data: { projectId: project.id, domain: `bundle-budget-${suffix}.fixture.invalid` },
      select: { id: true },
    });
    const principal = {
      credentialId: `credential-${suffix}`,
      servicePrincipalId: `principal-${suffix}`,
      workspaceId: workspace.id,
      projectId: project.id,
      scopes: ["connector:read", "connector:write"],
    };
    const period = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC", year: "numeric", month: "2-digit",
    }).formatToParts(new Date());
    const currentPeriod = `${period.find((part) => part.type === "year")?.value}-${period.find((part) => part.type === "month")?.value}`;
    const runId = `bundle-run-${suffix}`;
    const input = {
      siteId: site.id,
      period: currentPeriod,
      policyRevision: project.researchBudgetRevision,
      idempotencyKey: `monthly-bundle:${site.id}:${currentPeriod}`,
      amountMicros: "10000",
      currency: "USD",
      operation: "seo_monthly_bundle",
      detail: { runId, month: currentPeriod, phase: "competitive" },
    };

    const first = await claimConnectorBudget(principal, input);
    expect(first.created).toBe(true);
    await settleConnectorBudget(principal, first.reservation.id, { status: "released" });

    const second = await claimConnectorBudget(principal, input, { retryReleased: true });
    expect(second.created).toBe(true);
    expect(second.reservation.id).not.toBe(first.reservation.id);
    await settleConnectorBudget(principal, second.reservation.id, { status: "released" });

    const third = await claimConnectorBudget(principal, input, { retryReleased: true });
    expect(third.created).toBe(true);
    expect(third.reservation.id).not.toBe(second.reservation.id);
    await settleConnectorBudget(principal, third.reservation.id, { status: "uncertain" });

    const laterResume = await claimConnectorBudget(principal, input, { retryReleased: true });
    expect(laterResume).toMatchObject({ created: false, reservation: { id: third.reservation.id, status: "UNCERTAIN" } });
    expect(await db.researchBudgetReservation.count({
      where: { projectId: project.id, idempotencyKey: { startsWith: input.idempotencyKey } },
    })).toBe(3);

    const stored = await db.researchBudgetReservation.findUniqueOrThrow({
      where: { id: first.reservation.id },
      select: { idempotencyKey: true, detail: true, status: true },
    });
    expect(stored).toMatchObject({
      idempotencyKey: input.idempotencyKey,
      detail: input.detail,
      status: "RELEASED",
    });
    expect(await db.researchBudgetReservation.findUniqueOrThrow({
      where: { id: second.reservation.id }, select: { detail: true, status: true },
    })).toMatchObject({ detail: input.detail, status: "RELEASED" });
    expect(await db.researchBudgetReservation.findUniqueOrThrow({
      where: { id: third.reservation.id }, select: { detail: true, status: true },
    })).toMatchObject({ detail: input.detail, status: "UNCERTAIN" });

    await expect(claimConnectorBudget(principal, {
      ...input,
      detail: { runId: `${runId}-different`, month: currentPeriod, phase: "competitive" },
    }, { retryReleased: true })).rejects.toBeInstanceOf(ConnectorError);

    await db.project.update({
      where: { id: project.id },
      data: { monthlyResearchAllowanceMicros: BigInt(5_000) },
    });
    await expect(claimConnectorBudget(principal, {
      ...input,
      idempotencyKey: `${input.idempotencyKey}:different-work`,
    })).rejects.toMatchObject({ status: 429 });
  });

  it.each(["settled", "uncertain"] as const)(
    "uses overlap-aware keyword-metrics bundle claims and blocks terminal %s work",
    async (terminalStatus) => {
      const suffix = randomUUID().replaceAll("-", "");
      const workspace = await db.workspace.create({
        data: { externalOrganizationId: `keyword-metrics:${suffix}`, name: `Keyword metrics ${suffix}` },
        select: { id: true },
      });
      ownedWorkspaces.add(workspace.id);
      const project = await db.project.create({
        data: {
          workspaceId: workspace.id,
          externalProjectId: `keyword-metrics:${suffix}`,
          name: `Keyword metrics ${suffix}`,
          monthlyResearchAllowanceMicros: BigInt(100_000),
          maxResearchOperationMicros: BigInt(50_000),
          researchBudgetCurrency: "USD",
          researchBudgetTimeZone: "UTC",
        },
        select: { id: true, researchBudgetRevision: true },
      });
      const site = await db.site.create({
        data: { projectId: project.id, domain: `keyword-metrics-${suffix}.fixture.invalid` },
        select: { id: true },
      });
      const runId = `keyword-metrics-run-${suffix}`;
      const locale = "fr:2250";
      const dispatches: string[][] = [];
      const charges: Array<{ micros: number; uncertain?: boolean }> = [];

      const collect = async (
        queries: string[],
        attempt: string,
        retryReleased = false,
        shouldRejectBeforeDispatch = false,
        ambiguousProviderFailure = false,
      ) => withResearchBudget(project.id, {
        operation: "dataforseo:keyword_metrics",
        detail: { queries, locale, attempt },
        run: async () => {
          dispatches.push(queries);
          if (ambiguousProviderFailure) throw new Error("provider response lost after dispatch");
          return { queries };
        },
        costOf: () => 1_700,
        bundle: {
          siteId: site.id,
          runId,
          expectedMicros: 2_000,
          beforeDispatch: async () => {
            if (shouldRejectBeforeDispatch) throw new Error("bundle authority revoked");
          },
          recordCharge: (micros, uncertain) => charges.push({ micros, uncertain }),
          retryReleased,
        },
      });

      await expect(collect(["alpha", "beta"], "attempt-1", false, true))
        .rejects.toThrow("bundle authority revoked");
      expect(dispatches).toEqual([]);
      expect(charges).toEqual([]);
      const released = await db.researchBudgetReservation.findFirstOrThrow({
        where: { projectId: project.id, operation: "dataforseo:keyword_metrics" },
        select: { id: true, status: true, detail: true },
      });
      expect(released.status).toBe("RELEASED");
      expect(released.detail).toMatchObject({
        queries: ["alpha", "beta"], locale, attempt: "attempt-1", siteId: site.id, runId,
      });
      await expect(collect(["alpha", "beta"], "unauthorized-retry")).rejects.toThrow(/released/);

      if (terminalStatus === "uncertain") {
        await expect(collect(["alpha", "beta"], "attempt-2", true, false, true))
          .rejects.toThrow("provider response lost after dispatch");
      } else {
        await collect(["alpha", "beta"], "attempt-2", true);
      }
      expect(dispatches).toEqual([["alpha", "beta"]]);
      expect(charges).toEqual([terminalStatus === "uncertain"
        ? { micros: 2_000, uncertain: true }
        : { micros: 1_700, uncertain: false }]);
      const retry = await db.researchBudgetReservation.findFirstOrThrow({
        where: {
          projectId: project.id,
          operation: "dataforseo:keyword_metrics",
          status: terminalStatus === "uncertain" ? "UNCERTAIN" : "SETTLED",
        },
        select: { id: true, status: true, detail: true },
      });
      expect(retry.detail).toMatchObject({
        queries: ["alpha", "beta"], locale, attempt: "attempt-2", siteId: site.id, runId,
      });

      const finalStatus = terminalStatus === "uncertain" ? "UNCERTAIN" : "SETTLED";

      await expect(collect(["alpha", "beta"], "attempt-3", true))
        .rejects.toBeInstanceOf(ConnectorError);
      await expect(collect(["alpha", "gamma"], "attempt-4", true))
        .rejects.toBeInstanceOf(ConnectorError);
      await expect(collect(["  BÉTA  "], "attempt-5", true)).rejects.toThrow(/overlapping/);
      expect(dispatches).toEqual([["alpha", "beta"]]);

      await collect(["gamma", "delta"], "attempt-distinct");
      expect(dispatches).toEqual([["alpha", "beta"], ["gamma", "delta"]]);
      expect(charges).toEqual([
        terminalStatus === "uncertain"
          ? { micros: 2_000, uncertain: true }
          : { micros: 1_700, uncertain: false },
        { micros: 1_700, uncertain: false },
      ]);

      const reservations = await db.researchBudgetReservation.findMany({
        where: { projectId: project.id, operation: "dataforseo:keyword_metrics" },
        orderBy: { createdAt: "asc" },
        select: { status: true, amountMicros: true, detail: true },
      });
      expect(reservations).toHaveLength(3);
      expect(reservations.map(({ status }) => status)).toEqual(["RELEASED", finalStatus, "SETTLED"]);
      expect(reservations.map(({ amountMicros }) => amountMicros)).toEqual([
        BigInt(2_000), BigInt(2_000), BigInt(2_000),
      ]);
      expect(reservations.map(({ detail }) => detail)).toEqual([
        expect.objectContaining({ queries: ["alpha", "beta"], locale, attempt: "attempt-1", runId }),
        expect.objectContaining({ queries: ["alpha", "beta"], locale, attempt: "attempt-2", runId }),
        expect.objectContaining({ queries: ["gamma", "delta"], locale, attempt: "attempt-distinct", runId }),
      ]);
    },
  );

  it.each(["settled", "uncertain"] as const)(
    "dispatches ordinary same-target requests once across concurrency and %s replay",
    async (terminalStatus) => {
      const suffix = randomUUID().replaceAll("-", "");
      const workspace = await db.workspace.create({
        data: { externalOrganizationId: `ordinary-budget:${suffix}`, name: `Ordinary budget ${suffix}` },
        select: { id: true },
      });
      ownedWorkspaces.add(workspace.id);
      const project = await db.project.create({
        data: {
          workspaceId: workspace.id,
          externalProjectId: `ordinary-budget:${suffix}`,
          name: `Ordinary budget ${suffix}`,
          monthlyResearchAllowanceMicros: BigInt(100_000),
          maxResearchOperationMicros: BigInt(50_000),
          researchBudgetCurrency: "USD",
          researchBudgetTimeZone: "UTC",
        },
        select: { id: true },
      });
      let dispatches = 0;
      const request = () => withResearchBudget(project.id, {
        operation: "dataforseo:research_serp",
        detail: { query: "fixture rival query", locale: "en:2840", device: "desktop" },
        run: async () => {
          dispatches += 1;
          await new Promise((resolve) => setTimeout(resolve, 30));
          return { costMicros: 1_250 };
        },
        costOf: (result) => result.costMicros,
        costKnown: () => terminalStatus === "settled",
        expectedMicros: 5_000,
      });

      const concurrent = await Promise.allSettled([request(), request()]);
      expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(concurrent.filter((result) => result.status === "rejected")).toHaveLength(1);

      await expect(request()).rejects.toThrow(/already exists|raced another request/);
      expect(dispatches).toBe(1);
      const reservation = await db.researchBudgetReservation.findFirstOrThrow({
        where: { projectId: project.id, operation: "dataforseo:research_serp" },
        select: { status: true, detail: true, period: true },
      });
      expect(reservation.status).toBe(terminalStatus === "settled" ? "SETTLED" : "UNCERTAIN");
      expect(reservation.detail).toMatchObject({
        query: "fixture rival query", locale: "en:2840", device: "desktop",
      });
      expect(reservation.period).toMatch(/^\d{4}-\d{2}$/);
      expect(await db.researchBudgetReservation.count({
        where: { projectId: project.id, operation: "dataforseo:research_serp" },
      })).toBe(1);
    },
  );
});
