import { createHash, randomUUID } from "node:crypto";
import type { ResearchActionStatus } from "@prisma/client";
import { recordVerifiedPublication } from "@/lib/research/service";
import { db } from "@/lib/db";
import { recordDraftCoverage } from "@/lib/research/question-coverage";
import { findUnsplashCover, importImageAsset, importUnsplashCover, type UnsplashCover } from "@/lib/delivery/unsplash";
import { resolveSiteContext } from "@/lib/site/context";
import { taskTarget } from "@/lib/opportunities/decision-view";
import { draftMatchesAction } from "@/lib/research/local-preparation";
import { resolveSiteAuthority } from "@/lib/research/execution-authority";

const API_BASE = "https://www.wixapis.com";

export class WixBlogDeliveryError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "WixBlogDeliveryError";
  }
}

export type WixBlogArticlePublicationGuard = {
  taskId: string;
  siteId: string;
  projectId: string;
  actionId: string;
  actionRevision: number;
  actionStatus: ResearchActionStatus;
  targetUrl: string | null;
  draftId: string;
  taskUpdatedAt: Date;
};

async function assertArticlePublicationGuard(guard?: WixBlogArticlePublicationGuard): Promise<void> {
  if (!guard) return;
  const task = await db.agentTask.findUnique({
    where: { id: guard.taskId },
    select: {
      id: true,
      status: true,
      siteId: true,
      actionId: true,
      actionRevision: true,
      draftId: true,
      updatedAt: true,
      site: { select: { id: true, projectId: true, retiredAt: true } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, status: true, targetUrl: true } },
      draft: { select: { id: true, siteId: true, actionId: true } },
    },
  });
  if (!task || task.status !== "PUBLISHING" || task.updatedAt.getTime() !== guard.taskUpdatedAt.getTime() ||
      task.siteId !== guard.siteId || task.actionId !== guard.actionId ||
      task.actionRevision !== guard.actionRevision || task.draftId !== guard.draftId ||
      task.site?.id !== guard.siteId || task.site.projectId !== guard.projectId || task.site.retiredAt !== null ||
      task.action?.id !== guard.actionId || task.action.siteId !== guard.siteId ||
      task.action.projectId !== guard.projectId || task.action.revision !== guard.actionRevision ||
      task.action.status !== guard.actionStatus || task.action.targetUrl !== guard.targetUrl ||
      task.draft?.id !== guard.draftId || task.draft.siteId !== guard.siteId ||
      task.draft.actionId !== guard.actionId) {
    throw new WixBlogDeliveryError("The claimed article task or action changed before Wix delivery", 409);
  }
  await assertWixBlogExecutor(guard.siteId);
}

async function assertWixBlogExecutor(siteId: string): Promise<void> {
  const site = await db.site.findUnique({
    where: { id: siteId, retiredAt: null },
    select: {
      id: true,
      projectId: true,
      domain: true,
      retiredAt: true,
      connectorBinding: { select: { executor: true, status: true } },
      connectorContext: { select: { capabilities: true } },
    },
  });
  if (!site?.projectId || site.retiredAt !== null) {
    throw new WixBlogDeliveryError("The active Wix Blog site or project no longer exists", 409);
  }
  const binding = site.connectorBinding;
  // Legacy sites without a connector binding keep their existing Wix owner
  // flow. Once a binding exists, Wix delivery belongs only to the CrawlSEO
  // adapter; weareheadless and unsupported/transferring bindings must not be
  // bypassed through the legacy Wix routes.
  if (binding && (binding.status !== "ACTIVE" || binding.executor !== "crawlseo-agent")) {
    throw new WixBlogDeliveryError("The active execution connector does not own Wix Blog delivery for this site", 409);
  }
  if ((await resolveSiteAuthority(site)).managed) {
    throw new WixBlogDeliveryError("A same-domain site has transferred Wix Blog execution to another connector", 409);
  }
}

function wixCandidateHash(draft: {
  id: string; siteId: string; actionId: string | null; title: string; slug: string;
  metaTitle: string; metaDescription: string; excerpt: string; markdown: string;
  assets?: unknown;
  action: { id: string; revision: number; targetUrl: string | null } | null;
}) {
  return createHash("sha256").update(JSON.stringify({
    id: draft.id, siteId: draft.siteId, actionId: draft.actionId,
    title: draft.title, slug: draft.slug, metaTitle: draft.metaTitle,
    metaDescription: draft.metaDescription, excerpt: draft.excerpt,
    markdown: draft.markdown,
    assets: draft.assets ?? null,
    action: draft.action && { id: draft.action.id, revision: draft.action.revision, targetUrl: draft.action.targetUrl },
  })).digest("hex");
}

function assertDraftMatchesAction(
  draft: { siteId: string; actionId: string | null; brief: unknown },
  action: { id: string; siteId: string; revision: number },
) {
  if (!draftMatchesAction(draft, action)) {
    throw new WixBlogDeliveryError("The draft does not match the current action revision and site", 409);
  }
}

