import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  confirmMarketingPlan, marketingConfirmationAuthoritySchema, marketingConfirmationCommandSchema,
  marketingProposalPinSchema, reviewedMarketingSelection,
} from "./marketing-confirmation";
import { historyStore, type History } from "./marketing-cycle";
import { marketingReviewAuthoritySchema } from "./marketing-owner-context";

export { marketingReviewAuthoritySchema } from "./marketing-owner-context";

const text = z.string().regex(/\S/);
const id = text.refine(value => value === value.trim());
const wahId = z.string().min(1).max(200).regex(/^[^:\s]+$/);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const historyVersion = revision.min(1);
const context = z.strictObject({ contextRevision: revision, storyRevision: revision });
const scope = z.strictObject({ business: wahId, project: id, site: id });
const owner = z.strictObject({ actorId: wahId, organizationId: wahId, designationId: wahId });
export const marketingReviewSelectorSchema = z.strictObject({ scope, historyVersion, planRevision: revision, opportunity: id });
const reviewSubject = marketingReviewAuthoritySchema.extend({
  historyVersion, opportunity: id,
});
const producerRequest = reviewSubject.extend({ unit: text });

const proposedItem = z.strictObject({
  id, revision: revision.min(1), cycle: id, proposalIndex: revision, status: z.literal("proposed"),
  dependsOn: z.array(id), reasoning: text, cutoff: z.string().datetime({ offset: true }), contributors: z.array(id),
  planRevision: revision, objective: text, proposal: marketingProposalPinSchema.shape.proposal,
  measure: text,
});
const item = proposedItem.extend({ unit: text });
const evidence = z.strictObject({
  source: id, label: text, cycle: id, date: text.optional(),
  url: z.string().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }).optional(),
});
const ownerReview = context.extend({
  scope, owner, historyVersion, planRevision: revision, status: z.literal("reviewed"),
  items: z.tuple([item]), evidence: z.array(evidence),
});
const binding = z.string().regex(/^[0-9a-f]{64}$/);
const pinRecord = z.strictObject({ review: ownerReview, pin: marketingProposalPinSchema, binding });
const fileId = z.strictObject({ device: z.string().regex(/^\d+$/), inode: z.string().regex(/^\d+$/) });
const fileBody = z.strictObject({ format: z.literal("marketing-review-pin/2"), file: fileId, record: pinRecord });
const envelope = fileBody.extend({ checksum: z.string().regex(/^[0-9a-f]{64}$/) });
const localAuthority = marketingConfirmationAuthoritySchema.extend({ organizationId: wahId });

export type MarketingReviewPinRequest = z.infer<typeof producerRequest>;
export type MarketingOwnerReview = z.infer<typeof ownerReview>;
export type MarketingPinnedConfirmationAuthority = z.infer<typeof localAuthority>;
type PinRecord = z.infer<typeof pinRecord>;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fileIdentity = (stat: { dev: bigint; ino: bigint }) => ({ device: String(stat.dev), inode: String(stat.ino) });
const errno = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;

function keyPath(root: string, { business, project, site }: z.infer<typeof scope>, version: number, opportunity: string) {
  return join(root, `marketing-review-pin.${digest([business, project, site, version, opportunity])}.json`);
}

function withPrivateDirectory<T>(root: string, operation: (dir: number) => T): T {
  const dir = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(dir);
    if (stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700)
      throw Error("Review pin directory must be private and locally owned");
    return operation(dir);
  } finally {
    closeSync(dir);
  }
}

function readPin(target: string): PinRecord | undefined {
  // O_NONBLOCK prevents a malformed non-regular entry from blocking before fstat.
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errno(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || Number(stat.uid) !== process.geteuid?.() || (Number(stat.mode) & 0o7777) !== 0o600)
      throw Error("Invalid private review pin file");
    const raw = readFileSync(fd, "utf8");
    const saved = envelope.parse(JSON.parse(raw));
    const { checksum, ...body } = saved;
    if (raw !== JSON.stringify(saved) || checksum !== digest(body) ||
        !isDeepStrictEqual(body.file, fileIdentity(stat)) ||
        !isDeepStrictEqual(body.file, fileIdentity(lstatSync(target, { bigint: true }))))
      throw Error("Corrupt or replaced review pin");
    return body.record;
  } finally {
    closeSync(fd);
  }
}

