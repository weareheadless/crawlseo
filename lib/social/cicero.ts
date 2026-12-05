/**
 * Cicero's social lane, as two calls.
 *
 * Cicero owns the Page, the token and the draft flag; CrawlSEO owns the
 * opportunity and the receipt. Nothing here knows a page id or a Meta endpoint —
 * if this file ever needs one, the ownership is wrong.
 *
 * The caller names the site it is acting for, not a credential: Cicero resolves
 * the brand from that site id, so no service holds a token per tenant.
 */

export type CiceroConfig = { url: string; token: string };

export function ciceroConfig(): CiceroConfig | null {
  const url = (process.env.CICERO_URL ?? "").replace(/\/+$/, "");
  const token = process.env.INTERNAL_SERVICE_TOKEN ?? "";
  if (!url || !token) return null;
  return { url, token };
}

export function ciceroEnabled(): boolean {
  return ciceroConfig() !== null;
}

export type SocialArtifactPayload = {
  id: string;
  channel: "facebook_page";
  locale: string;
  page_url?: string;
  subject?: string;
  copy: {
    kicker: string;
    headline: string;
    subline: string;
    caption: string;
    facts?: Array<{ text: string; source_url: string }>;
  };
  assets: Array<{ path?: string; url?: string; alt: string; credit?: string }>;
  content_hash: string;
};

export type RenderOutcome =
  | {
      outcome: "rendered";
      renderId: string;
      contentHash: string;
      caption: string;
      image: string;
      brandRevision: string;
    }
  | { outcome: "refused"; code: string; detail: string; retryable: boolean };

export type PublishOutcome =
  | {
      outcome: "accepted";
      status: "published" | "draft" | "scheduled" | "unknown";
      providerPostId: string | null;
      draft: boolean;
      /** Set when the Page holds the post for a time rather than showing it now. */
      scheduledFor?: string;
    }
  | { outcome: "refused"; code: string; detail: string; retryable: boolean };

export type SocialHistoryItem = {
  renderId: string;
  createdAt: string;
  pageUrl: string;
  subject: string;
  /** What it was: a video, a set of frames, one still. */
  shape: string;
  /** The one idea it carried, so five posts about a town stay distinct. */
  angle: string;
  onImage: string[];
  assets: string[];
  facts: string[];
  caption: string;
};

export type ReelOutcome =
  | {
      outcome: "rendered";
      renderId: string;
      video: string;
      seconds: number;
      argument: string;
      angle: string;
      beats: Array<{ index: number; screen: string[]; claim: string; seconds: number }>;
      allLanded: boolean;
    }
  | { outcome: "refused"; code: string; detail: string; retryable: boolean };

export type PostOutcome =
  | {
      outcome: "rendered";
      renderId: string;
      /** What was made: a video, a set of frames, or one still. */
      kind: "reel" | "carousel" | "still";
      /** The shape Cicero chose, and why — reel, carousel, photo_led, figure. */
      shape: string;
      shapeWhy: string;
      caption: string;
      image: string;
      video: string;
      seconds: number;
      angle: string;
      argument: string;
      beats: Array<{ index: number; screen: string[]; claim: string; seconds: number }>;
      allLanded: boolean;
    }
  | { outcome: "refused"; code: string; detail: string; retryable: boolean };

export type CiceroClient = {
  render(input: { artifact: SocialArtifactPayload }): Promise<RenderOutcome>;
  /**
   * One post, shaped by what the material can carry. Cicero finds the angle,
   * picks the shape against the account's recent feed, and makes it; the caller
   * names the material, not the medium.
   */
  post(input: {
    artifact: SocialArtifactPayload;
    beats?: number;
    research?: Array<{ theme: string; summary: string; passages?: string[] }>;
    /** The editor's brief: subject, medium in its own words, assets, ratio, caption. */
    brief?: Record<string, unknown>;
  }): Promise<PostOutcome>;
  /** A set of frames, when one shape is being exercised on its own. */
  carousel(input: {
    artifact: SocialArtifactPayload;
    frames?: number;
    research?: Array<{ theme: string; summary: string; passages?: string[] }>;
  }): Promise<PostOutcome>;
  /** A narrated video. The angle is the writer's; the research is the material. */
  reel(input: {
    artifact: SocialArtifactPayload;
    beats?: number;
    research?: Array<{ theme: string; summary: string; passages?: string[] }>;
  }): Promise<ReelOutcome>;
  publish(input: {
    renderId: string;
    idempotencyKey: string;
    draft?: boolean;
    caption?: string;
    /** ISO 8601 with an offset: schedule instead of publishing now. */
    scheduledAt?: string;
    /** Send the same post to the brand's linked Instagram account as well. */
    alsoInstagram?: boolean;
  }): Promise<PublishOutcome>;
  /** Recent renders, newest first, and how many posts this brand put out this week. */
  history(limit?: number): Promise<{ items: SocialHistoryItem[]; thisWeek: number }>;
};