export async function approveWixBlogUpdateForDraft(
  contentDraftId: string,
  userId: string,
  expectedDraftUpdatedAt?: Date,
  guard?: WixBlogArticlePublicationGuard,
) {
  const draft = await db.contentDraft.findUnique({
    where: {
      id: contentDraftId,
      site: { retiredAt: null },
      action: { is: { site: { retiredAt: null } } },
    },
    include: {
      site: { select: { id: true, projectId: true, retiredAt: true } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, targetUrl: true, status: true } },
    },
  });
  if (!draft?.action) throw new WixBlogDeliveryError("A linked ResearchAction is required", 404);
  assertDraftMatchesAction(draft, draft.action);
  assertDraftSiteAndActionSite(draft);
  if (expectedDraftUpdatedAt && draft.updatedAt.getTime() !== expectedDraftUpdatedAt.getTime()) {
    throw new WixBlogDeliveryError("The article draft changed after owner review; review it again", 409);
  }
  await assertArticlePublicationGuard(guard);
  await assertWixBlogExecutor(draft.siteId);
  // A new article has no post URL yet: the slug comes from the draft and the
  // post is created on delivery. An update still targets an existing post.
  const hash = wixCandidateHash(draft);
  await assertCurrentDraftSnapshot(contentDraftId, draft);
  await assertArticlePublicationGuard(guard);
  await assertWixBlogExecutor(draft.siteId);
  const saved = await db.contentDraft.updateMany({
    where: {
      id: draft.id,
      siteId: draft.siteId,
      updatedAt: draft.updatedAt,
      site: { retiredAt: null },
      action: {
        is: {
          id: draft.action.id,
          siteId: draft.siteId,
          projectId: draft.action.projectId,
          revision: draft.action.revision,
          targetUrl: draft.action.targetUrl,
          status: draft.action.status,
          site: { retiredAt: null },
        },
      },
    },
    data: {
      wixApprovalHash: hash,
      wixApprovedBy: userId,
      wixApprovedAt: new Date(),
      wixApprovedRevision: draft.action.revision,
    },
  });
  if (saved.count !== 1) throw new WixBlogDeliveryError("The candidate changed during approval; review it again", 409);
  // Wix is currently the only owner-approval transition for ContentDraft; the
  // coverage service itself is provider-neutral and records the reviewed draft.
  await recordDraftCoverage(contentDraftId);
  return { draftId: draft.id, candidateHash: hash, actionRevision: draft.action.revision };
}

function assertDraftSiteAndActionSite(draft: {
  siteId: string;
  site: { id: string; projectId: string | null; retiredAt: Date | null };
  action: { siteId: string; projectId: string | null } | null;
}) {
  if (draft.site.id !== draft.siteId || !draft.site.projectId || draft.site.retiredAt !== null ||
      !draft.action || draft.action.siteId !== draft.siteId || draft.action.projectId !== draft.site.projectId) {
    throw new WixBlogDeliveryError("The draft site is inactive or does not match its action", 409);
  }
}

async function assertCurrentDraftSnapshot(contentDraftId: string, expected: {
  id: string;
  siteId: string;
  actionId: string | null;
  updatedAt: Date;
  brief: unknown;
  site: { id: string; projectId: string | null; retiredAt: Date | null };
  action: { id: string; siteId: string; projectId: string | null; revision: number; targetUrl: string | null; status: ResearchActionStatus } | null;
}) {
  const current = await db.contentDraft.findUnique({
    where: { id: contentDraftId, site: { retiredAt: null }, action: { is: { site: { retiredAt: null } } } },
    include: {
      site: { select: { id: true, projectId: true, retiredAt: true } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, targetUrl: true, status: true } },
    },
  });
  if (!expected.action || !current?.action || current.id !== expected.id || current.siteId !== expected.siteId
      || current.actionId !== expected.actionId || current.updatedAt.getTime() !== expected.updatedAt.getTime()
      || current.action.id !== expected.action.id || current.action.siteId !== expected.action.siteId
      || current.action.projectId !== expected.action.projectId || current.site.projectId !== expected.site.projectId
      || current.action.revision !== expected.action.revision || current.action.targetUrl !== expected.action.targetUrl
      || current.action.status !== expected.action.status || current.site.id !== expected.site.id
      || current.site.retiredAt !== null || current.site.id !== current.siteId) {
    throw new WixBlogDeliveryError("The draft or action changed before Wix delivery", 409);
  }
  assertDraftMatchesAction(current, current.action);
  return current;
}

type WixConfig = {
  apiKey: string;
  siteId: string;
  alias: string;
  language: string;
  authorNickname: string;
  categoryLabel: string;
  hashtags: string[];
};

export async function configForSite(siteId: string): Promise<WixConfig | null> {
  const delivery = await db.siteDeliveryConfig.findUnique({
    where: { siteId },
    select: { bridgeAlias: true },
  });
  const alias = delivery?.bridgeAlias?.trim() ?? "";
  const prefix = alias ? `WIX_BLOG_${alias.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}` : "";
  const legacySusi = alias === "susimacdonald";
  const apiKey = (process.env.WIX_BLOG_API_KEY || process.env.WIX_API_KEY || "").trim();
  const wixSiteId = (prefix ? process.env[`${prefix}_SITE_ID`] : "")
    || (legacySusi ? process.env.WIX_BLOG_SITE_ID || process.env.WIX_SITE_ID : "")
    || (!alias ? process.env.WIX_BLOG_SITE_ID || process.env.WIX_SITE_ID : "")
    || "";
  if (!apiKey || !wixSiteId.trim()) return null;

  const hashtags = (process.env[`${prefix}_HASHTAGS`]
    || (legacySusi ? "RivieraMaya,RealEstate" : ""))
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);

  return {
    apiKey,
    siteId: wixSiteId.trim(),
    alias,
    language: (prefix ? process.env[`${prefix}_LANGUAGE`] : "")?.trim() || "en",
    authorNickname: (prefix ? process.env[`${prefix}_AUTHOR_NICKNAME`] : "")?.trim()
      || (legacySusi ? "Susi MacDonald" : ""),
    categoryLabel: (prefix ? process.env[`${prefix}_CATEGORY_LABEL`] : "")?.trim()
      || (legacySusi ? "Real Estate Market Updates" : ""),
    hashtags,
  };
}

