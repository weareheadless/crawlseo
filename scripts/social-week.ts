/**
 * A week for one tenant: the editor decides, the maker makes, the checker checks.
 *
 *   tsx scripts/social-week.ts --site <id> --tenant <name> [--slots 3] [--dry] [--post <index>]
 *
 * The wrapper does five things and no more: gather the material, run the editor, run
 * the maker once per post, verify, and write the post folder. It never chooses a
 * subject, a shape, a size or a word.
 */
import { db } from "@/lib/db";
import { socialContext, type SocialContext } from "@/lib/social/context";
import { runSession, answerJson } from "@/lib/social/session";
import { sessionTools } from "@/lib/social/session-tools";
import { socialModels } from "@/lib/social/openrouter";
import { EDITOR_SYSTEM, MAKER_SYSTEM, editorQuestion, makerQuestion } from "@/lib/social/prompts";
import { verifyPost, visibleText, type MadePost, type Verdict } from "@/lib/social/factcheck";
import { ciceroConfig } from "@/lib/social/cicero";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}

const siteId = arg("site");
const tenant = arg("tenant");
const slots = Number(arg("slots", "3"));
const onlyPost = arg("post", "");
/** A post folder to remake: its note is read from there, so a failed post is retried
 * without spending a new plan or shifting the ones that worked. */
const fromDir = arg("from", "");
const dryRun = process.argv.includes("--dry");
if (!siteId || !tenant) {
  console.error("usage: social-week.ts --site <id> --tenant <name> [--slots 3] [--post 0] [--dry]");
  process.exit(2);
}

type PostRecord = {
  status: "made" | "not_made";
  createdAt: string;
  tenant: string;
  siteId: string;
  editorNote: string;
  editorSources: string[];
  outcome: "made" | "not_made";
  reason: string;
  model: string;
  rounds: Array<{
    posted: MadePost;
    verdict: Verdict | null;
    feedback: string | null;
    renders: string[];
    sessionText: string;
  }>;
  final: MadePost | null;
  renders: Array<{ path: string; url: string; assets: string[] }>;
  video: { path: string; url: string } | null;
  transcript: Array<{ tool: string; args: unknown }>;
};

/** Where a post's record and files live. The folder name sorts by date. */
function postDir(context: SocialContext, note: string): string {
  const date = new Date().toISOString().slice(0, 10);
  const slug = note
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  const base = `/CICERO/brands/${context.tenant}/social/posts`;
  let name = `${date}-${slug}`;
  let counter = 2;
  while (existsSync(`${base}/${name}`)) {
    name = `${date}-${slug}-${counter}`;
    counter += 1;
  }
  const path = `${base}/${name}`;
  mkdirSync(path, { recursive: true });
  return path;
}

async function render(frames: string[], size: string): Promise<any> {
  const config = ciceroConfig();
  if (!config) throw new Error("Cicero is not configured");
  const response = await fetch(`${config.url}/v1/social/making/frames`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      "x-crawlseo-site-id": siteId,
    },
    body: JSON.stringify({ frames: frames.map((html) => ({ html })), size }),
    signal: AbortSignal.timeout(300_000),
  });
  const body = await response.text();
  const payload = body ? JSON.parse(body) : null;
  if (!response.ok) {
    throw new Error(String(payload?.detail ?? `Cicero answered ${response.status}`).slice(0, 400));
  }
  return payload;
}

async function assembleReel(options: {
  frames: string[];
  voiceover: string[];
}): Promise<{ video: string; url: string; seconds: number }> {
  const config = ciceroConfig();
  if (!config) throw new Error("Cicero is not configured");
  const response = await fetch(`${config.url}/v1/social/making/reel`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
      "x-crawlseo-site-id": siteId,
    },
    body: JSON.stringify(options),
    signal: AbortSignal.timeout(600_000),
  });
  const body = await response.text();
  const payload = body ? JSON.parse(body) : null;
  if (!response.ok) {
    throw new Error(String(payload?.detail ?? `Cicero answered ${response.status}`).slice(0, 400));
  }
  return payload;
}

