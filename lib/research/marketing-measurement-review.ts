import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  marketingReviewPins, marketingReviewSelectorSchema,
  readMarketingReviewSelection, type MarketingReviewSnapshot,
} from "./marketing-review-pin";
import { resolveMarketingOwnerContext, type MarketingOwnerContextSource } from "./marketing-owner-context";

const nonblank = z.string().regex(/\S/);
const reviewResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("hold"), reason: nonblank }),
  z.strictObject({
    status: z.literal("reviewed"), snapshotBinding: z.string().regex(/^[0-9a-f]{64}$/),
    measure: nonblank, unit: nonblank,
  }),
]);

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
type Sources = {
  // Resolve the current effective records independently of the review or selector.
  loadCurrentContext: MarketingOwnerContextSource;
  reviewMeasurement: (snapshot: Immutable<MarketingReviewSnapshot>, snapshotBinding: string) => unknown | Promise<unknown>;
};

function freezeSnapshot<T>(value: T): Immutable<T> {
  if (value && typeof value === "object") {
    for (const descendant of Object.values(value)) freezeSnapshot(descendant);
    Object.freeze(value);
  }
  return value as Immutable<T>;
}

/** Private local issuer. Only server composition may supply the two sources.
 * The reviewer attests to the exact snapshot binding, unchanged measure and unit.
 * External authority is re-read, but is not transactional with local pin publication. */
export function marketingMeasurementReviews(historyRoot: string, pinRoot: string, sources: Sources) {
  const history = resolve(historyRoot);
  const pins = marketingReviewPins(history, pinRoot);
  const { loadCurrentContext, reviewMeasurement } = sources;

  return {
    async issue(rawSelector: unknown) {
      const selector = marketingReviewSelectorSchema.parse(rawSelector);
      const scope = Object.freeze(selector.scope);
      async function context() {
        const current = await resolveMarketingOwnerContext(loadCurrentContext, scope);
        if (current.authority.planRevision !== selector.planRevision)
          throw Error("Measurement review authority does not match expected plan");
        return current;
      }

      const { authority, digest } = await context();
      const subject = { ...authority, opportunity: selector.opportunity, historyVersion: selector.historyVersion };
      const { snapshot } = readMarketingReviewSelection(history, subject, digest);
      const snapshotBinding = createHash("sha256").update(JSON.stringify([snapshot, digest])).digest("hex");
      const review = reviewResult.parse(await reviewMeasurement(freezeSnapshot(snapshot), snapshotBinding));

      if ((await context()).digest !== digest) throw Error("Measurement review authority or context changed");
      if (review.status === "hold") {
        if (!isDeepStrictEqual(snapshot, readMarketingReviewSelection(history, subject, digest).snapshot))
          throw Error("Measurement review no longer matches original proposal");
        return review;
      }
      if (review.snapshotBinding !== snapshotBinding || review.measure !== snapshot.item.measure)
        throw Error("Measurement review does not bind the original snapshot and measure");

      // The pin adapter checks the exact selection again during synchronous publication.
      return pins.issue({ ...subject, unit: review.unit }, snapshot, digest);
    },
  };
}
