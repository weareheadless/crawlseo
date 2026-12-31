import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { db } from "@/lib/db";
import { addAgentArtifact, addAgentMessage } from "@/lib/agent-tasks/chat";
import { agentTimeouts } from "@/lib/agent-tasks/timeouts";
import { progressLineForEvent } from "@/lib/agent-tasks/progress";
import { ResearchServiceError } from "@/lib/research/service";
import { buildWixPagePrompt, pageProblems, MAX_PAGE_BYTES } from "@/lib/agent-tasks/wix-page-prompt";
import { designProfileForSite } from "@/lib/design/profile";
import { pageVariantsFor, type PageVariant } from "@/lib/agent-tasks/wix-page-review";
import { prepareNavigationEdit } from "@/lib/delivery/wix-navigation";
import { assertPreparation, checkPreparationDispatch, latestReadyDraft, savePreparedTask, type PreparationGuard } from "@/lib/research/local-preparation";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export type WixPageTaskInput = PreparationGuard & {
  actionId: string;
  operatorInstructions?: string;
  /**
   * The page route. A proposal for an existing page carries it; a new page has
   * none until a human chooses one, so it may be null here.
   */
  route?: string | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function routeFromTarget(targetUrl: string | null): string | null {
  if (!targetUrl) return null;
  try {
    const pathname = new URL(targetUrl).pathname;
    return pathname && pathname !== "/" ? pathname.replace(/\/+$/, "") : null;
  } catch {
    return targetUrl.startsWith("/") && targetUrl !== "/" ? targetUrl.replace(/\/+$/, "") : null;
  }
}

export async function createWixPageTaskForAction(input: WixPageTaskInput) {
  const action = await db.researchAction.findUnique({
    where: { id: input.actionId, revision: input.expectedRevision, site: { retiredAt: null } },
    include: {
      site: {
        select: {
          id: true,
          domain: true,
          connectorBinding: { select: { executor: true, status: true } },
          siteProfile: { select: { language: true, country: true, design: true, locales: true } },
          siteDeliveryConfig: { select: { repoPath: true } },
        },
      },
      agentTasks: {
        where: { status: { notIn: ["CLOSED", "COMPLETED", "FAILED", "CANCELLED"] } },
        select: { actionRevision: true },
      },
    },
  });
  if (!action) throw new ResearchServiceError("Research action not found", 404);
  assertPreparation(action, input);
  await checkPreparationDispatch(action, input);
  if (action.site.connectorBinding?.status === "ACTIVE" && action.site.connectorBinding.executor !== "crawlseo-agent") {
    throw new ResearchServiceError("This site is owned by another execution connector", 409);
  }
  if (action.format === "article" || action.kind === "article") {
    throw new ResearchServiceError(
      "This action is an article. Use the article lane, which publishes through Wix Blog.",
      409,
    );
  }
  const route = input.route?.trim() || routeFromTarget(action.targetUrl);
  if (action.agentTasks.some((task) => task.actionRevision === action.revision)) {
    throw new ResearchServiceError("An open agent task already exists for this action", 409);
  }

  // A page task does not generate a draft here. A page_update draft is a
  // diagnosis of an existing page, not page copy; when no draft exists the
  // agent writes from the recommendation and evidence.
  const draft = await latestReadyDraft(action);

  const design = await designProfileForSite(action.site.id, action.site.siteDeliveryConfig?.repoPath ?? null);
  const locales = route
    ? await pageVariantsFor(action.site.id, route, action.site.domain)
    : [];

  // Allocate the marker locally. A failed design or locale read must leave no empty task.
  const taskId = randomUUID();
  const prompt = buildWixPagePrompt({
    taskId,
    domain: action.site.domain,
    route: route ?? "(assigned before delivery)",
    language: action.site.siteProfile?.language ?? "en",
    country: action.site.siteProfile?.country ?? null,
    action: {
      title: action.title,
      recommendation: action.recommendation,
      primaryQuery: action.primaryQuery,
      kind: action.kind,
      evidence: action.evidence,
    },
    draft: draft
      ? {
          title: draft.title,
          metaTitle: draft.metaTitle,
          metaDescription: draft.metaDescription,
          markdown: draft.markdown,
        }
      : null,
    design: design
      ? {
          repoPath: design.repoPath ?? action.site.siteDeliveryConfig?.repoPath ?? null,
          palette: design.palette,
          fonts: design.fonts,
          notes: design.notes,
        }
      : action.site.siteDeliveryConfig?.repoPath
        ? { repoPath: action.site.siteDeliveryConfig.repoPath, palette: [], fonts: [], notes: "" }
        : null,
    liveUrl: `https://${action.site.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`,
    locales: locales.length > 0
      ? locales.map((variant) => ({ code: variant.code, route: variant.route, url: variant.url, isDefault: variant.isDefault }))
      : null,
    operatorInstructions: input.operatorInstructions,
  });
  return savePreparedTask(action, {
    id: taskId, siteId: action.siteId, actionId: action.id, actionRevision: action.revision,
    draftId: draft?.id ?? null, kind: "wix_page", title: action.title, goal: action.recommendation,
    prompt, repoPath: "", route, branch: null,
  }, input);
}

type Progress = {
  stage: string;
  startedAt: string;
  updatedAt: string;
  lines: Array<{ at: string; message: string }>;
  /** Lines older than the retained window, reported rather than hidden. */
  dropped: number;
};

const RETAINED_PROGRESS_LINES = 500;

async function flushProgress(taskId: string, worktreePath: string, progress: Progress): Promise<void> {
  progress.updatedAt = new Date().toISOString();
  const task = await db.agentTask.findUnique({ where: { id: taskId }, select: { result: true } });
  if (!task) return;
  await db.agentTask.updateMany({
    where: { id: taskId, status: "RUNNING", worktreePath },
    data: {
      result: {
        ...record(task.result),
        progress,
      } as never,
    },
  });
}

async function runAgent(command: string[], cwd: string, onOutput: (line: string) => void): Promise<string> {
  const timeouts = agentTimeouts({ batch: false });
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME,
        NODE_ENV: process.env.NODE_ENV,
        LANG: process.env.LANG ?? "C.UTF-8",
        TERM: process.env.TERM ?? "dumb",
        TMPDIR: "/tmp/opencode",
      },
    });
    let output = "";
    let buffer = "";
    let stderr = "";
    let finished = false;
    let inactivity: ReturnType<typeof setTimeout> | null = null;
    let maximum: ReturnType<typeof setTimeout> | null = null;
    const clear = () => {
      if (inactivity) clearTimeout(inactivity);
      if (maximum) clearTimeout(maximum);
      inactivity = null;
      maximum = null;
    };
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      clear();
      fn();
    };
    const reset = () => {
      if (finished) return;
      if (inactivity) clearTimeout(inactivity);
      inactivity = setTimeout(() => {
        child.kill("SIGTERM");
        finish(() => reject(new Error(`Agent produced no output for ${Math.round(timeouts.inactivityMs / 60_000)} minutes`)));
      }, timeouts.inactivityMs);
    };
    reset();
    maximum = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => reject(new Error(`Agent exceeded ${Math.round(timeouts.maxRuntimeMs / 60_000)} minutes`)));
    }, timeouts.maxRuntimeMs);
    child.once("error", (error) => finish(() => reject(error)));
    child.stdout?.on("data", (chunk: Buffer) => {
      reset();
      const text = chunk.toString("utf8");
      output = (output + text).slice(-1_000_000);
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const message = progressLineForEvent(line);
        if (message) onOutput(message);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      reset();
      stderr = (stderr + chunk.toString("utf8")).slice(-100_000);
    });
    child.once("close", (code) => finish(() => {
      if (code === 0) resolve(output);
      else reject(new Error(`Agent exited with code ${code ?? "unknown"}${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ""}`));
    }));
  });
}

