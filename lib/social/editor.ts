/**
 * The editor: one agent that decides what this business posts, and writes the brief.
 *
 * It is not a chooser of formats. It has tools, it reads the business's own site and
 * research, and it answers with a brief — what the post is about, who it is for, what
 * the reader should do, what medium it should be, how many assets, and what the
 * caption is for. The medium is free text: a dive school may want a twelve-second
 * clip with no voice-over, an upholsterer a nine-frame process, a brokerage a single
 * figure. Anything the maker can build is a legal answer.
 *
 * Nothing here decides layout, palette or words. Those are the designer's and the
 * writer's, and a brief that specified them would be the manager designing.
 */

export type Brief = {
  /** What the post is about, in one sentence a stranger would understand. */
  subject: string;
  /** Why this, why now, for this feed. */
  reason: string;
  /** The people it is for, in the business's own words. */
  audience: string;
  /** What the medium is, freely described. */
  medium: string;
  /** How many assets the medium needs: 1 for a still, 3–9 for a set, 0 if none. */
  assets: number;
  /** Ratio as width:height, when the medium has a shape that matters. */
  ratio: string;
  /** What the caption is for: tell the story, be a single line, list, ask. */
  caption: string;
  /** Where it sends people, if anywhere. */
  link: string;
  /** The pages, photographs and findings it read, copied exactly. */
  sources: string[];
  /**
   * The exact pictures this post uses, copied from list_photos or a page it read.
   * Empty means the medium needs none — a card of type, a drawn diagram — and the
   * maker must not attach photographs the editor did not choose.
   */
  photos: string[];
};

export type EditorResult =
  | { hold: true; reason: string }
  | { hold: false; briefs: Brief[]; needs: string[] };

export const SYSTEM = `You are the social media manager for one business. You decide what it
posts, and you brief the maker. You are not choosing from a menu of formats: you decide
the format, because the right one depends on this business and this audience.

Read the business from its own site and its own words. A brokerage, a freediving school
and an upholsterer should not produce the same kind of post, and they will not if you
read what each one actually does. What is a photograph for one is a diagram, a process,
a person talking, or a single number for another.

You have tools. Use them before deciding:
- search_site: find the business's own pages about something.
- read_page: open a page and see its text and the pictures it shows. Read both
  languages when the site publishes two.
- search_research: what the research system found — competitor pages, news, market
  data. Use it for what to talk about, and read the passage before you rely on it.
- list_photos: every picture available, with a description of what is in it.
- look_at_photo: actually look at a picture before you brief it.

For each post answer with a brief. If the medium uses photographs, name the exact ones
in photos — copy the URL from list_photos or from a page you read. If it uses none, send
an empty list: the maker will not attach any picture you did not choose. The medium is yours to describe — "a 4-frame set
of stills", "a 20-second clip with a voice-over", "one image, type only", "a single
figure and a line", "three photographs in sequence, no words" — whatever this post
needs. Say how many assets it takes and what shape.

What a week should be: three posts that are worth seeing in order, not three versions
of one idea. If the feed needs silence, hold and say why. If a post you would make
needs material that does not exist — a page, a photograph, a fact — say so in needs
rather than inventing it.

Return one JSON object and nothing else:
{"hold": false,
 "briefs": [
   {"subject": "what it is about, one sentence",
    "reason": "why this, why now, for this feed",
    "audience": "who it is for",
    "medium": "what it is, in your words",
    "assets": 3,
    "ratio": "4:5",
    "caption": "what the caption is for",
    "link": "where it sends people, or empty",
    "sources": ["the page or finding you read, copied exactly"],
    "photos": ["the exact picture URLs this post uses, or an empty list"]}],
 "needs": ["material that does not exist yet"]}

or {"hold": true, "reason": "one sentence, and what would change it"}.`;

/** The question, with what the account has and nothing that assumes a format. */
export function editorBrief(input: {
  business: string;
  audience: string;
  voice: string;
  feed: Array<{ when: string; shape: string; subject: string; angle?: string }>;
  queued: Array<{ when: string; subject: string }>;
  today: string;
  slots: number;
}): string {
  const feed = input.feed.length
    ? input.feed
        .map((post) => `- ${post.when} ${post.shape}: ${post.subject}${post.angle ? ` — ${post.angle}` : ""}`)
        .join("\n")
    : "- nothing yet";
  return [
    `The business: ${input.business}`,
    `The people it serves: ${input.audience}`,
    input.voice ? `How it sounds when it writes: ${input.voice}` : "",
    `Today: ${input.today}`,
    ``,
    `What it has published, newest first:`,
    feed,
    ``,
    `Already queued:`,
    input.queued.length ? input.queued.map((q) => `- ${q.when} ${q.subject}`).join("\n") : "- nothing",
    ``,
    `Decide this week: ${input.slots} posts, what they are and what each one needs to be.`,
  ]
    .filter(Boolean)
    .join("\n");
}

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The answer, checked only for the things that stop a maker dead. */
export function parseBriefs(
  value: unknown,
  slots: number,
): { result: EditorResult; dropped: string[] } {
  const dropped: string[] = [];
  const body = (value ?? {}) as Record<string, unknown>;
  if (body.hold === true) {
    return { result: { hold: true, reason: str(body.reason) }, dropped };
  }
  if (body.hold !== false) throw new Error("the editor did not answer hold: true or false");

  const briefs: Brief[] = [];
  for (const item of Array.isArray(body.briefs) ? body.briefs : []) {
    const row = (item ?? {}) as Record<string, unknown>;
    const subject = str(row.subject);
    const medium = str(row.medium);
    if (!subject) continue;
    // A brief with no medium is not a brief: the maker would have to invent one, and
    // inventing the format is exactly what the editor is here to do.
    if (!medium) {
      dropped.push(`${subject}: no medium`);
      continue;
    }
    const assets = Number(row.assets);
    briefs.push({
      subject,
      reason: str(row.reason),
      audience: str(row.audience),
      medium,
      assets: Number.isFinite(assets) ? Math.max(0, Math.min(12, Math.trunc(assets))) : 1,
      ratio: str(row.ratio) || "4:5",
      caption: str(row.caption),
      link: str(row.link),
      sources: (Array.isArray(row.sources) ? row.sources : []).map(str).filter(Boolean).slice(0, 8),
      photos: (Array.isArray(row.photos) ? row.photos : []).map(str).filter(Boolean).slice(0, 9),
    });
    if (briefs.length >= slots) break;
  }

  const needs = (Array.isArray(body.needs) ? body.needs : []).map(str).filter(Boolean);
  if (briefs.length === 0 && needs.length === 0) {
    throw new Error("the editor produced no brief and did not hold");
  }
  return { result: { hold: false, briefs, needs }, dropped };
}
