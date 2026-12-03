/**
 * Where a play claims it will land, and where the click forecast says it lands.
 *
 * These are two different numbers and the difference is the point.
 *
 * `TARGET_POSITION` is the *ambition*: the position a good outcome for this kind of
 * play reaches (#3 for a winnable-rank play). It belongs on the card, because it is
 * the answer to "what are we going for".
 *
 * The forecast is not that. It multiplies a click curve, and the curve is a
 * staircase (`ctrCurve`), not a slope: measured 2026-12-03,
 *
 *     #2 15%  #3 15%    -> one place from 3 to 2 is +0%
 *     #3 15%  #4  8%    -> one place from 4 to 3 is +88%
 *     #5  8%  #6  4%    -> one place from 6 to 5 is +100%
 *     #6  4%  #10 4%    -> four places from 10 to 6 is +0%
 *
 * So the forecast is a step function selected by the target, and aiming a forecast at
 * a position two bands away prices two unseen jumps as if both were known. O1 only
 * detects positions 4–10 and always claimed #3, which is the 4–10 band to #3: a
 * 4.7× CTR claim from a rank move `rankDistanceFactor` itself scores at 0.75.
 *
 * This module answers the forecast question instead: what is the next position at
 * which the declared curve actually pays more than it does today. That is one band,
 * one step, one claim a client can check against Search Console in ninety days.
 *
 * It deliberately does not smooth the curve. Interpolating inside a band would make
 * #6 and #9 different numbers, which is a nicer-looking answer to a question nobody
 * asked — the forecast would still be a guess, and now a less auditable one. The
 * honest pair is "one band up, here is the range it lands in".
 */

import { ctrCurve } from "@/lib/funnel/impact";

/**
 * The next position, at or above `currentPosition`, where the declared curve pays
 * more. Returns `null` when no improvement exists above the current position, so a
 * caller cannot accidentally forecast zero upside as a real number.
 *
 * Walks the actual curve rather than repeating its bands, so if the curve is ever
 * changed this answers the new question without a second table to keep in step.
 */
export function nextPayingPosition(currentPosition: number | null): number | null {
  if (currentPosition == null || currentPosition <= 1) return null;
  const current = ctrCurve(currentPosition);
  if (current == null) return null;
  const highest = Math.ceil(currentPosition) - 1;
  for (let candidate = highest; candidate >= 1; candidate -= 1) {
    const ctr = ctrCurve(candidate);
    if (ctr != null && ctr > current + Number.EPSILON) return candidate;
  }
  return null;
}

/**
 * The band floor a forecast should be read against, for the low end of the range.
 *
 * A band is a range of positions with one declared CTR, so the honest low case is
 * the far edge of the band the target sits in: reaching it is the minimum the target
 * claims. `null` when the curve gives the target no band of its own.
 */
export function bandFloor(position: number | null): number | null {
  if (position == null || position <= 0) return null;
  const ctr = ctrCurve(position);
  if (ctr == null) return null;
  let floor = Math.floor(position);
  // Walk down while the curve still pays the same; the last one is the band floor.
  while (floor > 1 && ctrCurve(floor - 1) === ctr) floor -= 1;
  return floor;
}
