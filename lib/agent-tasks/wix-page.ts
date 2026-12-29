import { JobKind, type Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { claimPage, type PageClaim, type PageReviewVersion } from "@/lib/agent-tasks/wix-page-approval";
import { markerFor } from "@/lib/agent-tasks/wix-page-prompt";
import { markOpportunityTaskDelivered } from "@/lib/agent-tasks/opportunity-task";
import { commitAndPushFiles } from "@/lib/agent-tasks/code-sync";
import { assertNegotiatedWixBridgeOperations, disableBridgeEmbed, publishBridgeSite, readBridgeEmbed } from "@/lib/bridge/client";
import { preparePageSeo, verifyPageSeo } from "@/lib/delivery/page-seo";
import { checkLiveEmbed, deliverWixPageHtml, probeWixRoute } from "@/lib/delivery/wix-page";
import { applyNavigationEdit } from "@/lib/delivery/wix-navigation";
import {
  checkComponentPlacement, deliverWixPageComponent, publishDeliveredPages,
  type WixPagePublishTarget,
} from "@/lib/delivery/wix-early-packet";
import { enqueueJob } from "@/lib/jobs/queue";
import { recordVerifiedPublication, ResearchServiceError } from "@/lib/research/service";

export { createWixPageTaskForAction, runWixPageTask, type WixPageTaskInput } from "./wix-page-preparation";

const MAX_PROBES = 96;
type Output = Record<string, unknown>;
type Component = PageClaim["approval"]["components"][number];
type Packet = Component["packets"][number];
type Staged = Pick<PageClaim["approval"], "components" | "navigationPackets">;

function record(value: unknown): Output {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Output : {};
}

function problem(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
}

function resultData(output: Output, stage: string) {
  return {
    ...output,
    progress: { ...record(output.progress), stage, updatedAt: new Date().toISOString() },
  } as Prisma.InputJsonObject;
}

async function waitForTarget(
  page: PageClaim, output: Output, missing: Array<{ route: string; url: string; httpStatus?: number | null; tag?: string }>,
  staged: Staged = page.approval,
) {
  const { task, approval } = page;
  const attempts = approval.attempts + (page.approving ? 0 : 1);
  const parked = attempts >= MAX_PROBES;
  const placement = Boolean(missing[0].tag);
  output[placement ? "awaitingPlacement" : "awaitingTarget"] = {
    variants: missing, attempts, parked, checkedAt: new Date().toISOString(),
  };
  await page.beforeWrite();
  await db.$transaction(async (tx) => {
    const saved = await tx.agentTask.updateMany({
      where: page.where,
      data: {
        status: "AWAITING_TARGET", pageApproval: { ...approval, attempts, components: staged.components, navigationPackets: staged.navigationPackets },
        result: resultData(output, placement ? "Waiting for element placement" : "Waiting for the pages"),
      },
    });
    if (saved.count !== 1) throw new ResearchServiceError("The page claim changed while waiting", 409);
    if (!parked) await enqueueJob({
      projectId: page.action.projectId, siteId: task.siteId, kind: JobKind.WIX_DELIVERY,
      payload: { agentTaskId: task.id, claimId: approval.claimId },
      idempotencyKey: `wix-delivery:${task.id}:${approval.claimId}`, maxAttempts: 1, delaySeconds: 15 * 60,
    }, tx);
  });
  return { status: "awaiting_target" as const, parked, route: missing[0].route, url: missing[0].url, httpStatus: missing[0].httpStatus };
}

/** All source and packet writes precede SEO. The last write is the site publish. */
export async function finalizeDeliveredPage(
  input: Parameters<typeof preparePageSeo>[0] & { beforeWrite: () => Promise<void> },
  pages: WixPagePublishTarget[],
) {
  const prepared = await preparePageSeo(input);
  if (prepared.result.status === "failed") {
    return { publish: null, seo: prepared.result, error: prepared.result.error ?? "Page SEO could not be prepared" };
  }
  await input.beforeWrite();
  const publish = await publishDeliveredPages({ alias: input.alias, pages, seo: null, beforeWrite: input.beforeWrite });
  if (publish.status !== "verified") {
    const error = publish.status === "pending"
      ? "Publication non confirmée : la page sert encore l’ancienne version."
      : publish.error ?? "Wix did not confirm publication";
    return { publish, seo: prepared.result, error };
  }
  try {
    const seo = await verifyPageSeo(input, prepared);
    return { publish, seo, error: seo.status === "failed" ? seo.error ?? "Live SEO could not be verified" : null };
  } catch (error) {
    return { publish, seo: null, error: problem(error) };
  }
}

function seoInput(page: PageClaim) {
  const { site, variants, config, beforeWrite } = page;
  const primary = variants.find((variant) => variant.isDefault) ?? variants[0];
  return {
    alias: config.bridgeAlias, siteName: site.domain, route: primary.route,
    url: primary.url, html: primary.html, language: site.siteProfile?.language ?? "en",
    skipLiveCheck: true, beforeWrite,
  };
}

function checkedPackets(packets: Array<Packet & { readback: string }>): Packet[] {
  if (!packets.length || packets.some((item) =>
    item.readback !== "match" || !item.id || !/^[a-f0-9]{64}$/.test(item.htmlSha256))) {
    throw new ResearchServiceError("The saved Wix packets do not match the approved delivery", 502);
  }
  return packets.map(({ id, htmlSha256 }) => ({ id, htmlSha256 }));
}

async function verifyStagedPackets(page: PageClaim, staged: Staged) {
  const packets = [...staged.components.flatMap((component) => component.packets), ...staged.navigationPackets];
  for (const { id, htmlSha256 } of packets) {
    const saved = await readBridgeEmbed(page.config.bridgeAlias, id) as { embed?: { htmlSha256?: string } };
    if (saved.embed?.htmlSha256 !== htmlSha256) {
      throw new ResearchServiceError("A saved Wix packet changed after staging. Review the page again.", 409);
    }
  }
  await page.beforeWrite();
}

async function stageComponents(page: PageClaim, output: Output, repoPath: string) {
  const { task, variants, beforeWrite } = page;
  const components: Component[] = [];
  const receipts: Output[] = [];
  const files: string[] = [];
  let navigationPackets: Packet[] = [];
  const missing = [];
  output.delivery = { mode: "component", variants: receipts };
  for (const variant of variants) {
    const { html, ...target } = variant;
    const receipt = await deliverWixPageComponent({
      siteId: task.siteId, route: variant.route, html, taskId: task.id,
      localeCode: variant.isDefault ? null : variant.code, query: variant.query,
      excludeQuery: variant.excludeQuery, alternateRoute: variant.alternateRoute, beforeWrite,
    });
    receipts.push({ ...receipt, ...target });
    if (!receipt.sourcePath) throw new ResearchServiceError("The component source was not saved", 502);
    files.push(receipt.sourcePath);
    components.push({ tag: receipt.tag, packetKey: receipt.packetKey, packets: checkedPackets(receipt.packets) });
    if (receipt.placement !== "found") missing.push({ ...target, tag: receipt.tag });
  }
  output.navigation = null;
  if (page.navigation !== null) {
    const navigation = await applyNavigationEdit(task.siteId, page.navigation, beforeWrite);
    output.navigation = navigation;
    if (navigation.status !== "applied" || !navigation.target) {
      throw new ResearchServiceError(navigation.reason ?? "The approved navigation edit was not applied", 502);
    }
    navigationPackets = checkedPackets(navigation.packets);
    files.push(navigation.target);
  }
  const sync = await commitAndPushFiles(repoPath, files, `CrawlSEO: ${task.title}`, beforeWrite);
  output.codeSync = sync;
  if (!["pushed", "nothing"].includes(sync.status) || !sync.commitSha || sync.files.length !== files.length) {
    throw new ResearchServiceError(sync.reason ?? "The reviewed source files were not synchronized", 502);
  }
  return { staged: { components, navigationPackets }, missing };
}

async function checkPlacements(page: PageClaim, components: Component[]) {
  const missing = [];
  for (const [index, variant] of page.variants.entries()) {
    const { tag } = components[index];
    if (await checkComponentPlacement(variant.url, tag) !== "found") {
      missing.push({ tag, route: variant.route, url: variant.url });
    }
  }
  return missing;
}

async function publishComponents(page: PageClaim, output: Output, repoPath: string) {
  const { task, variants, approval, beforeWrite } = page;
  // A parked delivery has already written and checked its packets. The job
  // inherits the keys from the claim, never from the display receipt.
  const resumed = approval.components.length > 0;
  const { staged, missing } = resumed
    ? { staged: approval, missing: await checkPlacements(page, approval.components) }
    : await stageComponents(page, output, repoPath);
  if (missing.length) return waitForTarget(page, output, missing, staged);
  const { components } = staged;
  const verify = () => verifyStagedPackets(page, staged);
  if (resumed) {
    await verify();
    for (const route of new Set(variants.map((variant) => variant.route))) {
      const old = await db.deliveryTarget.findUnique({
        where: { siteId_key: { siteId: task.siteId, key: `page:${route}` } }, select: { snippetId: true },
      });
      if (old?.snippetId) {
        await beforeWrite();
        await disableBridgeEmbed(page.config.bridgeAlias, old.snippetId, true);
      }
    }
  }
  const pages = variants.map((variant, index) => ({
    url: variant.url, packetKey: components[index].packetKey, isDefault: variant.isDefault,
  })).sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  const finalized = await finalizeDeliveredPage({ ...seoInput(page), beforeWrite: verify }, pages);
  output.delivery = { ...record(output.delivery), publish: finalized.publish, seo: finalized.seo };
  if (finalized.error || finalized.publish?.status !== "verified") {
    throw new ResearchServiceError(finalized.error ?? "Unverified Wix publication", 502);
  }
  const absent = await checkPlacements(page, components);
  if (absent.length) return waitForTarget(page, output, absent, staged);
  return { status: "verified" as const, url: pages[0].url, externalId: pages[0].packetKey, platform: "wix_component" };
}

async function publishEmbed(page: PageClaim, output: Output) {
  const { task, beforeWrite } = page;
  const input = seoInput(page);
  const marker = markerFor(task.id);
  await assertNegotiatedWixBridgeOperations(input.alias, ["publish_site"]);
  const embed = await deliverWixPageHtml({
    siteId: task.siteId, route: input.route, html: input.html, marker, taskId: task.id, beforeWrite,
  });
  const receipt: Output = { ...embed, mode: "embed", live: null };
  output.delivery = receipt;
  if (embed.readback !== "match" || embed.url !== input.url) {
    throw new ResearchServiceError("The Wix embed or destination does not match the reviewed page", 502);
  }
  const prepared = await preparePageSeo(input);
  receipt.seo = prepared.result;
  if (prepared.result.status === "failed") throw new ResearchServiceError(prepared.result.error ?? "Page SEO failed", 502);
  await beforeWrite();
  const publish = await publishBridgeSite(input.alias, true);
  receipt.publish = publish;
  if (publish.status !== "ok" || publish.published !== true) throw new ResearchServiceError("Wix did not confirm publication", 502);
  const live = await checkLiveEmbed(input.url, marker);
  receipt.live = live;
  const seo = await verifyPageSeo(input, prepared);
  receipt.seo = seo;
  if (live.httpStatus !== 200 || live.marker !== "found" || seo.status === "failed") {
    throw new ResearchServiceError(seo.error ?? "The published Wix embed could not be verified", 502);
  }
  return { status: "verified" as const, url: input.url, externalId: embed.snippetId, platform: "wix_embed" };
}

async function deliver(page: PageClaim) {
  const { task, approval, action } = page;
  const output: Output = {
    ...record(task.result), awaitingTarget: null, awaitingPlacement: null, deliveryError: null, liveVerified: false,
  };
  if (!approval.components.length) output.delivery = null;
  try {
    const missing = [];
    for (const { code, route, url } of page.variants) {
      const httpStatus = await probeWixRoute(url);
      if (httpStatus !== 200) missing.push({ code, route, url, httpStatus });
    }
    if (missing.length) return await waitForTarget(page, output, missing);
    await page.beforeWrite();
    const receipt = page.config.repoPath
      ? await publishComponents(page, output, page.config.repoPath)
      : await publishEmbed(page, output);
    if (receipt.status === "awaiting_target") return receipt;

    // A subsequent revision can block lifecycle reconciliation. Retain the
    // external fact on the original task before attempting that transition.
    output.liveVerified = true;
    const result = resultData(output, "Published");
    const saved = await db.agentTask.updateMany({
      where: page.where,
      data: {
        status: "PUBLISHED", result, publishedUrl: receipt.url, errorCode: null, completedAt: new Date(),
        bridgeReceiptId: receipt.externalId,
      },
    });
    await db.delivery.create({
      data: {
        actionId: action.id, draftId: task.draftId, platform: receipt.platform, externalId: receipt.externalId,
        status: "PUBLISHED", verifiedAt: new Date(),
        payload: {
          url: receipt.url, taskId: task.id, revision: action.revision, pageDigest: approval.pageDigest,
          confirmedBy: approval.confirmedBy, ...record(output.delivery),
        } as Prisma.InputJsonObject,
      },
    }).catch((error) => console.error("Wix delivery receipt storage failed:", error));
    if (saved.count !== 1) throw new ResearchServiceError("Published page belongs to a superseded claim", 409);
    const recorded = await recordVerifiedPublication(action, receipt.url, approval.confirmedBy).catch((error) => {
      console.error("Wix page lifecycle reconciliation failed:", error);
      return false;
    });
    if (recorded) await markOpportunityTaskDelivered(task.id, approval.confirmedBy)
      .catch((error) => console.error("Wix page funnel reconciliation failed:", error));
    return { status: "published" as const, recorded, task: await db.agentTask.findUnique({ where: { id: task.id } }) };
  } catch (error) {
    const message = problem(error);
    output.deliveryError = message;
    await db.agentTask.updateMany({
      where: page.where, data: { status: "FAILED", result: resultData(output, "Delivery failed"), errorCode: message.slice(0, 120) },
    });
    if (error instanceof ResearchServiceError && error.status === 409) throw error;
    return { status: "failed" as const, error: message };
  }
}

export async function approveAndDeliverWixPage(taskId: string, confirmedBy: string, version: PageReviewVersion) {
  const page = await claimPage(taskId, { confirmedBy, version });
  if (!page) throw new ResearchServiceError("Page approval could not be claimed", 409);
  return deliver(page);
}

export async function resumeWixPageDelivery(taskId: string, siteId?: string, claimId?: string) {
  const page = await claimPage(taskId, { siteId, claimId });
  if (!page) return { status: "skipped" as const };
  return deliver(page);
}
