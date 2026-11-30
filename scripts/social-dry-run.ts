/**
 * One social post, end to end, without publishing.
 *
 * planner (DeepSeek) -> editorial (verify) -> Cicero (one design call) -> stop.
 * Nothing reaches the Page: the last step here is the image, and a human decides
 * whether it goes out.
 *
 *   npx tsx scripts/social-dry-run.ts --site <siteId> --tenant <name> \
 *     --photos <dir> [--locale en] [--voice default]
 */

import { readFileSync } from "node:fs";
import { db } from "@/lib/db";
import { opportunityOrder } from "@/lib/funnel/opportunity-order";
import { createCiceroClient } from "@/lib/social/cicero";
import { bundle } from "@/lib/social/bundle-for-prompt";
import { parseSiteBrand, parseSiteRepresentation, readSiteBrand } from "@/lib/site/brand";
import { planPost, type PlannerInput } from "@/lib/social/plan";
import { verifySocialPost, writeSocialCopy } from "@/lib/editorial-service/social";
import { findUnsplashCover } from "@/lib/delivery/unsplash";
import { listSitePages, rankPages, readPage, type SocialTools } from "@/lib/social/tools";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const photoDir = arg("photos");
const locale = arg("locale", "en");
const voice = arg("voice", "default");
// none: stop at the image. draft: upload it unpublished, the human publishes on
// the Page. live: publish now, which is the one step that is public.
const publishMode = arg("publish", "none");
// auto: Cicero picks the shape from the material and this account's recent feed.
// still, video and carousel force one lane, which is for testing a lane, not for
// running the account.
const format = arg("format", "auto");
if (!["auto", "still", "video", "carousel"].includes(format)) {
  console.error("--format must be auto, still, video or carousel");
  process.exit(2);
}
const beats = Number(arg("beats", "5"));
if (!["none", "draft", "live", "schedule"].includes(publishMode)) {
  console.error("--publish must be none, draft, live or schedule");
  process.exit(2);
}
// A scheduled post is visible in the Page's Publishing Tools and publishes at
// its time; it needs a wall-clock, with an offset.
const scheduledAt = arg("at", "");
if (publishMode === "schedule" && !scheduledAt) {
  console.error("--publish schedule needs --at <ISO 8601 with offset>");
  process.exit(2);
}

function names(representation: ReturnType<typeof parseSiteRepresentation>): string[] {
  const places = representation.serviceArea.places;
  const entries = representation.entries.flatMap((entry) => [entry.name, ...entry.aliases]);
  return [...new Set([...places, ...entries].filter(Boolean))];
}

/**
 * The photos, with what is in them. A planner handed bare file names picks
 * blind — which is how a rooftop pool ended up illustrating a story about a
 * residential street. A photo with no description is not offered.
 */
