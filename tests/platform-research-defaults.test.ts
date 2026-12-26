import { beforeEach, describe, expect, it, vi } from "vitest";

const creds = vi.hoisted(() => ({ ensurePlatformDataForSeoCredential: vi.fn() }));
vi.mock("@/lib/dataforseo/platform-credentials", () => ({ DATAFORSEO_PROVIDER: "dataforseo", ...creds }));
vi.mock("@/lib/dataforseo/research", () => ({ STANDARD_PACKAGE_VERSION: "standard-v1" }));

import { ensurePlatformResearchDefaults } from "@/lib/platform/research-defaults";

function tx(existing: { grant?: boolean; policy?: boolean } = {}) {
  return {
    projectApiKeyGrant: {
      findUnique: vi.fn(async () => (existing.grant ? { id: "g" } : null)),
      create: vi.fn(async () => ({})),
    },
    seoResearchPolicy: {
      findUnique: vi.fn(async () => (existing.policy ? { id: "p" } : null)),
      create: vi.fn(async () => ({})),
    },
  };
}

beforeEach(() => creds.ensurePlatformDataForSeoCredential.mockReset());

describe("ensurePlatformResearchDefaults", () => {
  it("grants the platform credential and the standard policy when missing", async () => {
    creds.ensurePlatformDataForSeoCredential.mockResolvedValue("cred-1");
    const t = tx();
    expect(await ensurePlatformResearchDefaults(t as never, { projectId: "p1", siteId: "s1" })).toEqual({
      grantCreated: true,
      policyCreated: true,
    });
    expect(t.projectApiKeyGrant.create).toHaveBeenCalledWith({
      data: { projectId: "p1", providerCredentialId: "cred-1", provider: "dataforseo", status: "ACTIVE" },
    });
    expect(t.seoResearchPolicy.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ projectId: "p1", siteId: "s1", packageVersion: "standard-v1" }),
    });
  });

  it("never changes an existing grant or policy", async () => {
    const t = tx({ grant: true, policy: true });
    expect(await ensurePlatformResearchDefaults(t as never, { projectId: "p1", siteId: "s1" })).toEqual({
      grantCreated: false,
      policyCreated: false,
    });
    expect(t.projectApiKeyGrant.create).not.toHaveBeenCalled();
    expect(t.seoResearchPolicy.create).not.toHaveBeenCalled();
    expect(creds.ensurePlatformDataForSeoCredential).not.toHaveBeenCalled();
  });

  it("grants nothing when the platform has no DataForSEO credential, and skips the policy without a site", async () => {
    creds.ensurePlatformDataForSeoCredential.mockResolvedValue(null);
    const t = tx();
    expect(await ensurePlatformResearchDefaults(t as never, { projectId: "p1" })).toEqual({ grantCreated: false, policyCreated: false });
    expect(t.seoResearchPolicy.findUnique).not.toHaveBeenCalled();
  });
});