async function wixRequest<T>(
  cfg: WixConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: cfg.apiKey,
      "wix-site-id": cfg.siteId,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new WixBlogDeliveryError(
      `Wix Blog API returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`,
      502,
    );
  }
  return response.json() as Promise<T>;
}

function textNode(value: string, decorations: unknown[] = []) {
  return {
    type: "TEXT",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    nodes: [],
    textData: { text: value, decorations },
  };
}

/** A site domain from the database, as the base of its own absolute links. */
export function siteBaseUrl(domain: string): string {
  const value = (domain || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function absoluteUrl(url: string, base: string): string {
  // A brief names internal paths ("/devis"); Wix stores a link as written, so a
  // relative one would resolve under /post/ and 404. External links are already
  // absolute and pass through.
  if (!base || !url.startsWith("/") || url.startsWith("//")) return url;
  return `${base.replace(/\/+$/, "")}${url}`;
}

function inlineNodes(value: string, base = ""): unknown[] {
  const nodes: unknown[] = [];
  // Bold and links are the inline forms the writer emits. Everything else
  // stays literal rather than being silently dropped.
  const pattern = /\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let cursor = 0;
  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) nodes.push(textNode(value.slice(cursor, index)));
    if (match[1]?.trim()) {
      nodes.push(textNode(match[1].trim(), [{ type: "BOLD", fontWeightValue: 700 }]));
    } else if (match[2]?.trim() && match[3]) {
      nodes.push(textNode(match[2].trim(), [{
        type: "LINK",
        linkData: { link: { url: absoluteUrl(match[3], base), target: "BLANK", rel: { noreferrer: true } } },
      }]));
    }
    cursor = index + match[0].length;
  }
  if (cursor < value.length) nodes.push(textNode(value.slice(cursor)));
  return nodes.length > 0 ? nodes : [textNode(value)];
}

function imageNode(image: { mediaId: string; url: string; altText: string; width: number; height: number }) {
  // Wix stores an image by media id under `image.src`, with no url or link.
  // A node with the wrong shape is dropped silently on save, so this must
  // match a real post's Ricos document.
  return {
    type: "IMAGE",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    nodes: [],
    imageData: {
      containerData: { width: { size: "CONTENT" }, alignment: "CENTER", textWrap: true },
      image: {
        src: { id: image.mediaId },
        width: image.width,
        height: image.height,
      },
      altText: image.altText,
      caption: "",
    },
  };
}

function creditParagraph(value: string, url: string) {
  return {
    type: "PARAGRAPH",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    style: { paddingBottom: "18px" },
    nodes: [{
      type: "TEXT",
      id: randomUUID().replace(/-/g, "").slice(0, 10),
      nodes: [],
      textData: {
        text: value,
        decorations: url
          ? [{ type: "LINK", linkData: { link: { url, target: "BLANK", rel: { noreferrer: true } } } }]
          : [],
      },
    }],
    paragraphData: { textStyle: { textAlignment: "AUTO" } },
  };
}

function paragraph(value: string, base = "") {
  return {
    type: "PARAGRAPH",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    style: { paddingBottom: "18px" },
    nodes: inlineNodes(value, base),
    paragraphData: { textStyle: { textAlignment: "AUTO" } },
  };
}

function heading(value: string, level: number) {
  return {
    type: "HEADING",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    style: { paddingTop: "24px", paddingBottom: "8px" },
    nodes: [textNode(value, [{ type: "BOLD", fontWeightValue: 700 }])],
    headingData: { level: Math.max(1, Math.min(6, level)), textStyle: { textAlignment: "AUTO" } },
  };
}

export function countRicosImages(nodes: unknown[]): number {
  return nodes.filter((node) => Boolean(node) && !Array.isArray(node)
    && (node as Record<string, unknown>).type === "IMAGE").length;
}

export function markdownToRicos(
  markdown: string,
  title: string,
  images: Map<string, ImportedInlineImage> = new Map(),
  baseUrl = "",
): { documentStyle: object; nodes: unknown[] } {
  const nodes: unknown[] = [];
  let list: string[] = [];

  function flushList() {
    if (list.length === 0) return;
    nodes.push({
      type: "BULLETED_LIST",
      id: randomUUID().replace(/-/g, "").slice(0, 10),
      style: { paddingBottom: "18px" },
      nodes: list.map((item) => ({
        type: "LIST_ITEM",
        id: randomUUID().replace(/-/g, "").slice(0, 10),
        style: {},
        listItemData: {},
        nodes: [paragraph(item, baseUrl)],
      })),
      bulletedListData: { indentation: 0, offset: 0 },
    });
    list = [];
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let firstHeadingSkipped = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      list.push(line.replace(/^[-*]\s+/, ""));
      continue;
    }
    flushList();
    const imageMarker = line.match(/^<!--\s*image:\s*([A-Za-z0-9_-]+)\s*-->$/);
    if (imageMarker) {
      const image = images.get(imageMarker[1]);
      if (image) {
        nodes.push(imageNode(image));
        if (image.credit) nodes.push(creditParagraph(image.credit, image.creditUrl));
      }
      continue;
    }
    if (/^<!--.*-->$/.test(line)) continue;
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const value = headingMatch[2].trim();
      if (!firstHeadingSkipped && level === 1 && value.toLowerCase() === title.trim().toLowerCase()) {
        firstHeadingSkipped = true;
        continue;
      }
      // The post title is the page H1, so a leading body H1 becomes an H2.
      nodes.push(heading(value, level === 1 ? 2 : Math.min(6, Math.max(2, level))));
      continue;
    }
    const cleaned = line
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*\d+\.\s+/, "")
      .replace(/`(.*?)`/g, "$1");
    nodes.push(paragraph(cleaned, baseUrl));
  }
  flushList();
  return { documentStyle: {}, nodes };
}

