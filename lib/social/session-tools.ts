/**
 * What a session can do besides think: read the business, look at its pictures, and
 * make a page.
 *
 * Every tool is extraction. None of them decides anything: `view_photo` returns the
 * image, it does not return "this picture is unsuitable". A judgement made here would
 * be the wrapper writing the post.
 */
import { db } from "@/lib/db";
import { pageText, type PageText } from "@/lib/social/crawl";
import { type SocialContext } from "@/lib/social/context";
import { ciceroConfig } from "@/lib/social/cicero";
import type { ToolSpec } from "@/lib/social/session";

export type Photo = { id: string; shows: string; width?: number; height?: number };

export type SessionTools = {
  tools: ToolSpec[];
  photos: Photo[];
  /** What a picture is, for a post's record. */
  describe: (id: string) => string;
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The words a page is about, for matching, not for scoring. */
function tokens(query: string): string[] {
  return query
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2);
}

function ciceroCall(): { url: string; token: string } {
  const config = ciceroConfig();
  if (!config) throw new Error("Cicero is not configured");
  return config;
}

async function ciceroFetch(path: string, siteId: string, init: RequestInit = {}): Promise<any> {
  const config = ciceroCall();
  const response = await fetch(`${config.url}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${config.token}`,
      "x-crawlseo-site-id": siteId,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(240_000),
  });
  const body = await response.text();
  const payload = body ? JSON.parse(body) : null;
  if (!response.ok) {
    throw new Error(String(payload?.detail ?? `Cicero answered ${response.status}`).slice(0, 400));
  }
  return payload;
}

/**
 * The tools both sessions get. The maker also gets `render`, added by the caller,
 * because rendering is the only thing an editor should not spend on.
 */