async function main(): Promise<void> {
  const site = await db.site.findUnique({ where: { id: siteId }, select: { projectId: true } });
  if (!site?.projectId) throw new Error(`site ${siteId} has no project`);
  const models = socialModels();
  const context = await socialContext({ siteId, tenant, slots });
  console.log(
    JSON.stringify({
      stage: "context",
      tenant,
      pages: context.pages.length,
      knowledge: context.knowledge.length,
      passages: context.business.passages.length,
      recent: context.recent.length,
      models,
    }),
  );

  // 1. The editor decides what the week is about.
  const editorTools = await sessionTools({ context, projectId: site.projectId, origin: "" });
  const question = editorQuestion(context);
  const editor = await runSession({
    model: models.editor,
    system: EDITOR_SYSTEM,
    user: question,
    tools: editorTools.tools.filter((tool) => tool.name !== "render"),
    steps: 20,
  });
  const decision = answerJson<{
    posts?: Array<{ note?: string; sources?: string[] }>;
    reason?: string;
  }>(editor.text);
  const planned = (decision.posts ?? [])
    .map((post) => ({
      note: String(post.note ?? "").trim(),
      sources: Array.isArray(post.sources) ? post.sources.map(String) : [],
    }))
    .filter((post) => post.note)
    .slice(0, slots);
  console.log(
    JSON.stringify({
      stage: "editor",
      tenant,
      posts: planned.length,
      hold: planned.length === 0,
      reason: decision.reason ?? "",
      notes: planned.map((post) => post.note.slice(0, 160)),
    }),
  );
  if (planned.length === 0) {
    writeJson(`/CICERO/brands/${tenant}/social/posts`, {
      stage: "hold",
      at: new Date().toISOString(),
      reason: decision.reason ?? "the editor chose to post nothing this week",
      transcript: editor.toolCalls,
    });
    return;
  }

  let remade = planned;
  if (fromDir) {
    const previous = JSON.parse(readFileSync(`${fromDir}/post.json`, "utf8"));
    remade = [
      {
        note: String(previous.editorNote ?? ""),
        sources: Array.isArray(previous.editorSources) ? previous.editorSources.map(String) : [],
      },
    ];
  }
  const chosen = onlyPost === "" || fromDir ? remade : planned.filter((_, index) => String(index) === onlyPost);

  // 2. The maker makes each post, and the checker sends it back until it is true.
  for (const [index, plan] of chosen.entries()) {
    const directory = fromDir || postDir(context, plan.note);
    const record: PostRecord = {
      status: "made",
      createdAt: new Date().toISOString(),
      tenant,
      siteId,
      editorNote: plan.note,
      editorSources: plan.sources,
      outcome: "not_made",
      reason: "",
      model: models.maker,
      rounds: [],
      final: null,
      renders: [],
      video: null,
      transcript: [],
    };

    const makerTools = await sessionTools({
      context,
      projectId: site.projectId,
      origin: "",
      render: (frames, size) => render(frames, size),
    });
    let feedback: string | null = null;
    let made: MadePost | null = null;

    for (let round = 1; round <= 3; round += 1) {
      const user = feedback
        ? `${makerQuestion({ context, note: plan.note, sources: plan.sources })}\n\nYour previous answer was checked:\n${feedback}`
        : makerQuestion({ context, note: plan.note, sources: plan.sources });
      const session = await runSession({
        model: models.maker,
        system: MAKER_SYSTEM,
        user,
        tools: makerTools.tools,
        steps: 24,
        temperature: 0.7,
        onTool: (tool, args) => record.transcript.push({ tool, args }),
      });
      const answer = answerJson<any>(session.text);
      made = normaliseAnswer(answer);
      if (!made) {
        feedback = "That answer had no caption or no frames. Answer with the whole JSON object.";
        continue;
      }

      const verdict = await verifyPost({
        siteId,
        projectId: site.projectId,
        post: made,
        checkModel: models.check,
      });
      record.rounds.push({
        posted: made,
        verdict: verdict.verdict,
        feedback: verdict.feedback,
        renders: [],
        sessionText: session.text.slice(0, 4000),
      });
      console.log(
        JSON.stringify({
          stage: "check",
          tenant,
          post: index,
          round,
          inventedQuotes: verdict.verdict.inventedQuotes.length,
          unsupported: verdict.verdict.unsupported.length,
          facts: verdict.verdict.checked,
          feedback: verdict.feedback?.slice(0, 400) ?? null,
        }),
      );
      if (!verdict.feedback) break;
      feedback = verdict.feedback;
      made = null;
    }

    if (!made) {
      record.status = "not_made";
      record.outcome = "not_made";
      record.reason = "the post still stated things its sources do not support after 3 rounds";
      writeFileSync(`${directory}/post.json`, JSON.stringify(record, null, 2));
      console.log(JSON.stringify({ stage: "post", tenant, post: index, outcome: "not_made" }));
      continue;
    }

    // 3. Render what it made. A reel gets narrated and joined; everything else is
    //    the frames as they stand. Nothing is designed here.
    const size = made.size || "1080x1350";
    let images: Array<{ index: number; path: string; url: string; assets: string[] }> = [];
    try {
      const rendered = made.frames.length
        ? await render(
            made.frames.map(String),
            size,
          )
        : { images: [] };
      images = rendered.images ?? [];
      record.renders = images;
      if (made.voiceover?.length && images.length) {
        const reel = await assembleReel({
          frames: images.map((image) => image.path),
          voiceover: made.voiceover,
        });
        record.video = { path: reel.video, url: reel.url };
      }
      record.final = made;
      record.outcome = "made";
      record.status = "made";
      writeFileSync(`${directory}/post.json`, JSON.stringify(record, null, 2));
      console.log(
        JSON.stringify({
          stage: "post",
          tenant,
          post: index,
          outcome: "made",
          frames: images.length,
          video: record.video?.path ?? null,
          size,
          length: visibleText(made).length,
        }),
      );
    } catch (error) {
      record.status = "not_made";
      record.reason = `the render failed: ${(error as Error).message}`.slice(0, 400);
      writeFileSync(`${directory}/post.json`, JSON.stringify(record, null, 2));
      console.log(JSON.stringify({ stage: "post", tenant, post: index, outcome: "not_made", reason: record.reason }));
    }
    if (dryRun) continue;
  }
}

