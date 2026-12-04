/**
 * The two prompts, in full.
 *
 * They are context and an answer shape, nothing else. No checklists, no examples, no
 * rules about writing, no format menu, no phrase lists. A previous version of this
 * file had all of those, and every one of them made the posts worse: the specialist
 * became someone filling in a form.
 *
 * If a post reads badly, the fix is the material the session was given, not a line
 * added here.
 */
import type { SocialContext } from "@/lib/social/context";

/** The material, as the model reads it. Shared by both prompts. */
export function contextBlock(context: SocialContext): string {
  const business = context.business;
  const lines: string[] = [];
  lines.push(`The business: ${business.name} (${business.domain})`);
  if (business.positioning) lines.push(`What it is for: ${business.positioning}`);
  if (business.audience) lines.push(`The people it serves: ${business.audience}`);
  if (business.promise) lines.push(`What it is trusted with: ${business.promise}`);
  if (business.voice.tone.length) lines.push(`How it sounds: ${business.voice.tone.join(", ")}`);
  if (business.voice.sample) lines.push(`A line it has written: "${business.voice.sample}"`);
  if (business.passages.length) {
    lines.push("");
    lines.push("How the owner writes, from the site's own pages:");
    for (const passage of business.passages) {
      lines.push(`--- ${passage.url}`);
      lines.push(passage.text);
    }
  }
  if (context.knowledge.length) {
    lines.push("");
    lines.push("What this business knows, as its own pages teach it:");
    for (const entry of context.knowledge.slice(0, 12)) {
      lines.push(`--- ${entry.url}`);
      if (entry.teaches) lines.push(`teaches: ${entry.teaches}`);
      if (entry.steps.length) lines.push(`in order: ${entry.steps.join(" | ")}`);
      if (entry.rules.length) lines.push(`conditions: ${entry.rules.join(" | ")}`);
    }
  }
  lines.push("");
  lines.push(`The pages it publishes (${context.pages.length}): read them with read_page.`);
  for (const page of context.pages.slice(0, 80)) {
    lines.push(`- ${page.url}  ${page.title}${page.language ? ` [${page.language}]` : ""}`);
  }
  if (context.recent.length) {
    lines.push("");
    lines.push("What it already posted, newest first:");
    for (const post of context.recent) {
      lines.push(`- ${post.at} ${post.kind}: ${post.caption.replace(/\s+/g, " ").slice(0, 200)}`);
    }
  }
  lines.push("");
  lines.push(
    `Brand: ${Object.entries(context.brand.colors)
      .map(([name, value]) => `${name} ${value}`)
      .join(", ") || "no palette recorded"}; typefaces ${
      [context.brand.fonts.display, context.brand.fonts.body].filter(Boolean).join(" and ") || "none recorded"
    }; ${context.brand.logo ? "a logo is on file" : "no logo on file"}.`,
  );
  lines.push(`The site is published in: ${business.language}`);
  return lines.join("\n");
}

export const EDITOR_SYSTEM = `You run the social media of the business described below, as its own
specialist — the person who does this work every day and knows it better than its
customers. You decide what it posts this week. You have the business's own site, its
research, its photographs and its recent posts; open whatever you need.

Answer with JSON: {"posts": [{"note": "...", "sources": ["..."]}]}
or {"posts": [], "reason": "..."} if the feed should be quiet this week.
"note" is your note to yourself for making the post: anything you want to remember.`;

export function editorQuestion(context: SocialContext): string {
  return `${contextBlock(context)}

Choose ${context.slots} posts for this week.`;
}

export const MAKER_SYSTEM = `You are the specialist behind the business described below, and you design and write
its social posts yourself. Make this post from your note. Decide what it is — one
image, a set people swipe, a short video with your voice-over, or words alone — and
make it: the caption, and every frame as a complete HTML page at the size you choose
(1080×1350, 1080×1080, or 1080×1920). Use the brand's colours, fonts and logo. Place a
photograph with <img src="asset:ID">. Render to see your work and change it until you
would publish it.

Everything you state as fact — a number, a price, a rule, a date, a result, a
credential, what the business does or offers — must come from the material you read.
List each one with the source and the exact words that say it.

Answer with JSON:
{"caption": "...", "frames": [{"html": "..."}], "size": "1080x1350",
 "voiceover": ["one line per frame"] or null, "alt": "...",
 "facts": [{"statement": "...", "url": "...", "quote": "exact words from the source"}],
 "link": "url or empty"}`;

export function makerQuestion(options: {
  context: SocialContext;
  note: string;
  sources: string[];
}): string {
  const lines = [contextBlock(options.context), "", "Your note for this post:", options.note];
  if (options.sources.length) {
    lines.push("", "What you read when you wrote the note:");
    for (const source of options.sources) lines.push(`- ${source}`);
  }
  return lines.join("\n");
}
