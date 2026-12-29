import type { Prisma } from "@prisma/client";
import { bundleKey } from "./schedule";

export type BundleAuthority = {
  projectId: string;
  siteId: string;
  domain: string;
  month: string;
  runId: string;
  attemptToken: string;
  approval: string;
};

// Saving sources can advance updatedAt during collection. The attempt changes
// only on claim/resume, even when two attempts have the same approval.
export function activeBundleWhere(input: BundleAuthority): Prisma.ResearchRunWhereInput {
  const { projectId, siteId, domain, month, runId, attemptToken, approval } = input;
  return {
    id: runId, projectId, siteId, kind: "SEO", status: "RUNNING",
    idempotencyKey: bundleKey(siteId, month), promptVersion: "monthly-bundle-v1",
    site: { projectId, domain, retiredAt: null, project: { retiredAt: null } },
    AND: [
      { brief: { path: ["attemptToken"], equals: attemptToken } },
      { brief: { path: ["approvalReference"], equals: approval } },
      { brief: { path: ["domain"], equals: domain } },
    ],
  };
}

export async function requireActiveBundle(db: Pick<Prisma.TransactionClient, "researchRun">, input: BundleAuthority) {
  if (!input.approval?.trim() || !input.attemptToken || !await db.researchRun.findFirst({
    where: activeBundleWhere(input), select: { id: true },
  })) throw new Error("No active approved bundle for this site and attempt");
}

// A revoked purchase must still be receipted. Apply the live job check only
// before dispatch, never as a condition for recording charges or completion.
export async function requireBundlePurchase(
  db: Pick<Prisma.TransactionClient, "researchRun">,
  input: BundleAuthority & { checkScheduledPurchase?: () => Promise<boolean> },
) {
  await requireActiveBundle(db, input);
  if (input.checkScheduledPurchase || input.approval.startsWith("scheduled:site-cycle:")) {
    if (!await input.checkScheduledPurchase?.()) throw new Error("Scheduled purchase authority changed before dispatch");
  }
}