export async function runWixPageTask(taskId: string) {
  const task = await db.agentTask.findUnique({
    where: { id: taskId },
    include: {
      action: { select: { title: true, recommendation: true, evidence: true, primaryQuery: true, kind: true } },
      site: { select: { domain: true, siteProfile: { select: { language: true, country: true } } } },
      draft: { select: { title: true, metaTitle: true, metaDescription: true, markdown: true } },
      messages: { where: { role: "HUMAN" }, orderBy: { createdAt: "asc" }, take: 20 },
    },
  });
  if (!task) throw new Error("Agent task not found");
  if (task.kind !== "wix_page") throw new Error(`Task ${task.id} is not a Wix page task`);
  if (!["READY", "CHANGES_REQUESTED"].includes(task.status)) {
    throw new Error(`Agent task is ${task.status}; only READY or CHANGES_REQUESTED tasks can run`);
  }

  const directory = path.join("/tmp/opencode", `wix-page-${task.id}-${randomUUID()}`);
  await mkdir(directory, { recursive: true });
  const followUps = task.messages
    .map((message) => message.content.trim())
    .filter((content) => content && !/^(go|ok|okay|yes|yep|do it|proceed)$/i.test(content))
    .slice(-10);
  const prompt = followUps.length > 0
    ? `${task.prompt}\n\nLATEST OPERATOR FOLLOW-UP\n${followUps.map((message) => `- ${message}`).join("\n")}`
    : task.prompt;

  const progress: Progress = {
    stage: "Starting agent",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lines: [{ at: new Date().toISOString(), message: `Workspace: ${directory}` }],
    dropped: 0,
  };
  await db.agentTask.update({
    where: { id: task.id, status: task.status, updatedAt: task.updatedAt },
    data: { status: "RUNNING", worktreePath: directory, startedAt: new Date(), errorCode: null },
  });
  const running = { id: task.id, status: "RUNNING", worktreePath: directory } as const;
  await flushProgress(task.id, directory, progress);

  let lastFlush = 0;
  const onOutput = (message: string) => {
    if (progress.lines.at(-1)?.message === message) return;
    progress.lines.push({ at: new Date().toISOString(), message });
    if (progress.lines.length > RETAINED_PROGRESS_LINES) {
      const overflow = progress.lines.length - RETAINED_PROGRESS_LINES;
      progress.lines.splice(0, overflow);
      progress.dropped += overflow;
    }
    const now = Date.now();
    if (now - lastFlush > 1_500) {
      lastFlush = now;
      void flushProgress(task.id, directory, progress).catch(() => undefined);
    }
  };

  try {
    const output = await runAgent([
      "opencode",
      "run",
      "--agent", "build",
      "--model", process.env.OPENCODE_AGENT_MODEL?.trim() || "openrouter/deepseek/deepseek-v4.1-flash-1017",
      "--format", "json",
      "--auto",
      "--title", `CrawlSEO page ${task.id}`,
      prompt,
    ], directory, onOutput);

    const designNotes = await readFile(path.join(directory, "design-notes.md"), "utf8").catch(() => "");
    if (designNotes.trim()) {
      await addAgentArtifact(task.id, { kind: "design_notes", content: designNotes.slice(0, 20_000) });
    }
    const navigation = await readFile(path.join(directory, "navigation.md"), "utf8").catch(() => "");
    if (navigation.trim()) {
      await addAgentArtifact(task.id, { kind: "navigation_notes", content: navigation.slice(0, 20_000) });
    }
    const navigationEdits = await readFile(path.join(directory, "navigation.json"), "utf8").catch(() => "");
    const variants = await pageVariantsFor(task.siteId, task.route ?? "/", task.site.domain);
    const multiLocale = variants.length > 1;
    const prepared: Array<PageVariant & { html: string; bytes: number; sha256: string }> = [];
    const problems: string[] = [];
    let reviewedNavigation = "null";
    try {
      reviewedNavigation = await prepareNavigationEdit(task.siteId, navigationEdits);
      if (reviewedNavigation.length > MAX_PAGE_BYTES) problems.push("navigation.json exceeds the review limit");
    } catch (error) {
      problems.push(`navigation.json: ${error instanceof Error ? error.message : "invalid edit"}`);
    }
    for (const variant of variants) {
      const file = multiLocale ? `page.${variant.code}.html` : "page.html";
      const html = await readFile(path.join(directory, file), "utf8").catch(() => "");
      if (!html.trim()) {
        problems.push(`${file} is missing`);
        continue;
      }
      const variantProblems = pageProblems(html, task.id);
      if (variantProblems.length > 0) {
        problems.push(...variantProblems.map((problem) => `${variant.code}: ${problem}`));
        continue;
      }
      prepared.push({ ...variant, html, bytes: Buffer.byteLength(html, "utf8"), sha256: sha256(html) });
    }
    if (problems.length > 0) {
      await addAgentMessage(task.id, `The page was not deliverable:\n- ${problems.join("\n- ")}`, "SYSTEM");
      return db.agentTask.update({
        where: running,
        data: {
          status: "CHANGES_REQUESTED",
          errorCode: "PAGE_HTML_INVALID",
          result: {
            ...record(task.result),
            progress: { ...progress, stage: "Page rejected" },
            pageProblems: problems,
          } as never,
        },
      });
    }

    // A rerun with no edit must supersede the previous navigation plan too.
    await addAgentArtifact(task.id, { kind: "navigation_edits", content: reviewedNavigation, maxChars: MAX_PAGE_BYTES });
    for (const variant of prepared) {
      const kind = variant.isDefault || !multiLocale ? "page_html" : `page_html:${variant.code}`;
      await addAgentArtifact(task.id, { kind, content: variant.html, maxChars: MAX_PAGE_BYTES });
    }
    const summary = prepared
      .map((variant) => `${variant.code} ${variant.route}: ${Math.round(variant.bytes / 1024)} KB`)
      .join(" · ");
    await addAgentMessage(
      task.id,
      `Page prepared in ${prepared.length} locale${prepared.length === 1 ? "" : "s"} — ${summary}. Review every locale, then approve to deliver all of them.`,
      "AGENT",
    );
    progress.stage = "Review ready";
    return db.agentTask.update({
      where: running,
      data: {
        status: "AWAITING_REVIEW",
        errorCode: null,
        result: {
          ...record(task.result),
          progress: { ...progress, stage: "Review ready" },
          pageHtmlSha256: prepared[0]?.sha256 ?? null,
          pageBytes: prepared.reduce((total, variant) => total + variant.bytes, 0),
          variants: prepared.map(({ html: _html, ...variant }) => variant),
          agentSummary: output.slice(-20_000),
        } as never,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Agent run failed";
    await flushProgress(task.id, directory, { ...progress, stage: "Failed" }).catch(() => undefined);
    await addAgentMessage(task.id, `Agent run failed: ${message.slice(0, 1_000)}`, "SYSTEM").catch(() => undefined);
    await db.agentTask.updateMany({
      where: running,
      data: { status: "FAILED", errorCode: message.slice(0, 120), completedAt: new Date() },
    });
    throw error;
  }
}