async function main() {
  if (!siteId || !tenant || !photoDir) {
    console.error("usage: social-dry-run --site <siteId> --tenant <name> --photos <dir>");
    process.exit(2);
  }

  const input = await bundle(db, siteId, tenant, photoDir);
  console.error(`bundle: ${input.opportunities.length} opportunities, ${input.crawl.length} pages, ` +
    `${input.research.length} findings, ${input.photos.length} photos, ${input.represented.length} represented names`);

  const site = await db.site.findUnique({ where: { id: siteId }, select: { domain: true } });
  const origin = site?.domain ? `https://${site.domain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}` : "";
  const tools: SocialTools = {
    readPage: (url) => readPage(url),
    listSitePages: () => listSitePages(origin),
    findPages: async (query) => rankPages(query, await listSitePages(origin)),
    brandPhotos: input.photos,
    searchPhotos: async (query) => {
      const cover = await findUnsplashCover(query, { location: query, siteId });
      return [{ url: cover.url, alt: cover.altText, credit: `Photo: ${cover.photographer} / Unsplash` }];
    },
  };
  const planned = await planPost(input, {
    tools,
    maxSteps: 8,
  });
  if ("error" in planned) {
    console.log(JSON.stringify({ stage: "plan", error: planned.error }, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify({ stage: "plan", ...planned }, null, 2));
  if (!planned.plan.post) return;

  const plan = planned.plan;

  // The words come from the desk that owns the voice, from the decision and the
  // evidence behind it. The planner no longer writes them.
  const brandRecord = await readSiteBrand(db, siteId);
  const brand = brandRecord?.brand;
  // The page is read again for its own words: the writer has to know what the
  // post sends people to, or every caption is written from the angle alone.
  const promoted = await readPage(plan.pageUrl).catch(() => null);
  const written = await writeSocialCopy({
    tenant,
    locale,
    subject: plan.subject,
    angle: plan.angle,
    voice: { tone: brand?.voice.tone, sample: brand?.voice.sample },
    brand: { name: brand?.name, persona: brand?.persona },
    evidence: plan.claims,
    research: input.research.map((finding) => ({
      theme: finding.theme,
      summary: finding.summary,
      passages: (finding.evidence ?? []).map((item) => item.excerpt).filter(Boolean),
    })),
    page: {
      url: plan.pageUrl,
      title: promoted?.title ?? "",
      description: promoted?.description ?? "",
    },
    recentCaptions: input.recentCaptions,
  });
  console.log(JSON.stringify({ stage: "copy", ...written }, null, 2));
  if (written.outcome !== "written") return;
  const copy = {
    ...written.copy,
    // The post exists to send a reader to the page. The link is added here, not
    // written by the model, so it is always the page the post was verified against.
    caption: `${written.copy.caption.trim()}\n\n${plan.pageUrl}`,
  };

  const asset = plan.imageUrl
    ? { url: plan.imageUrl, alt: copy.headline, credit: "" }
    : { path: `content/${plan.image}`, alt: copy.headline, credit: "" };
  console.log(JSON.stringify({ stage: "image", chosen: plan.imageUrl || plan.image, note: plan.imageNote }, null, 2));

  const verification = await verifySocialPost({
    tenant,
    locale,
    voice,
    subject: plan.subject,
    page_url: plan.pageUrl,
    angle: plan.angle,
    copy,
    images: [
      {
        name: plan.imageUrl || plan.image,
        alt: asset.alt,
        provenance: "own_photo",
      },
    ],
    representation: "represented",
    claims: plan.claims,
    idempotencyKey: `plan:${siteId}:${input.today}:${plan.imageUrl || plan.image}:${copy.headline.slice(0, 40)}`,
  });
  console.log(JSON.stringify({ stage: "editorial", verification }, null, 2));
  if (verification.state !== "verified") return;

  const artifact = verification.artifact;
  const cicero = createCiceroClient({ siteId });

  // The research the planner read, with the passage behind each finding. The video
  // writer chooses its angle from this; nothing here decides it for them.
  const research = input.research.map((finding) => ({
    theme: finding.theme,
    summary: finding.summary,
    passages: (finding.evidence ?? []).map((item) => item.excerpt).filter(Boolean),
  }));
  const payload = {
    id: artifact.id,
    channel: "facebook_page" as const,
    locale,
    page_url: plan.pageUrl,
    subject: plan.subject,
    copy: {
      kicker: artifact.social.kicker,
      headline: artifact.social.headline,
      subline: artifact.social.subline,
      caption: artifact.social.caption,
      facts: artifact.social.facts,
    },
    assets: [
      asset.path
        ? { path: asset.path, alt: asset.alt, credit: asset.credit }
        : { url: asset.url, alt: asset.alt, credit: asset.credit },
    ],
    content_hash: artifact.contentHash,
  };

  if (format === "auto") {
    // The lane names the material and Cicero decides what to make of it. No shape
    // is chosen here, or a tenant's feed would be shaped by this script.
    const post = await cicero.post({ artifact: payload, beats, research });
    console.log(JSON.stringify({ stage: "post", post }, null, 2));
    if (post.outcome === "rendered" && publishMode !== "none") {
      const published = await cicero.publish({
        renderId: post.renderId,
        idempotencyKey: `plan:${siteId}:${post.renderId}`,
        draft: publishMode === "draft",
        // No caption: every shape's receipt carries its own text, with the page
        // at the foot, and publishing must not overwrite it.
        ...(publishMode === "schedule" ? { scheduledAt } : {}),
      });
      console.log(JSON.stringify({ stage: "publish", mode: publishMode, published }, null, 2));
    }
    await db.$disconnect();
    return;
  }

  if (format === "carousel") {
    const carousel = await cicero.carousel({ artifact: payload, frames: beats, research });
    console.log(JSON.stringify({ stage: "carousel", carousel }, null, 2));
    if (carousel.outcome === "rendered" && publishMode !== "none") {
      const published = await cicero.publish({
        renderId: carousel.renderId,
        idempotencyKey: `plan:${siteId}:${carousel.renderId}`,
        draft: publishMode === "draft",
        ...(publishMode === "schedule" ? { scheduledAt } : {}),
      });
      console.log(JSON.stringify({ stage: "publish", mode: publishMode, published }, null, 2));
    }
    await db.$disconnect();
    return;
  }

  if (format === "video") {
    const reel = await cicero.reel({ artifact: payload, beats, research });
    console.log(JSON.stringify({ stage: "video", reel }, null, 2));
    if (reel.outcome === "rendered" && publishMode !== "none") {
      const published = await cicero.publish({
        renderId: reel.renderId,
        idempotencyKey: `plan:${siteId}:${reel.renderId}`,
        draft: publishMode === "draft",
        // No caption: the video's own receipt carries one written from its
        // narration, with the page at the foot. The desk's paragraph describes a
        // cover, not a video.
        ...(publishMode === "schedule" ? { scheduledAt } : {}),
      });
      console.log(JSON.stringify({ stage: "publish", mode: publishMode, published }, null, 2));
    }
    await db.$disconnect();
    return;
  }

  const rendered = await cicero.render({
    artifact: {
      id: artifact.id,
      channel: "facebook_page",
      locale,
      page_url: plan.pageUrl,
      subject: plan.subject,
      copy: {
        kicker: artifact.social.kicker,
        headline: artifact.social.headline,
        subline: artifact.social.subline,
        caption: artifact.social.caption,
        facts: artifact.social.facts,
      },
      assets: [
        asset.path
          ? { path: asset.path, alt: asset.alt, credit: asset.credit }
          : { url: asset.url, alt: asset.alt, credit: asset.credit },
      ],
      content_hash: artifact.contentHash,
    },
  });
  console.log(JSON.stringify({ stage: "render", rendered }, null, 2));

  if (publishMode !== "none" && rendered.outcome === "rendered") {
    const published = await cicero.publish({
      renderId: rendered.renderId,
      // One rendered artifact, one publication: a retry of this script returns
      // the first receipt instead of posting the same cover twice.
      idempotencyKey: `plan:${siteId}:${rendered.renderId}`,
      draft: publishMode === "draft",
      caption: rendered.caption,
      ...(publishMode === "schedule" ? { scheduledAt } : {}),
    });
    console.log(JSON.stringify({ stage: "publish", mode: publishMode, published }, null, 2));
  }
  await db.$disconnect();
}

void main().catch((error: unknown) => {
  console.error(`the run stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
