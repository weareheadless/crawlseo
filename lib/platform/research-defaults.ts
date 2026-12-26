import type { Prisma } from "@prisma/client";
import { DATAFORSEO_PROVIDER, ensurePlatformDataForSeoCredential } from "@/lib/dataforseo/platform-credentials";
import { STANDARD_PACKAGE_VERSION } from "@/lib/dataforseo/research";

/**
 * The research a platform tenant gets by default, the same for every tenant: the platform's
 * DataForSEO credential granted to its project, and the standard research policy on each site
 * (the values `provisionProject` writes). Create-only: an existing grant (an operator key, a
 * revoked grant) or a policy someone tuned is never changed. Safe to repeat.
 */
export async function ensurePlatformResearchDefaults(
  tx: Prisma.TransactionClient,
  input: { projectId: string; siteId?: string },
): Promise<{ grantCreated: boolean; policyCreated: boolean }> {
  let grantCreated = false;
  const grant = await tx.projectApiKeyGrant.findUnique({
    where: { projectId_provider: { projectId: input.projectId, provider: DATAFORSEO_PROVIDER } },
    select: { id: true },
  });
  if (!grant) {
    const credentialId = await ensurePlatformDataForSeoCredential(tx);
    if (credentialId) {
      await tx.projectApiKeyGrant.create({
        data: {
          projectId: input.projectId,
          providerCredentialId: credentialId,
          provider: DATAFORSEO_PROVIDER,
          status: "ACTIVE",
        },
      });
      grantCreated = true;
    }
  }

  let policyCreated = false;
  if (input.siteId) {
    const policy = await tx.seoResearchPolicy.findUnique({ where: { siteId: input.siteId }, select: { id: true } });
    if (!policy) {
      await tx.seoResearchPolicy.create({
        data: {
          projectId: input.projectId,
          siteId: input.siteId,
          monthlyTaskLimit: 9,
          keywordSeedLimit: 5,
          competitorLimit: 1,
          packageVersion: STANDARD_PACKAGE_VERSION,
        },
      });
      policyCreated = true;
    }
  }
  return { grantCreated, policyCreated };
}
