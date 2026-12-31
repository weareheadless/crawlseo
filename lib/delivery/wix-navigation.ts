import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

import { getSiteDeliveryConfig } from "@/lib/site-delivery/config";
import { rebuildComponentPacket } from "@/lib/delivery/wix-early-packet";

const BRIDGE_ROOT = process.env.WIX_BRIDGE_ROOT?.trim() || "/home/admin/wix-site-bridge";

/**
 * The navigation edit the agent decided, as exact string replacements.
 *
 * The agent picks the target and the link; the system applies the strings and
 * refuses an ambiguous one, because retyping a 32 KB minified component is a
 * copy error waiting to happen.
 */
export type NavigationPlan = {
  target: string;
  component: string;
  summary: string;
  edits: Array<{ find: string; replace: string }>;
};

export type NavigationApplyResult = {
  status: "applied" | "skipped";
  target: string | null;
  component: string | null;
  packets: Array<{ id: string; name: string; characters: number; readback: string; htmlSha256: string }>;
  reason?: string;
};

export function parseNavigationPlan(value: unknown): NavigationPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const target = typeof row.target === "string" ? row.target.trim() : "";
  const component = typeof row.component === "string" ? row.component.trim() : "";
  if (!target || !component || !Array.isArray(row.edits) || row.edits.length === 0) return null;
  const edits: NavigationPlan["edits"] = [];
  for (const edit of row.edits) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return null;
    const item = edit as Record<string, unknown>;
    if (
      typeof item.find !== "string" || !item.find ||
      typeof item.replace !== "string" || !item.replace ||
      item.find === item.replace
    ) return null;
    edits.push({ find: item.find, replace: item.replace });
  }
  return {
    target,
    component,
    summary: typeof row.summary === "string" ? row.summary : "",
    edits,
  };
}

/** Apply the plan's replacements, refusing a string that is missing or ambiguous. */
export function applyNavigationPlan(source: string, plan: NavigationPlan): string {
  let next = source;
  for (const [index, edit] of plan.edits.entries()) {
    const positions: number[] = [];
    let from = 0;
    while (true) {
      const position = next.indexOf(edit.find, from);
      if (position < 0) break;
      positions.push(position);
      from = position + 1;
    }
    if (positions.length !== 1) {
      throw new Error(`Navigation edit ${index + 1} matches ${positions.length} places; it must match exactly one`);
    }
    const offset = edit.replace.indexOf(edit.find);
    if (offset >= 0 && positions[0] >= offset && next.startsWith(edit.replace, positions[0] - offset)) {
      throw new Error(`Navigation edit ${index + 1} already contains the replacement; review the source again`);
    }
    next = next.replace(edit.find, () => edit.replace);
  }
  // A component source is a script; a syntax error would take the header down.
  new Function(next);
  return next;
}

async function componentForTarget(alias: string, target: string): Promise<string | null> {
  const siteRoot = path.resolve(BRIDGE_ROOT, "sites", alias);
  const relativeSite = path.relative(path.resolve(BRIDGE_ROOT, "sites"), siteRoot);
  if (!relativeSite || relativeSite.startsWith("..") || path.isAbsolute(relativeSite)) return null;
  const manifestPath = path.join(siteRoot, "site.manifest.json");
  const raw = await readFile(manifestPath, "utf8").catch(() => "");
  if (!raw) return null;
  try {
    const manifest = JSON.parse(raw) as { site?: { components?: Array<{ name?: string; source?: string }> } };
    const fileName = path.posix.basename(target);
    const matches = (manifest.site?.components ?? []).filter((entry) =>
      typeof entry.name === "string" && typeof entry.source === "string" &&
      path.posix.basename(entry.source) === fileName,
    );
    return matches.length === 1 ? matches[0]?.name ?? null : null;
  } catch {
    return null;
  }
}

const digest = (source: string) => createHash("sha256").update(source).digest("hex");