function seoData(draft: { title: string; metaTitle: string; metaDescription: string; primaryQuery: string }) {
  const keywords = [draft.primaryQuery, draft.metaTitle, draft.title]
    .filter(Boolean)
    .slice(0, 5)
    .map((term, index) => ({ term, isMain: index === 0, origin: "CrawlSEO" }));
  return {
    tags: [
      { type: "title", children: draft.metaTitle || draft.title, custom: false, disabled: false },
      {
        type: "meta",
        props: { name: "description", content: draft.metaDescription },
        children: "",
        custom: false,
        disabled: false,
      },
    ],
    settings: { keywords },
  };
}

async function siteCmsConfig(cfg: WixConfig) {
  let categoryId: string | null = null;
  if (cfg.categoryLabel) {
    const categories = await wixRequest<{ categories?: Array<{ id: string; label?: string; title?: string }> }>(
      cfg, "GET", `/blog/v3/categories?language=${encodeURIComponent(cfg.language)}&paging.limit=100`,
    );
    const category = (categories.categories ?? []).find((item) =>
      (item.label ?? item.title ?? "").toLowerCase() === cfg.categoryLabel.toLowerCase(),
    );
    if (!category?.id) {
      throw new WixBlogDeliveryError(`Wix category '${cfg.categoryLabel}' was not found`, 502);
    }
    categoryId = category.id;
  }

  const tags = await wixRequest<{ tags?: Array<{ id: string; label?: string }> }>(
    cfg, "GET", `/blog/v3/tags?language=${encodeURIComponent(cfg.language)}&paging.limit=100`,
  );
  if (!cfg.authorNickname) {
    throw new WixBlogDeliveryError("Wix Blog author nickname is not configured for this site", 503);
  }
  const members = await wixRequest<{ members?: Array<{ id: string; profile?: { nickname?: string } }> }>(
    cfg, "GET", "/members/v1/members?fieldsets=PUBLIC&paging.limit=100",
  );
  const member = (members.members ?? []).find((item) =>
    (item.profile?.nickname ?? "").toLowerCase() === cfg.authorNickname.toLowerCase(),
  );
  if (!member?.id) {
    throw new WixBlogDeliveryError(`Wix author member '${cfg.authorNickname}' was not found`, 502);
  }

  return { categoryId, tags: tags.tags ?? [], memberId: member.id };
}

async function slugExists(cfg: WixConfig, slug: string) {
  const result = await wixRequest<{ dataItems?: unknown[] }>(cfg, "POST", "/wix-data/v2/items/query", {
    dataCollectionId: "Blog/Posts",
    query: { filter: { slug }, paging: { limit: 1, offset: 0 } },
    publishPluginOptions: { includeDraftItems: true },
  });
  return (result.dataItems?.length ?? 0) > 0;
}

function coverCreditText(cover: UnsplashCover): string {
  return `Cover photo by ${cover.photographer} on Unsplash`;
}

function withCoverCredit(
  rich: { documentStyle: object; nodes: unknown[] },
  credit: { text: string; url: string },
): { documentStyle: object; nodes: unknown[] } {
  const nodes = rich.nodes.filter((node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return true;
    const row = node as Record<string, unknown>;
    if (row.type !== "PARAGRAPH") return true;
    const text = JSON.stringify(row.nodes ?? []);
    return !/Cover photo by .* on Unsplash|Photo by .* on Unsplash/.test(text);
  });
  nodes.push({
    type: "PARAGRAPH",
    id: randomUUID().replace(/-/g, "").slice(0, 10),
    style: { paddingBottom: "18px" },
    nodes: [textNode(credit.text, [
      {
        type: "LINK",
        linkData: { link: { url: credit.url, target: "BLANK", rel: { noreferrer: true } } },
      },
    ])],
    paragraphData: { textStyle: { textAlignment: "AUTO" } },
  });
  return { documentStyle: rich.documentStyle, nodes };
}

/**
 * What the cover searches for.
 *
 * The query the article answers is short and concrete, while a title is a whole
 * sentence; Unsplash matches the sentence badly and returns something unrelated.
 */
type PlannedAsset = {
  id: string;
  role: "cover" | "inline";
  source: string;
  url: string;
  width: number;
  height: number;
  alt: string;
  credit: string;
  creditUrl: string;
  photoId: string;
};

