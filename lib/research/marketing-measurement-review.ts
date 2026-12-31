import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  marketingReviewAuthoritySchema, marketingReviewPins, marketingReviewSelectorSchema,
  readMarketingReviewSelection, type MarketingReviewSnapshot,
} from "./marketing-review-pin";

const currentAuthority = marketingReviewAuthoritySchema.extend({
  storyRevision: marketingReviewAuthoritySchema.shape.storyRevision.min(1),
});
const nonblank = z.string().regex(/\S/);
const reviewResult = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("hold"), reason: nonblank }),
  z.strictObject({
    status: z.literal("reviewed"), snapshotBinding: z.string().regex(/^[0-9a-f]{64}$/),
    measure: nonblank, unit: nonblank,
  }),
]);

type Scope = z.infer<typeof marketingReviewSelectorSchema>["scope"];
type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };
type Sources = {
  // Resolve this from the current authority record, including the accepted story.
  loadCurrentAuthority: (scope: Readonly<Scope>) => unknown | Promise<unknown>;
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
  const { loadCurrentAuthority, reviewMeasurement } = sources;

  return {
    async issue(rawSelector: unknown) {
      const selector = marketingReviewSelectorSchema.parse(rawSelector);
      const scope = Object.freeze(selector.scope);
      async function authority() {
        const current = currentAuthority.parse(await loadCurrentAuthority(scope));
        if (!isDeepStrictEqual(current.scope, scope) || current.planRevision !== selector.planRevision)
          throw Error("Measurement review authority does not match scope or expected plan");
        return current;
      }

      const initialAuthority = await authority();
      const subject = { ...initialAuthority, opportunity: selector.opportunity, historyVersion: selector.historyVersion };
      const { snapshot } = readMarketingReviewSelection(history, subject);
      const snapshotBinding = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const review = reviewResult.parse(await reviewMeasurement(freezeSnapshot(snapshot), snapshotBinding));

      if (!isDeepStrictEqual(initialAuthority, await authority())) throw Error("Measurement review authority changed");
      if (review.status === "hold") {
        if (!isDeepStrictEqual(snapshot, readMarketingReviewSelection(history, subject).snapshot))
          throw Error("Measurement review no longer matches original proposal");
        return review;
      }
      if (review.snapshotBinding !== snapshotBinding || review.measure !== snapshot.item.measure)
        throw Error("Measurement review does not bind the original snapshot and measure");

      // The pin adapter checks the exact selection again during synchronous publication.
      return pins.issue({ ...subject, unit: review.unit }, snapshot);
    },
  };
}