export async function sessionTools(options: {
  context: SocialContext;
  projectId: string;
  /** Base URL whose pages are this business's own; images under it are its pictures. */
  origin: string;
  /** Headers a screenshot call should carry, when the site is not public. */
  render?: (frames: string[], size: string) => Promise<{ images: Array<{ index: number; path: string; url: string; assets: string[] }> }>;
}): Promise<SessionTools> {
  const { context } = options;
  const siteId = context.siteId;

  /** Pictures the brand owns, fetched from Cicero so this module holds no path. */
  let photos: Photo[] = [];
  try {
    const payload = await ciceroFetch("/v1/social/making/photos", siteId);
    photos = (payload?.photos ?? []).map((photo: any) => ({
      id: String(photo.id ?? ""),
      shows: String(photo.shows ?? ""),
      width: Number(photo.width ?? 0) || undefined,
      height: Number(photo.height ?? 0) || undefined,
    }));
  } catch {
    photos = [];
  }

  const crawlImages = (
    page: PageText,
  ): Array<{ id: string; shows: string; width?: number; height?: number; url: string }> =>
    page.images.map((image) => ({
      id: image.url,
      shows: image.alt,
      width: image.width,
      height: image.height,
      url: image.url,
    }));

  const tools: ToolSpec[] = [
    {
      name: "search_site",
      description:
        "Find pages this business publishes about something. Returns url, title and language.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      async run(args) {
        const words = tokens(text(args?.query));
        if (words.length === 0) return { pages: context.pages.slice(0, 20) };
        const scored = context.pages
          .map((page) => {
            const haystack = `${page.url} ${page.title}`.toLowerCase();
            const hits = words.filter((word) => haystack.includes(word)).length;
            return { page, hits };
          })
          .filter((entry) => entry.hits > 0)
          .sort((a, b) => b.hits - a.hits || (b.page.words ?? 0) - (a.page.words ?? 0));
        return { pages: scored.slice(0, 20).map((entry) => entry.page) };
      },
    },
    {
      name: "read_page",
      description:
        "Open one of this business's pages: its full text as a reader sees it, the pictures it shows, and what the business teaches on it.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(args) {
        const url = text(args?.url);
        const page = await pageText(siteId, url);
        const knowledge = context.knowledge.find((entry) => entry.url === url);
        return {
          ...page,
          images: crawlImages(page),
          teaches: knowledge ?? null,
        };
      },
    },
    {
      name: "search_research",
      description:
        "What the research system found on a topic, with the passage each finding came from and its source url.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      async run(args) {
        const query = text(args?.query);
        const words = tokens(query);
        const rows = await db.researchFinding.findMany({
          where: {
            run: { projectId: options.projectId },
            ...(words.length
              ? {
                  OR: words.flatMap((word) => [
                    { summary: { contains: word, mode: "insensitive" as const } },
                    { theme: { contains: word, mode: "insensitive" as const } },
                  ]),
                }
              : {}),
          },
          orderBy: { createdAt: "desc" },
          take: 8,
          select: { theme: true, summary: true, evidenceSourceIds: true },
        });
        const ids = rows.flatMap((row) =>
          Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : [],
        );
        const sources = ids.length
          ? await db.researchSource.findMany({
              where: { id: { in: ids } },
              select: { id: true, url: true, title: true, excerpt: true },
            })
          : [];
        const byId = new Map(sources.map((source) => [source.id, source]));
        return {
          findings: rows.map((row) => ({
            theme: row.theme ?? "",
            summary: row.summary ?? "",
            sources: (Array.isArray(row.evidenceSourceIds) ? row.evidenceSourceIds.map(String) : [])
              .map((id) => byId.get(id))
              .filter(Boolean)
              .map((source) => ({
                url: source!.url,
                title: source!.title ?? "",
                excerpt: source!.excerpt ?? "",
              })),
          })),
        };
      },
    },
    {
      name: "list_photos",
      description:
        "Every picture this business owns, with what is in it. Use the id in a frame as <img src=\"asset:ID\">.",
      parameters: { type: "object", properties: {} },
      async run() {
        return { photos };
      },
    },
    {
      name: "view_photo",
      description:
        "Look at one picture. Accepts an id from list_photos, or a url a page shows. Returns the image itself.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      async run(args) {
        const id = text(args?.id);
        const owned = photos.find((photo) => photo.id === id);
        if (owned) {
          try {
            const payload = await ciceroFetch(
              `/v1/social/making/photo/${encodeURIComponent(owned.id)}`,
              siteId,
            );
            return {
              id: owned.id,
              shows: owned.shows,
              size: [owned.width, owned.height],
              __images: payload?.data_uri ? [String(payload.data_uri)] : [],
            };
          } catch (error) {
            return { id, error: (error as Error).message };
          }
        }
        // A picture on one of the business's own pages: fetching it is a read, not a
        // decision, and the model decides whether it is any good.
        if (/^https?:\/\//i.test(id)) {
          return { id, shows: "", note: "the picture as the page serves it", __images: [id] };
        }
        return { error: `no picture ${id}` };
      },
    },
    {
      name: "view_post",
      description: "Look at a post this business already made: its caption and its first image.",
      parameters: {
        type: "object",
        properties: { index: { type: "number" } },
      },
      async run(args) {
        const index = Number(args?.index ?? 0);
        const post = context.recent[index];
        if (!post) return { error: "no post at that index" };
        const frame = post.frame.startsWith("http") ? post.frame : "";
        return {
          at: post.at,
          caption: post.caption,
          kind: post.kind,
          frame: post.frame,
          __images: frame ? [frame] : [],
        };
      },
    },
  ];

  if (options.render) {
    tools.push({
      name: "render",
      description:
        "Render your frames with a browser to see them. Send the complete HTML document for each frame, the font sizes and spacing you wrote, and the size. Returns the pictures themselves.",
      parameters: {
        type: "object",
        properties: {
          frames: { type: "array", items: { type: "string" } },
          size: { type: "string", enum: ["1080x1080", "1080x1350", "1080x1920"] },
        },
        required: ["frames"],
      },
      async run(args) {
        const frames = Array.isArray(args?.frames) ? args.frames.map(String) : [];
        const size = text(args?.size) || "1080x1350";
        const payload = await options.render!(frames, size);
        const pictures: string[] = [];
        for (const image of payload.images.slice(0, 4)) {
          const data = await photoData(image.path);
          if (data) pictures.push(data);
        }
        return {
          __images: pictures,
          images: payload.images.map((image) => ({
            index: image.index,
            path: image.path,
            url: image.url,
            assets: image.assets,
          })),
          note:
            payload.images.length > 1
              ? "The first frame follows as an image; the rest are at these paths."
              : undefined,
        };
      },
    });
  }

  return {
    tools,
    photos,
    describe: (id: string) => photos.find((photo) => photo.id === id)?.shows ?? "",
  };
}

/** A rendered frame as a data URI, so a session can look at its own work. */
async function photoData(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  try {
    const body = await readFile(path);
    return `data:image/png;base64,${body.toString("base64")}`;
  } catch {
    return "";
  }
}