function assetText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function assetNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Images the writer chose, stored on the draft for every connector. */
function plannedAssets(draft: { assets?: unknown }): PlannedAsset[] {
  if (!Array.isArray(draft.assets)) return [];
  const rows: PlannedAsset[] = [];
  for (const row of draft.assets) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const value = row as Record<string, unknown>;
    const url = assetText(value.url);
    if (!url) continue;
    rows.push({
      id: assetText(value.id, `img_${rows.length + 1}`),
      role: value.role === "cover" ? "cover" : "inline",
      source: assetText(value.source, "unsplash"),
      url,
      width: assetNumber(value.width, 1600),
      height: assetNumber(value.height, 1067),
      alt: assetText(value.alt),
      credit: assetText(value.credit),
      creditUrl: assetText(value.credit_url),
      photoId: assetText(value.photo_id),
    });
  }
  return rows;
}

type ImportedInlineImage = {
  mediaId: string;
  url: string;
  altText: string;
  width: number;
  height: number;
  credit: string;
  creditUrl: string;
};

/**
 * Move every inline picture into Wix media before the rich content is built.
 *
 * A picture that cannot be imported is dropped with a warning: a post must
 * still publish without it, and its marker is skipped rather than left as text.
 */
async function prepareInlineImages(
  cfg: WixConfig,
  draft: { slug: string; assets?: unknown },
  beforeMutation: () => Promise<void>,
): Promise<Map<string, ImportedInlineImage>> {
  const images = new Map<string, ImportedInlineImage>();
  for (const asset of plannedAssets(draft)) {
    if (asset.role !== "inline") continue;
    try {
      await beforeMutation();
      const imported = await importImageAsset(
        (method, path, body) => wixRequest(cfg, method, path, body),
        { url: asset.url, altText: asset.alt, width: asset.width, height: asset.height },
        `${draft.slug}-${asset.id}.jpg`,
      );
      images.set(asset.id, {
        ...imported,
        width: asset.width,
        height: asset.height,
        credit: asset.credit,
        creditUrl: asset.creditUrl,
      });
    } catch (error) {
      console.warn(`Wix Blog inline image ${asset.id} was skipped`, error);
    }
  }
  return images;
}

function coverQuery(draft: { title: string; primaryQuery: string }): string {
  return (draft.primaryQuery || draft.title).trim();
}

/**
 * The business's own place, for the image fallback.
 *
 * Resolved by the site context like every other site fact, so the cover path and
 * the research path cannot disagree about where this business is.
 */
async function locationForSite(siteId: string): Promise<string | null> {
  const context = await resolveSiteContext(db, siteId).catch(() => null);
  return context?.location ?? null;
}

/** The cover a delivery used, kept so a post's image is auditable later. */
function coverPayload(cover: UnsplashCover) {
  return {
    photo_id: cover.photoId,
    query: cover.query,
    alt_text: cover.altText,
    photographer: cover.photographer,
    photo_url: cover.photoUrl,
  };
}

async function importCover(
  cfg: WixConfig,
  draft: { title: string; primaryQuery: string; slug: string; siteId: string; assets?: unknown },
  beforeMutation: () => Promise<void>,
) {
  const planned = plannedAssets(draft).find((asset) => asset.role === "cover");
  if (planned) {
    await beforeMutation();
    const imported = await importImageAsset(
      (method, path, body) => wixRequest(cfg, method, path, body),
      { url: planned.url, altText: planned.alt, width: planned.width, height: planned.height },
      `${draft.slug}-cover.jpg`,
    );
    return {
      ...imported,
      credit: { text: planned.credit || "Photo via Unsplash", url: planned.creditUrl },
      cover: {
        photoId: planned.photoId,
        url: imported.url,
        width: planned.width,
        height: planned.height,
        altText: planned.alt,
        photographer: planned.credit,
        photographerUrl: planned.creditUrl,
        photoUrl: planned.creditUrl,
        downloadLocation: "",
        query: planned.url,
      } satisfies UnsplashCover,
    };
  }
  const cover = await findUnsplashCover(coverQuery(draft), {
    location: await locationForSite(draft.siteId),
    siteId: draft.siteId,
  });
  await beforeMutation();
  const imported = await importUnsplashCover(
    (method, path, body) => wixRequest(cfg, method, path, body),
    cover,
    draft.slug,
  );
  return { ...imported, credit: { text: coverCreditText(cover), url: cover.photographerUrl } };
}

