import { parseArgs } from "node:util";

export class ResearchCliError extends Error {}

/** Both entry points require explicit authority before opening the database. */
export function researchArgs(argv: string[], command: "bundle" | "pipeline" | "opportunities" | "weekly") {
  const flags = command === "pipeline"
    ? ["refresh", "refresh-bundle", "refresh-job-map", "allow-partial"]
    : command === "opportunities"
      ? ["ai", "refresh", "allow-partial"]
      : command === "weekly"
        ? ["refresh"]
        : ["resume"];
  const strings = command === "weekly"
    ? ["site", "week", "approval", "out"]
    : command === "opportunities"
      ? ["site", "month", "approval", "out"]
      : ["site", "month", "approval", "country", "language"];
  if (command === "bundle") strings.push("keyword-queries", "serp-queries", "aeo-questions", "news-items", "cap-usd");
  const options: Record<string, { type: "string" | "boolean" }> = {};
  for (const name of [...flags, "dry-run", "execute", "json"]) options[name] = { type: "boolean" };
  for (const name of strings) options[name] = { type: "string" };
  try {
    const { values, tokens } = parseArgs({ args: argv, options, tokens: true });
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name)) throw new ResearchCliError(`duplicate option --${token.name}`);
      seen.add(token.name);
    }
    const value = (name: string) => {
      const raw = values[name];
      if (typeof raw !== "string") return undefined;
      if (!raw.trim()) throw new ResearchCliError(`--${name} requires a value`);
      return raw.trim();
    };
    const siteId = value("site");
    if (!siteId) throw new ResearchCliError("--site <siteId> is required");
    if (values.execute === values["dry-run"]) throw new ResearchCliError("choose exactly one of --dry-run or --execute");
    const mode = values.execute ? "execute" as const : "dry-run" as const;
    const approval = value("approval");
    if (mode === "execute" && command !== "weekly" && !approval) {
      throw new ResearchCliError("--execute requires --approval <owner-reference>");
    }
    const month = value("month");
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new ResearchCliError("--month must be YYYY-MM");
    }
    const week = value("week");
    if (week && !/^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(week)) {
      throw new ResearchCliError("--week must be YYYY-Www");
    }
    return {
      common: { siteId, month, week, mode, approval, country: value("country"), language: value("language") },
      flag: (name: string) => values[name] === true,
      value,
    };
  } catch (error) {
    throw new ResearchCliError(error instanceof Error ? error.message : String(error));
  }
}