/** What a status code means for the caller. A 5xx may be retried; a 409 may not. */
function refusalFor(status: number, detail: string): { code: string; detail: string; retryable: boolean } {
  if (status === 409) return { code: "NO_PAGE_CONNECTED", detail, retryable: false };
  if (status === 410) return { code: "RENDER_GONE", detail, retryable: true };
  if (status === 401 || status === 403) return { code: "CICERO_UNAUTHORIZED", detail, retryable: false };
  if (status === 404) return { code: "CICERO_NOT_FOUND", detail, retryable: false };
  if (status === 400 || status === 422) return { code: "CICERO_REFUSED", detail, retryable: false };
  return { code: "CICERO_UNAVAILABLE", detail, retryable: status >= 500 };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function toPost(payload: any): PostOutcome {
  const render = payload?.render ?? payload ?? {};
  const kind = String(render?.kind ?? "still");
  return {
    outcome: "rendered",
    renderId: String(render?.render_id ?? ""),
    kind: kind === "reel" || kind === "carousel" ? kind : "still",
    shape: String(render?.chosen_format ?? render?.format ?? kind),
    shapeWhy: String(render?.format_why ?? ""),
    caption: String(render?.caption ?? ""),
    image: String(render?.image ?? ""),
    video: String(render?.video ?? ""),
    seconds: Number(render?.seconds ?? 0),
    angle: String(render?.angle ?? ""),
    argument: String(render?.argument ?? ""),
    beats: (Array.isArray(render?.beats) ? render.beats : []).map((beat: any) => ({
      index: Number(beat?.index ?? 0),
      screen: Array.isArray(beat?.screen) ? beat.screen.map(String) : [],
      claim: String(beat?.claim ?? ""),
      seconds: Number(beat?.seconds ?? 0),
    })),
    allLanded: Boolean(render?.all_landed),
  };
}

function toReel(payload: any): ReelOutcome {
  return {
    outcome: "rendered",
    renderId: String(payload?.render_id ?? ""),
    video: String(payload?.video ?? ""),
    seconds: Number(payload?.seconds ?? 0),
    argument: String(payload?.argument ?? ""),
    angle: String(payload?.angle ?? ""),
    allLanded: Boolean(payload?.all_landed),
    beats: (Array.isArray(payload?.beats) ? payload.beats : []).map((beat: any) => ({
      index: Number(beat?.index ?? 0),
      screen: Array.isArray(beat?.screen) ? beat.screen.map(String) : [],
      claim: String(beat?.claim ?? ""),
      seconds: Number(beat?.seconds ?? 0),
    })),
  };
}

export function createCiceroClient(options: {
  siteId: string;
  fetchImpl?: typeof fetch;
}): CiceroClient {
  const call = options.fetchImpl ?? fetch;

  async function request(
    path: string,
    body: unknown,
    // A still is one design call; everything here is measured in seconds.
    timeoutMs = 120_000,
    method: "GET" | "POST" = "POST",
  ): Promise<{ status: number; payload: any }> {
    const config = ciceroConfig();
    if (!config) throw new Error("Cicero is not configured");
    let response: Response;
    try {
      response = await call(`${config.url}${path}`, {
        method,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.token}`,
          "x-crawlseo-site-id": options.siteId,
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      // A transport failure on a POST may have reached Cicero; the publication
      // receipt protects us, so this is retryable at the publish step and only
      // a failed render at the render step.
      throw new Error(`Cicero request failed: ${(error as Error).message}`);
    }
    const text = await response.text();
    let payload: any = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { detail: text.slice(0, 500) };
    }
    return { status: response.status, payload };
  }

  /**
   * Start a render and poll it. A request that waited for a video would be cut at
   * five minutes by the client, so the server runs it as a job and this follows it.
   */
  async function runJob<T extends { outcome: string }>(
    path: string,
    body: unknown,
    to: (payload: any) => T,
    what: string,
  ): Promise<T | { outcome: "refused"; code: string; detail: string; retryable: boolean }> {
    // Starting a render downloads the pictures and looks at them before the job is
    // queued; with a set of real photographs that is more than a minute, and a client
    // that gives up at 60s reported a render that was in fact being made.
    const started = await request(path, body, 300_000);
    if (started.status === 200) {
      return to(started.payload);
    }
    if (started.status !== 202) {
      const detail = started.payload?.detail;
      const text =
        typeof detail === "string"
          ? detail
          : JSON.stringify(detail ?? `Cicero returned ${started.status}`);
      // A 409 here is the material talking: no angle, or no shape for it.
      return { outcome: "refused", ...refusalFor(started.status, text) };
    }
    const id = String(started.payload?.job_id ?? started.payload?.render_id ?? "");
    if (!id) {
      return { outcome: "refused", code: "CICERO_REFUSED", detail: "no job id", retryable: true };
    }
    const left = Date.now() + 25 * 60_000;
    while (Date.now() < left) {
      await sleep(5_000);
      const polled = await request(`${path}/${id}`, undefined, 60_000, "GET");
      const state = String(polled.payload?.status ?? "");
      if (state === "working") continue;
      if (state === "failed") {
        return {
          outcome: "refused",
          code: "CICERO_REFUSED",
          detail: String(polled.payload?.detail ?? `${what} could not be made`),
          retryable: true,
        };
      }
      return to(polled.payload);
    }
    return {
      outcome: "refused",
      code: "CICERO_UNAVAILABLE",
      detail: `${what} was still being made after 25 minutes`,
      retryable: true,
    };
  }

  return {
    async render({ artifact }) {
      // The designer decides the page. A caller that names a layout is describing
      // a photograph it has not looked at.
      const { status, payload } = await request("/v1/social/renders", { artifact });
      if (status === 200) {
        return {
          outcome: "rendered",
          renderId: String(payload.render_id ?? ""),
          contentHash: String(payload.content_hash ?? ""),
          caption: String(payload.caption ?? artifact.copy.caption ?? ""),
          image: String(payload.image ?? ""),
          brandRevision: String(payload.brand_revision ?? ""),
        };
      }
      const detail = payload?.detail;
      const text = typeof detail === "string" ? detail : JSON.stringify(detail ?? `Cicero returned ${status}`);
      return { outcome: "refused", ...refusalFor(status, text) };
    },

    async post({ artifact, beats = 4, research = [], brief }) {
      return runJob<PostOutcome>("/v1/social/posts", { artifact, beats, research, brief: brief ?? {} }, toPost, "the post");
    },

    async carousel({ artifact, frames = 4, research = [] }) {
      return runJob<PostOutcome>("/v1/social/carousels", { artifact, beats: frames, research }, toPost, "the frames");
    },

    async reel({ artifact, beats = 3, research = [] }) {
      return runJob<ReelOutcome>("/v1/social/reels", { artifact, beats, research }, toReel, "the video");
    },

    async publish({ renderId, idempotencyKey, draft, caption, scheduledAt, alsoInstagram }) {
      const { status, payload } = await request("/v1/social/publications", {
        render_id: renderId,
        idempotency_key: idempotencyKey,
        draft,
        caption,
        ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
        ...(alsoInstagram ? { also_instagram: true } : {}),
      });
      if (status === 200) {
        const reported = String(payload.status ?? "");
        const outcome =
          reported === "unknown"
            ? "unknown"
            : reported === "scheduled"
              ? "scheduled"
              : reported === "draft"
                ? "draft"
                : "published";
        return {
          outcome: "accepted",
          status: outcome,
          providerPostId: payload.provider_post_id ? String(payload.provider_post_id) : null,
          draft: Boolean(payload.draft),
          ...(payload.scheduled_for ? { scheduledFor: String(payload.scheduled_for) } : {}),
        };
      }
      const detail = payload?.detail;
      const text = typeof detail === "string" ? detail : JSON.stringify(detail ?? `Cicero returned ${status}`);
      return { outcome: "refused", ...refusalFor(status, text) };
    },

    async history(limit = 8) {
      const config = ciceroConfig();
      if (!config) return { items: [], thisWeek: 0 };
      const query = new URLSearchParams({ limit: String(limit) });
      const response = await call(`${config.url}/v1/social/renders?${query.toString()}`, {
        method: "GET",
        signal: AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${config.token}`,
          "x-crawlseo-site-id": options.siteId,
        },
      });
      if (!response.ok) {
        throw new Error(`Cicero history failed: ${response.status}`);
      }
      const payload: any = await response.json();
      const items = (Array.isArray(payload?.items) ? payload.items : []).map((item: any) => ({
        renderId: String(item?.render_id ?? ""),
        createdAt: String(item?.created_at ?? ""),
        pageUrl: String(item?.page_url ?? ""),
        subject: String(item?.subject ?? ""),
        shape: String(item?.shape ?? ""),
        angle: String(item?.angle ?? ""),
        onImage: Array.isArray(item?.on_image) ? item.on_image.map(String) : [],
        assets: Array.isArray(item?.assets) ? item.assets.map(String) : [],
        facts: Array.isArray(item?.facts) ? item.facts.map(String) : [],
        caption: String(item?.caption ?? ""),
      }));
      return { items, thisWeek: Number(payload?.this_week ?? 0) };
    },
  };
}
