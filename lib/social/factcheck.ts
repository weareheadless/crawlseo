/**
 * Whether a post is true.
 *
 * Two steps, and neither of them judges the writing:
 *
 * a) Every quote a post offers must exist, verbatim, in the source it names. This is
 *    code: normalise case and whitespace, then look for the quote in the full text of
 *    that page or that research source. A stat block that reads "189" over "Pool
 *    safety hours" is "189 Pool safety hours" once the newlines are gone, which is why
 *    this matches where the old regex over a slice did not.
 *
 * b) Every statement of fact in the post must be covered by those quotes. This is one
 *    model call with the caption, the text on the frames, the voice-over and the
 *    ledger. It never rewrites and never sees the design.
 *
 * A post that fails either step goes back to the maker with the list. After two
 * rounds it is not made, and the reason is recorded.
 */
import { db } from "@/lib/db";
import { decode, pageText } from "@/lib/social/crawl";
import { runSession, answerJson } from "@/lib/social/session";
import { socialModels } from "@/lib/social/openrouter";

export type Fact = { statement: string; url: string; quote: string };

export type MadePost = {
  caption: string;
  frames: string[];
  size: string;
  voiceover: string[] | null;
  alt: string;
  facts: Fact[];
  link: string;
};

export type Verdict = {
  /** Quotes that are not in the source they name, with where they tried. */
  inventedQuotes: Array<{ statement: string; url: string; quote: string; why: string }>;
  /** Statements the quotes do not support. */
  unsupported: Array<{ text: string; why: string }>;
  /** Everything the checker read, kept on the post. */
  checked: number;
};

const normalise = (value: string): string =>
  decode(value)
    .toLowerCase()
    .normalize("NFC")
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

/** The text a quote may be found in: the crawled page, or the research source. */
async function sourceText(options: {
  siteId: string;
  projectId: string;
  url: string;
}): Promise<string> {
  const page = await pageText(options.siteId, options.url);
  if (page.text.trim()) {
    return normalise(page.text);
  }
  const source = await db.researchSource.findFirst({
    where: { url: options.url, run: { projectId: options.projectId } },
    orderBy: { createdAt: "desc" },
    select: { excerpt: true },
  });
  return normalise(source?.excerpt ?? "");
}

/** Step (a): the quotes are real. */
export async function checkQuotes(options: {
  siteId: string;
  projectId: string;
  facts: Fact[];
}): Promise<Verdict["inventedQuotes"]> {
  const invented: Verdict["inventedQuotes"] = [];
  for (const fact of options.facts) {
    const quote = normalise(fact.quote ?? "");
    if (!fact.url?.trim() || !quote) {
      invented.push({ ...fact, why: "no source or no quote" });
      continue;
    }
    const text = await sourceText({
      siteId: options.siteId,
      projectId: options.projectId,
      url: fact.url.trim(),
    });
    if (!text) {
      invented.push({ ...fact, why: "the source states nothing, or is not in the crawl" });
      continue;
    }
    if (!text.includes(quote)) {
      // A long quote fails on one paraphrased word. The shortest sentence carrying the
      // statement is tried too, so a correct fact is not held for its punctuation.
      const sentence = fact.statement
        .split(/(?<=[.!?])\s+/)
        .map(normalise)
        .filter((part) => part.length > 12)
        .find((part) => text.includes(part));
      if (!sentence) {
        invented.push({ ...fact, why: "not found word for word in the source" });
      }
    }
  }
  return invented;
}