export async function createWixBlogDraftForDraft(contentDraftId: string, guard?: WixBlogArticlePublicationGuard) {
  const draft = await db.contentDraft.findUnique({
    where: {
      id: contentDraftId,
      site: { retiredAt: null },
      action: { is: { site: { retiredAt: null } } },
    },
    include: {
      site: { select: { id: true, projectId: true, domain: true, retiredAt: true } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, format: true, primaryQuery: true, status: true, targetUrl: true, evidence: true } },
    },
  });
  if (!draft) throw new WixBlogDeliveryError("Content draft not found", 404);
  await assertWixBlogExecutor(draft.siteId);
  const cfg = await configForSite(draft.siteId);
  if (!cfg) throw new WixBlogDeliveryError("Wix Blog credentials are not configured for this site", 503);
  if (!draft.action || draft.format !== "article") {
    throw new WixBlogDeliveryError("Only article drafts linked to a ResearchAction can be delivered to Wix Blog", 409);
  }
  assertDraftMatchesAction(draft, draft.action);
  assertDraftSiteAndActionSite(draft);
  const assertCreateAuthority = async () => {
    await assertCurrentDraftSnapshot(contentDraftId, draft);
    await assertArticlePublicationGuard(guard);
    await assertWixBlogExecutor(draft.siteId);
    await assertArticlePublicationGuard(guard);
  };

  const deliveryConfig = await db.siteDeliveryConfig.findUnique({
    where: { siteId: draft.siteId },
    select: { enabled: true, adapters: true },
  });
  const adapters = Array.isArray(deliveryConfig?.adapters) ? deliveryConfig.adapters : [];
  if (!deliveryConfig?.enabled || !adapters.includes("wix_blog")) {
    throw new WixBlogDeliveryError("Wix Blog delivery is not enabled for this site", 409);
  }

  const alreadyPublished = await db.delivery.findFirst({
    where: { actionId: draft.action.id, draftId: draft.id, platform: "wix_blog", status: "PUBLISHED" },
    orderBy: { createdAt: "desc" },
  });
  if (alreadyPublished) return { ...alreadyPublished, recorded: false };

  const existing = await db.delivery.findFirst({
    where: { actionId: draft.action.id, draftId: draft.id, platform: "wix_blog", status: "DRAFT_VERIFIED" },
    orderBy: { createdAt: "desc" },
  });
  if (existing) return existing;

  // An action that names an existing post updates that post. Creating a draft
  // here would publish a second post at the new slug and leave the original
  // untouched, so the delivery points at the post's own draft instead.
  const targetSlug = draft.action.targetUrl && !proposesNewAsset(draft.action.evidence)
    ? blogSlugFromUrl(draft.action.targetUrl)
    : null;
  if (targetSlug) {
    const post = await readWixBlogPostBySlug(targetSlug, cfg);
    return db.delivery.create({
      data: {
        actionId: draft.action.id,
        draftId: draft.id,
        platform: "wix_blog",
        externalId: post.id,
        status: "DRAFT_VERIFIED",
        verifiedAt: new Date(),
        payload: {
          draft_id: post.id,
          post_id: post.id,
          slug: post.slug,
          mode: "update_existing",
          language: cfg.language,
          readback_verified: true,
        },
      },
    });
  }

  if (await slugExists(cfg, draft.slug)) {
    throw new WixBlogDeliveryError(`A Wix Blog post or draft already uses slug ${draft.slug}`, 409);
  }

  const cms = await siteCmsConfig(cfg);
  let importedCover: Awaited<ReturnType<typeof importCover>>;
  try {
    importedCover = await importCover(cfg, draft, assertCreateAuthority);
  } catch (error) {
    throw new WixBlogDeliveryError(
      `Cover image could not be prepared: ${error instanceof Error ? error.message : "Unsplash or Wix import failed"}`,
      502,
    );
  }
  const inlineImages = await prepareInlineImages(cfg, draft, assertCreateAuthority);
  const searchable = `${draft.title} ${draft.primaryQuery} ${draft.metaTitle}`.toLowerCase();
  const tagIds = cms.tags
    .filter((tag) => tag.label && searchable.includes(tag.label.toLowerCase()))
    .map((tag) => tag.id)
    .slice(0, 8);

  const draftPost = {
    title: draft.title,
    excerpt: draft.excerpt,
    seoSlug: draft.slug,
    memberId: cms.memberId,
    language: cfg.language,
    categoryIds: cms.categoryId ? [cms.categoryId] : [],
    tagIds,
    hashtags: cfg.hashtags,
    commentingEnabled: true,
    featured: false,
    heroImage: {
      id: importedCover.mediaId,
      url: importedCover.url,
      altText: importedCover.altText,
    },
    richContent: withCoverCredit(
      markdownToRicos(draft.markdown, draft.title, inlineImages, siteBaseUrl(draft.site.domain)),
      importedCover.credit,
    ),
    seoData: seoData(draft),
  };

  await assertCreateAuthority();
  const created = await wixRequest<{ draftPost?: { id?: string } }>(cfg, "POST", "/blog/v3/draft-posts", {
    draftPost,
    publish: false,
  });
  const externalId = created.draftPost?.id;
  if (!externalId) throw new WixBlogDeliveryError("Wix Blog returned no draft ID", 502);

  const saved = await wixRequest<{ draftPost?: { id?: string; title?: string; seoSlug?: string; richContent?: { nodes?: unknown[] } } }>(
    cfg, "GET", `/blog/v3/draft-posts/${encodeURIComponent(externalId)}?fieldsets=RICH_CONTENT`,
  );
  const verified = saved.draftPost;
  const savedNodes = verified?.richContent?.nodes ?? [];
  if (!verified || verified.id !== externalId || verified.title !== draft.title
      || !savedNodes.length || verified.seoSlug !== draft.slug
      || countRicosImages(savedNodes) !== inlineImages.size) {
    throw new WixBlogDeliveryError("Wix Blog draft did not pass readback verification", 502);
  }

  return db.delivery.create({
    data: {
      actionId: draft.action.id,
      draftId: draft.id,
      platform: "wix_blog",
      externalId,
      status: "DRAFT_VERIFIED",
      verifiedAt: new Date(),
      payload: {
        draft_id: externalId,
        title: draft.title,
        slug: draft.slug,
        language: cfg.language,
        readback_verified: true,
        cover: coverPayload(importedCover.cover),
      },
    },
  });
}

/**
 * True when the recommendation proposes a post that does not exist yet.
 *
 * Such an action still carries the URL the post will occupy; treating that URL
 * as an existing post sends the lane to the update path and fails.
 */
export function proposesNewAsset(evidence: unknown): boolean {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const decision = (evidence as Record<string, unknown>).recommendationDecision;
  return taskTarget(decision).newAsset;
}