async function navigationSource(siteId: string, raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The navigation plan is not valid JSON");
  }
  const plan = parseNavigationPlan(value);
  if (!plan) throw new Error("The navigation plan is incomplete");

  const config = await getSiteDeliveryConfig(siteId);
  const repoPath = config?.repoPath?.trim();
  if (!config?.enabled || !repoPath) throw new Error("The site has no enabled connected repository");

  if (
    path.isAbsolute(plan.target) || plan.target.includes("\\") || plan.target.includes("\0") ||
    !/^src\/public\/custom-elements\/[^/]+\.js$/.test(plan.target)
  ) throw new Error("The target is not a safe custom element source path");

  const root = path.resolve(repoPath);
  const full = path.resolve(root, plan.target);
  const relative = path.relative(root, full);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("The target is outside the repository");
  }
  if (relative !== plan.target) {
    throw new Error("The target is not a custom element source");
  }

  const manifestedComponent = await componentForTarget(config.bridgeAlias, plan.target);
  if (!manifestedComponent || manifestedComponent !== plan.component) {
    throw new Error("The target and component do not match the site manifest");
  }

  const canonicalRoot = await realpath(root).catch(() => null);
  const canonicalFull = await realpath(full).catch(() => null);
  if (!canonicalRoot || !canonicalFull) {
    throw new Error("The target file does not exist");
  }
  const canonicalRelative = path.relative(canonicalRoot, canonicalFull);
  if (!canonicalRelative || canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative)) {
    throw new Error("The target resolves outside the repository");
  }
  if (canonicalFull !== path.resolve(canonicalRoot, relative)) {
    throw new Error("The target resolves to a different repository file");
  }

  const current = await readFile(full, "utf8").catch(() => "");
  if (!current) throw new Error("The target file does not exist");
  return { plan, current, full, canonicalFull, hashes: value as Record<string, unknown> };
}

/** Compute both hashes locally before review; ignore any supplied by the author. */
export async function prepareNavigationEdit(siteId: string, raw: string): Promise<string> {
  if (!raw.trim() || raw.trim() === "null") return "null";
  const { plan, current } = await navigationSource(siteId, raw);
  const next = applyNavigationPlan(current, plan);
  if (next === current) throw new Error("The navigation edits cancel each other out");
  return JSON.stringify({ ...plan, sourceSha256: digest(current), outputSha256: digest(next) });
}

/** Only the complete reviewed output can prove a previous write succeeded. */
export async function applyNavigationEdit(siteId: string, raw: string | null, beforeWrite: () => Promise<void>): Promise<NavigationApplyResult> {
  const skip = (reason: string): NavigationApplyResult => ({ status: "skipped", target: null, component: null, packets: [], reason });
  if (!raw?.trim() || raw.trim() === "null") return skip("the agent chose no repository edit");
  let source: Awaited<ReturnType<typeof navigationSource>>;
  try {
    source = await navigationSource(siteId, raw);
  } catch (error) {
    return skip(error instanceof Error ? error.message : "the edit could not be applied");
  }
  const { plan, current, full, canonicalFull, hashes } = source;
  const retry = digest(current) === hashes.outputSha256;
  if (!retry && digest(current) !== hashes.sourceSha256) return skip("The navigation source changed or needs a new review");
  const next = retry ? current : applyNavigationPlan(current, plan);
  if (digest(next) !== hashes.outputSha256) return skip("The navigation output differs from the reviewed edit");

  await beforeWrite();
  if (await realpath(full) !== canonicalFull || await readFile(full, "utf8") !== current) {
    return skip("The navigation source changed during approval");
  }
  if (!retry) await writeFile(full, next, "utf8");
  const rebuilt = await rebuildComponentPacket({ siteId, componentName: plan.component, source: next, beforeWrite });
  return {
    status: "applied",
    target: plan.target,
    component: plan.component,
    packets: rebuilt.packets,
    // A retry reports the truth: the repository already had this edit.
    ...(next === current ? { reason: "already applied" } : {}),
  };
}