function createPin(root: string, target: string, record: PinRecord) {
  const temp = join(root, `.review-pin-${randomUUID()}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    const body = fileBody.parse({ format: "marketing-review-pin/2", file: fileIdentity(fstatSync(fd, { bigint: true })), record });
    writeFileSync(fd, JSON.stringify({ ...body, checksum: digest(body) }));
    fsyncSync(fd);
    try {
      linkSync(temp, target); // Atomic no-replace publication on the same filesystem.
    } catch (error) {
      if (!errno(error, "EEXIST")) throw error;
    }
  } finally {
    try { closeSync(fd); } finally { unlinkSync(temp); }
  }
}

/** Read the same unit-free proposal and original evidence used for the persisted pin. */
export function readMarketingReviewSelection(historyRoot: string, request: z.infer<typeof reviewSubject>,
  expectedOwnerContextDigest: string) {
  binding.parse(expectedOwnerContextDigest);
  const { scope, owner, historyVersion, planRevision } = request;
  const mapping = { ...scope, owner: owner.actorId };
  const { version, history } = historyStore(historyRoot, mapping).load();
  if (!history || version !== historyVersion || history.team.planRevision !== planRevision)
    throw Error("Expected review head moved");
  return originalMarketingReview(history, request, expectedOwnerContextDigest);
}

export function originalMarketingReview(history: History, request: z.infer<typeof reviewSubject>, expectedOwnerContextDigest: string) {
  const { scope, owner, contextRevision, storyRevision, opportunity, historyVersion, planRevision } = request;
  if (history.team.planRevision !== planRevision) throw Error("Wrong original plan revision");
  const mapping = { ...scope, owner: owner.actorId };
  const { selected, item, evidence: cycleEvidence } =
    reviewedMarketingSelection(history, mapping, historyVersion, opportunity, expectedOwnerContextDigest);
  // Only the selected item's display evidence, not raw history, context, or other items.
  const required = new Set(selected.proposal.sources.filter(source => source !== "context"));
  const originals = cycleEvidence.filter(entry => required.has(entry.source));
  if (new Set(originals.map(entry => entry.source)).size !== originals.length)
    throw Error("Ambiguous original evidence");
  if (originals.length !== required.size) throw Error("Missing original evidence");
  return {
    selected,
    snapshot: {
      scope, owner, contextRevision, storyRevision, historyVersion, planRevision, opportunity,
      item: proposedItem.parse({ ...item, proposal: selected.proposal, measure: selected.metric }),
      evidence: z.array(evidence).parse(originals.map(entry => ({ ...entry, cycle: selected.cycle }))),
    },
  };
}

export type MarketingReviewSnapshot = ReturnType<typeof readMarketingReviewSelection>["snapshot"];

function snapshot(historyRoot: string, request: MarketingReviewPinRequest, expected: MarketingReviewSnapshot | undefined,
  expectedOwnerContextDigest: string): PinRecord {
  const { selected, snapshot: current } = readMarketingReviewSelection(historyRoot, request, expectedOwnerContextDigest);
  if (expected && !isDeepStrictEqual(current, expected)) throw Error("Measurement review no longer matches original proposal");
  const { scope, owner, contextRevision, storyRevision, historyVersion, planRevision, item, evidence } = current;
  const { unit } = request;
  return pinRecord.parse({
    binding: expectedOwnerContextDigest,
    pin: { ...selected, unit, scope: { ...scope, owner: owner.actorId }, designationId: owner.designationId, contextRevision, storyRevision },
    review: {
      scope, owner, contextRevision, storyRevision, historyVersion, planRevision, status: "reviewed",
      items: [{ ...item, unit }],
      evidence,
    },
  });
}

/** Private local adapter. Both paths and all producer inputs are trusted server
 * inputs. pinRoot must already exist under trusted ancestors on a local filesystem
 * with hard links and directory fsync. Never expose these methods as request handlers. */
export function marketingReviewPins(historyRoot: string, pinRoot: string) {
  const root = resolve(pinRoot);
  const history = resolve(historyRoot);
  return {
    issue(rawProducerRequest: unknown, reviewedSnapshot: MarketingReviewSnapshot | undefined, expectedOwnerContextDigest: string): MarketingOwnerReview {
      const request = producerRequest.parse(rawProducerRequest);
      const target = keyPath(root, request.scope, request.historyVersion, request.opportunity);
      return withPrivateDirectory(root, dir => {
        const expected = snapshot(history, request, reviewedSnapshot, expectedOwnerContextDigest);
        let saved = readPin(target);
        if (!saved) {
          createPin(root, target, expected);
          saved = readPin(target);
        }
        if (!saved) throw Error("Missing review pin after publication");
        if (!isDeepStrictEqual(saved, expected)) throw Error("Conflicting review pin");
        fsyncSync(dir);
        if (!isDeepStrictEqual(saved, snapshot(history, request, reviewedSnapshot, expectedOwnerContextDigest)))
          throw Error("Review changed during pin publication");
        return saved.review;
      });
    },

    confirm(rawTrustedAuthority: unknown, rawCommand: unknown): ReturnType<typeof confirmMarketingPlan> {
      const authority = localAuthority.parse(rawTrustedAuthority);
      const { organizationId } = authority;
      const command = marketingConfirmationCommandSchema.parse(rawCommand);
      const { owner: actorId, ...scope } = authority.scope;
      if (!isDeepStrictEqual(scope, command.scope)) throw Error("Wrong confirmation scope");
      // Only the base contract can acknowledge a historical confirmation. Without
      // a pin it cannot write, and compares the exact command and authority
      // (including the independently resolved organization) to its receipt.
      if (historyStore(history, authority.scope).load().version !== command.historyVersion)
        return confirmMarketingPlan(history, authority, command);

      return withPrivateDirectory(root, dir => {
        const target = keyPath(root, scope, command.historyVersion, command.opportunity);
        const saved = readPin(target);
        if (!saved) throw Error("Missing original review pin");
        const { pin, review } = saved;
        if (review.owner.organizationId !== organizationId) throw Error("Wrong confirmation organization");
        if (!isDeepStrictEqual(review.scope, scope) || review.historyVersion !== command.historyVersion ||
            review.items[0].id !== command.opportunity || review.owner.actorId !== actorId ||
            review.owner.designationId !== authority.designationId ||
            review.contextRevision !== authority.contextRevision || review.storyRevision !== authority.storyRevision)
          throw Error("Review pin does not match confirmation authority or key");
        fsyncSync(dir);
        const expected = snapshot(history, {
          scope: review.scope, owner: review.owner, contextRevision: review.contextRevision,
          storyRevision: review.storyRevision, historyVersion: review.historyVersion, planRevision: review.planRevision,
          opportunity: review.items[0].id, unit: review.items[0].unit,
        }, undefined, saved.binding);
        if (!isDeepStrictEqual(saved, expected)) throw Error("Review no longer matches original pin");
        return confirmMarketingPlan(history, authority, command, pin, saved.binding);
      });
    },
  };
}