function blogSlugFromUrl(url: string): string | null {
  try {
    const match = new URL(url).pathname.match(/\/post\/([^/?#]+)/i);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export async function readWixBlogPostBySlug(slug: string, cfg: WixConfig) {

  const result = await wixRequest<{
    dataItems?: Array<{ id?: string; data?: Record<string, unknown> }>;
  }>(cfg, "POST", "/wix-data/v2/items/query", {
    dataCollectionId: "Blog/Posts",
    query: { filter: { slug }, paging: { limit: 1, offset: 0 } },
    publishPluginOptions: { includeDraftItems: true },
  });
  const item = result.dataItems?.[0];
  const data = item?.data ?? {};
  const draftPostId = typeof data.uuid === "string" ? data.uuid : item?.id;
  if (!draftPostId) throw new WixBlogDeliveryError(`Wix Blog post not found for slug ${slug}`, 404);

  const saved = await wixRequest<{
    draftPost?: {
      id?: string;
      title?: string;
      seoSlug?: string;
      status?: string;
      richContent?: { nodes?: unknown[] };
      seoData?: unknown;
      excerpt?: string;
    };
  }>(cfg, "GET", `/blog/v3/draft-posts/${encodeURIComponent(draftPostId)}?fieldsets=RICH_CONTENT`);
  const draftPost = saved.draftPost;
  if (!draftPost?.id) throw new WixBlogDeliveryError("Wix Blog draft post could not be read", 502);

  return {
    id: draftPost.id,
    title: draftPost.title ?? String(data.title ?? ""),
    slug: draftPost.seoSlug ?? slug,
    status: draftPost.status ?? null,
    plainContent: String(data.plainContent ?? ""),
    seoData: draftPost.seoData,
    excerpt: draftPost.excerpt ?? String(data.excerpt ?? ""),
  };
}

export async function publishWixBlogUpdateForDraft(
  contentDraftId: string,
  userId: string,
  guard?: WixBlogArticlePublicationGuard,
) {
  const draft = await db.contentDraft.findUnique({
    where: {
      id: contentDraftId,
      site: { retiredAt: null },
      action: { is: { site: { retiredAt: null } } },
    },
    include: {
      site: { select: { id: true, projectId: true, domain: true, retiredAt: true } },
      action: { select: { id: true, siteId: true, projectId: true, revision: true, targetUrl: true, status: true, evidence: true } },
    },
  });
  if (!draft) throw new WixBlogDeliveryError("Content draft not found", 404);
  if (!draft.action) throw new WixBlogDeliveryError("A linked ResearchAction is required", 409);
  assertDraftMatchesAction(draft, draft.action);
  assertDraftSiteAndActionSite(draft);
  await assertWixBlogExecutor(draft.siteId);
  const approvedHash = wixCandidateHash(draft);
  if (!draft.wixApprovalHash || draft.wixApprovalHash !== approvedHash
    || draft.wixApprovedBy !== userId
    || draft.wixApprovedRevision !== draft.action?.revision
    || !draft.wixApprovedAt) {
    throw new WixBlogDeliveryError("This exact candidate has not been approved by the current owner; review and approve it first", 409);
  }
  const cfg = await configForSite(draft.siteId);
  if (!cfg) throw new WixBlogDeliveryError("Wix Blog credentials are not configured for this site", 503);
  const assertPublishAuthority = async () => {
    const current = await assertCurrentDraftSnapshot(contentDraftId, draft);
    assertExactWixApproval({ ...current, action: current.action! }, userId);
    await assertArticlePublicationGuard(guard);
    await assertWixBlogExecutor(draft.siteId);
    await assertArticlePublicationGuard(guard);
  };
  const priorReceipt = await db.delivery.findFirst({
    where: { actionId: draft.action.id, draftId: draft.id, platform: "wix_blog", status: "PUBLISHED" },
    orderBy: { createdAt: "desc" },
  });
  if (priorReceipt) return { ...priorReceipt, recorded: false };

  // A post created by this pipeline is published from its own draft id, not by
  // looking a slug up in the published collection. An existing post keeps the
  // slug lookup.
  const createdDraft = await db.delivery.findFirst({
    where: { actionId: draft.action.id, draftId: draft.id, platform: "wix_blog", status: "DRAFT_VERIFIED" },
    orderBy: { createdAt: "desc" },
    select: { externalId: true },
  });
  let existing: { id: string; title: string; slug: string };
  if (createdDraft?.externalId) {
    const saved = await wixRequest<{ draftPost?: { id?: string; title?: string; seoSlug?: string } }>(
      cfg,
      "GET",
      `/blog/v3/draft-posts/${encodeURIComponent(createdDraft.externalId)}`,
    );
    if (saved.draftPost?.id !== createdDraft.externalId) {
      throw new WixBlogDeliveryError("The Wix Blog draft could not be read back with the requested ID", 502);
    }
    existing = {
      id: saved.draftPost.id,
      title: saved.draftPost.title ?? draft.title,
      slug: saved.draftPost.seoSlug ?? draft.slug,
    };
  } else {
    if (proposesNewAsset(draft.action.evidence)) {
      throw new WixBlogDeliveryError("The new Wix Blog draft is missing; refusing to update the proposed live target", 409);
    }
    if (!draft.action.targetUrl) throw new WixBlogDeliveryError("This action has no Wix Blog target", 409);
    const slug = blogSlugFromUrl(draft.action.targetUrl);
    if (!slug) throw new WixBlogDeliveryError("The action target is not a Wix Blog post URL", 409);
    existing = await readWixBlogPostBySlug(slug, cfg);
  }
  const slug = existing.slug;
  // The approved draft carries the title the update asked for; the existing
  // post keeps its slug, so only the address of the post is preserved.
  const title = draft.title || existing.title;
  let importedCover: Awaited<ReturnType<typeof importCover>>;
  try {
    importedCover = await importCover(cfg, draft, async () => {
      await assertPublishAuthority();
    });
  } catch (error) {
    throw new WixBlogDeliveryError(
      `Cover image could not be prepared: ${error instanceof Error ? error.message : "Unsplash or Wix import failed"}`,
      502,
    );
  }
  const inlineImages = await prepareInlineImages(cfg, draft, assertPublishAuthority);
  const richContent = withCoverCredit(
    markdownToRicos(draft.markdown, title, inlineImages, siteBaseUrl(draft.site.domain)),
    importedCover.credit,
  );
  await assertPublishAuthority();
  const updated = await wixRequest<{ draftPost?: { id?: string; title?: string; richContent?: { nodes?: unknown[] } } }>(
    cfg,
    "PATCH",
    `/blog/v3/draft-posts/${encodeURIComponent(existing.id)}?fieldsets=RICH_CONTENT`,
    {
      draftPost: {
        id: existing.id,
        title,
        excerpt: draft.excerpt,
        heroImage: {
          id: importedCover.mediaId,
          url: importedCover.url,
          altText: importedCover.altText,
        },
        richContent,
        seoData: seoData({
          title,
          metaTitle: draft.metaTitle,
          metaDescription: draft.metaDescription,
          primaryQuery: draft.primaryQuery,
        }),
      },
    },
  );
  const verifiedDraft = updated.draftPost;
  const updatedNodes = verifiedDraft?.richContent?.nodes ?? [];
  if (verifiedDraft?.id !== existing.id || verifiedDraft.title !== title || !updatedNodes.length
      || countRicosImages(updatedNodes) !== inlineImages.size) {
    throw new WixBlogDeliveryError("Wix Blog update did not pass readback verification", 502);
  }

  await assertPublishAuthority();
  await wixRequest<{ draftPost?: { id?: string } }>(
    cfg,
    "POST",
    `/blog/v3/draft-posts/${encodeURIComponent(existing.id)}/publish`,
    { draftPostId: existing.id },
  );
  const published = await wixRequest<{ draftPost?: { id?: string; status?: string } }>(
    cfg,
    "GET",
    `/blog/v3/draft-posts/${encodeURIComponent(existing.id)}`,
  );
  if (published.draftPost?.id !== existing.id || published.draftPost.status !== "PUBLISHED") {
    throw new WixBlogDeliveryError(
      `Wix Blog post did not report PUBLISHED for the reviewed post (got ${published.draftPost?.status ?? "unknown"})`,
      502,
    );
  }

  const newAsset = proposesNewAsset(draft.action.evidence);
  const liveUrl = !newAsset && draft.action.targetUrl && blogSlugFromUrl(draft.action.targetUrl)
    ? draft.action.targetUrl
    : `https://${draft.site.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}/post/${encodeURIComponent(slug)}`;
  const delivery = await db.delivery.create({
    data: {
      actionId: draft.action.id,
      draftId: draft.id,
      platform: "wix_blog",
      externalId: existing.id,
      status: "PUBLISHED",
      verifiedAt: new Date(),
      payload: {
        post_id: existing.id,
        title,
        slug,
        live_url: liveUrl,
        readback_verified: true,
        cover: coverPayload(importedCover.cover),
      },
    },
  });
  const recorded = await recordVerifiedPublication(draft.action, liveUrl, userId).catch((error) => {
    console.error("Wix Blog publication recorded but action reconciliation failed:", error);
    return false;
  });
  return { ...delivery, recorded };
}

function assertExactWixApproval(draft: Parameters<typeof wixCandidateHash>[0] & {
  wixApprovalHash: string | null;
  wixApprovedBy: string | null;
  wixApprovedAt: Date | null;
  wixApprovedRevision: number | null;
  action: NonNullable<Parameters<typeof wixCandidateHash>[0]["action"]>;
}, userId: string) {
  if (!draft.wixApprovalHash || draft.wixApprovalHash !== wixCandidateHash(draft)
      || draft.wixApprovedBy !== userId || draft.wixApprovedRevision !== draft.action.revision
      || !draft.wixApprovedAt) {
    throw new WixBlogDeliveryError("The exact Wix candidate approval changed before delivery", 409);
  }
}

/**
 * One human action: approve this exact draft and publish it.
 *
 * A new article is created in Wix Blog first, then published from its own draft
 * id. An existing post is patched and published. The approval hash is bound to
 * the reviewed candidate, so an edit between review and click still fails.
 */
export async function approveAndPublishWixBlogDraft(
  contentDraftId: string,
  userId: string,
  expectedDraftUpdatedAt?: Date,
  guard?: WixBlogArticlePublicationGuard,
) {
  await approveWixBlogUpdateForDraft(contentDraftId, userId, expectedDraftUpdatedAt, guard);
  await createWixBlogDraftForDraft(contentDraftId, guard);
  return publishWixBlogUpdateForDraft(contentDraftId, userId, guard);
}
