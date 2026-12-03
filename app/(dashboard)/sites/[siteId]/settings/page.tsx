import { getUserIdFromCookies } from "@/lib/session-helper";
import { canAccessSite } from "@/lib/site/access";
import { db } from "@/lib/db";
import { redirect } from "next/navigation";
import { PageHeader } from "@/components/ui/page-header";
import { DeleteSiteButton } from "@/components/sites/delete-site-button";
import { ApiKeysSection } from "@/components/settings/api-keys-section";
import { getResearchConfig } from "@/lib/research/policy";
import { OperationsConfigForm } from "@/components/settings/operations-config-form";
import { getSiteDeliveryConfig } from "@/lib/site-delivery/config";
import { DeliveryConfigForm } from "@/components/settings/delivery-config-form";
import { DesignProfileForm } from "@/components/settings/design-profile-form";
import { BrandProfileForm } from "@/components/settings/brand-profile-form";
import { LocaleConfigForm } from "@/components/settings/locale-config-form";
import { getSiteLocales } from "@/lib/site-locales";
import { getStoredDesignProfile } from "@/lib/design/profile";
import { readSiteBrand } from "@/lib/site/brand";

interface Props {
  params: Promise<{ siteId: string }>;
}

export default async function SettingsPage({ params }: Props) {
  const userId = await getUserIdFromCookies();
  const { siteId } = await params;
  if (!userId) redirect("/login");

  const site = await db.site.findUnique({
    where: { id: siteId },
    select: {
      userId: true,
      projectId: true,
      domain: true,
      gscProperty: true,
      createdAt: true,
      _count: {
        select: {
          keywords: true,
          pages: true,
          crawls: true,
          vitals: true,
          alerts: true,
          savedKeywords: true,
        },
      },
    },
  });
  if (!site || !canAccessSite(userId, site)) redirect("/sites");

  // Check API key status
  const [apiKeys, platformGrant, operations, deliveryConfig, designProfile, locales, brandRecord] = await Promise.all([
    db.apiKey.findMany({
      select: { provider: true, updatedAt: true },
      orderBy: { updatedAt: "desc" },
    }),
    site.projectId
      ? db.projectApiKeyGrant.findFirst({
          where: {
            projectId: site.projectId,
            provider: "dataforseo",
            status: "ACTIVE",
            providerCredentialId: { not: null },
          },
          select: {
            providerCredential: { select: { status: true, updatedAt: true } },
          },
        })
      : Promise.resolve(null),
    getResearchConfig(siteId),
    getSiteDeliveryConfig(siteId),
    getStoredDesignProfile(siteId),
    getSiteLocales(siteId),
    readSiteBrand(db, siteId),
  ]);
  const apiKeyStatus: Record<string, { connected: boolean; managed?: boolean; updatedAt?: string }> = {
    dataforseo: { connected: false },
  };
  for (const key of apiKeys) {
    apiKeyStatus[key.provider] = {
      connected: true,
      updatedAt: key.updatedAt.toISOString(),
    };
  }
  if (platformGrant?.providerCredential?.status === "ACTIVE") {
    apiKeyStatus.dataforseo = {
      connected: true,
      managed: true,
      updatedAt: platformGrant.providerCredential.updatedAt.toISOString(),
    };
  }

  return (
    <div>
      <PageHeader
        eyebrow={site.domain}
        title="Settings"
        description="Site configuration and data management"
      />

      <div className="space-y-6">
        {/* Site info */}
        <div className="panel p-5">
          <h3 className="font-heading text-lg font-semibold text-foreground">
            Site details
          </h3>
          <dl className="mt-4 space-y-3 text-sm">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Domain</dt>
              <dd className="font-medium text-foreground">{site.domain}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">GSC Property</dt>
              <dd className="font-medium text-foreground">
                {site.gscProperty || "Not connected"}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Added</dt>
              <dd className="font-medium text-foreground">
                {new Date(site.createdAt).toLocaleDateString(undefined, {
                  year: "numeric",
                  month: "long",
                  day: "numeric",
                })}
              </dd>
            </div>
          </dl>
        </div>

        {/* External API Keys */}
        <OperationsConfigForm siteId={siteId} initial={{ cadence: operations.cadence, enabled: operations.enabled, monthlyBudget: operations.monthlyBudget, autoDraft: operations.autoDraft, autoAgent: operations.autoAgent, revision: operations.policy?.revision ?? 0 }} />
        <DeliveryConfigForm
          siteId={siteId}
          initial={{
            bridgeAlias: deliveryConfig?.bridgeAlias ?? "",
            repoPath: deliveryConfig?.repoPath ?? "",
            adapters: Array.isArray(deliveryConfig?.adapters)
              ? deliveryConfig.adapters.filter((adapter): adapter is "wix_embed" | "wix_blog" | "manual" =>
                  adapter === "wix_embed" || adapter === "wix_blog" || adapter === "manual")
              : ["wix_embed", "wix_blog"],
            enabled: deliveryConfig?.enabled ?? true,
          }}
        />
        <BrandProfileForm siteId={siteId} initial={brandRecord?.brand ?? null} />
        <DesignProfileForm siteId={siteId} initial={designProfile} />
        <LocaleConfigForm siteId={siteId} initial={locales} />
        <ApiKeysSection initialStatus={apiKeyStatus} />

        {/* Data summary */}
        <div className="panel p-5">
          <h3 className="font-heading text-lg font-semibold text-foreground">
            Stored data
          </h3>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
            <DataStat label="Keyword records" value={site._count.keywords} />
            <DataStat label="Page records" value={site._count.pages} />
            <DataStat label="Crawls" value={site._count.crawls} />
            <DataStat label="Vitals reports" value={site._count.vitals} />
            <DataStat label="Alert rules" value={site._count.alerts} />
            <DataStat label="Saved keywords" value={site._count.savedKeywords} />
          </div>
        </div>

        {/* Danger zone */}
        <div className="panel border-danger/30 p-5">
          <h3 className="font-heading text-lg font-semibold text-danger">
            Danger zone
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            Permanently delete this site and all associated data. This action
            cannot be undone.
          </p>
          <div className="mt-4">
            <DeleteSiteButton siteId={siteId} domain={site.domain} />
          </div>
        </div>
      </div>
    </div>
  );
}

function DataStat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border/50 bg-panel/80 px-3 py-2.5">
      <p className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        {label}
      </p>
      <p className="mt-1 font-data text-lg font-semibold text-foreground">
        {value.toLocaleString()}
      </p>
    </div>
  );
}