function writeJson(directory: string, value: unknown): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(`${directory}/hold-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(value, null, 2));
}

/** The maker's answer as the record needs it, or null when it is not a post. */
function normaliseAnswer(answer: any): MadePost | null {
  const caption = String(answer?.caption ?? "").trim();
  const frames = Array.isArray(answer?.frames)
    ? answer.frames.map((frame: any) => (typeof frame === "string" ? frame : String(frame?.html ?? ""))).filter(Boolean)
    : [];
  if (!caption) return null;
  const size = ["1080x1080", "1080x1350", "1080x1920"].includes(String(answer?.size))
    ? String(answer.size)
    : "1080x1350";
  return {
    caption,
    frames,
    size,
    voiceover: Array.isArray(answer?.voiceover)
      ? answer.voiceover.map(String).filter((line: string) => line.trim())
      : null,
    alt: String(answer?.alt ?? ""),
    facts: Array.isArray(answer?.facts)
      ? answer.facts
          .map((fact: any) => ({
            statement: String(fact?.statement ?? "").trim(),
            url: String(fact?.url ?? "").trim(),
            quote: String(fact?.quote ?? "").trim(),
          }))
          .filter((fact: any) => fact.statement)
      : [],
    link: String(answer?.link ?? ""),
  };
}

void main().catch((error: unknown) => {
  console.error(`stopped: ${(error as Error).message}`);
  process.exitCode = 1;
});