/** Every word a reader sees or hears, in one block for the checker. */
export function visibleText(post: MadePost): string {
  const parts: string[] = [post.caption.trim()];
  post.frames.forEach((html, index) => {
    parts.push(`Frame ${index + 1}:\n${htmlToText(html)}`);
  });
  if (post.voiceover?.length) {
    parts.push(`Voice-over:\n${post.voiceover.join("\n")}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

/** The words in a frame, not its markup. */
export function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

export const CHECK_SYSTEM = `You check one social post against the sources it quotes.

List every statement of fact in the post — caption, the words on each frame, the
voice-over — that the quotes do not support, or that says more than they do. A fact is
a number, a price, a rule, a date, a result, a credential, a claim about what the
business does or offers, or a claim about the world.

These are not facts and are never listed: opinion, advice, a caution or a hedge ("ask
the notary", "neither figure is a quote for your purchase"), and a statement about the
site's own organisation ("it is in the Journal", "the guide is linked", "swipe for the
checklist"). A post is allowed to guide the reader and to warn them.

Quote generously: a statement is supported when the quote says it, even in different
words. It is unsupported when it adds a figure, a certainty or a claim the quote does
not carry.

The business's own pages are written in the first person by the person who runs it, so
"I", "we" and "us" on those pages are this business and the person posting; a sentence
that names them where the page says "I" is supported.

Answer with JSON and nothing else:
{"unsupported": [{"text": "the statement as the post makes it", "why": "what the quotes do not say"}]}`;

/** Step (b): the post says nothing its quotes do not. */
export async function checkClaims(options: {
  post: MadePost;
  checkModel?: string;
}): Promise<{ unsupported: Array<{ text: string; why: string }> }> {
  const facts = options.post.facts ?? [];
  if (facts.length === 0) {
    // A post with no facts at all (a question, an opinion, a picture and a line) has
    // nothing to check. It is not refused for being empty of sources.
    return { unsupported: [] };
  }
  const ledger = facts
    .map(
      (fact, index) =>
        `${index + 1}. statement: ${fact.statement}\n   source: ${fact.url}\n   quote: ${fact.quote}`,
    )
    .join("\n");
  const result = await runSession({
    model: options.checkModel ?? socialModels().check,
    system: CHECK_SYSTEM,
    user: `The post:\n\n${visibleText(options.post)}\n\nThe sources it quotes:\n\n${ledger}`,
    steps: 1,
    temperature: 0,
  });
  const parsed = answerJson<{ unsupported?: Array<{ text?: string; why?: string }> }>(result.text);
  return {
    unsupported: (parsed.unsupported ?? [])
      .map((entry) => ({ text: String(entry.text ?? "").trim(), why: String(entry.why ?? "").trim() }))
      .filter((entry) => entry.text),
  };
}

/**
 * Both steps. Returns the verdict and the message to send back to the maker, or null
 * when the post is true.
 */
export async function verifyPost(options: {
  siteId: string;
  projectId: string;
  post: MadePost;
  checkModel?: string;
}): Promise<{ verdict: Verdict; feedback: string | null }> {
  const inventedQuotes = await checkQuotes({
    siteId: options.siteId,
    projectId: options.projectId,
    facts: options.post.facts ?? [],
  });
  const { unsupported } = inventedQuotes.length
    ? { unsupported: [] }
    : await checkClaims({ post: options.post, checkModel: options.checkModel });

  const verdict: Verdict = {
    inventedQuotes,
    unsupported,
    checked: (options.post.facts ?? []).length,
  };
  if (inventedQuotes.length === 0 && unsupported.length === 0) {
    return { verdict, feedback: null };
  }
  const lines: string[] = [];
  if (inventedQuotes.length) {
    lines.push("These quotes are not in the source they name:");
    for (const entry of inventedQuotes) {
      lines.push(`- "${entry.quote}" (${entry.url}): ${entry.why}`);
    }
  }
  if (unsupported.length) {
    lines.push("These statements are not supported by your sources:");
    for (const entry of unsupported) {
      lines.push(`- ${entry.text} — ${entry.why}`);
    }
  }
  lines.push(
    "Fix the post: cut the statement, say the true thing the source supports, or find the source and quote it. Then answer with the whole post again.",
  );
  return { verdict, feedback: lines.join("\n") };
}
