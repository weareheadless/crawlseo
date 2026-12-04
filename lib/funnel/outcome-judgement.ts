import { chatJson } from "@/lib/ai/chat";
import { contentWriterConfig } from "@/lib/ai-seo/writer";

/**
 * The judgement call: did the work we shipped move anything?
 *
 * ## Why this is a model call and not a threshold
 *
 * The first version decided with arithmetic alone: a position gain of three or more
 * places was `improved`, anything smaller was `unchanged`. That is a rule about *one*
 * number, and a position is not one number. Measured against the live board, the same
 * "improved 4 places" can mean any of:
 *
 *  - a real move: 658 impressions at position 64 → 443 at position 60;
 *  - the average wandering: 3 impressions at position 100 → 59 (the bull-shark page);
 *  - a move against a moving tide: we gained 2 while the competitor gained 5.
 *
 * A threshold cannot tell those apart, and a fixed band either reports noise as success
 * or buries a real win. So the *meaning* of the delta belongs to the model, which can
 * read the impressions, the competitor's movement, the elapsed window and the change
 * that was actually shipped together.
 *
 * ## What code still owns
 *
 * Everything here is arithmetic or contract shape, which is the project's rule
 * (`AGENTS.md`, "AI owns context; code owns facts and contract"):
 *
 *  - the evidence bundle is read from dated stored rows, never inferred;
 *  - `verified_win` is refused from the model outright — that word is a person's
 *    confirmation, recorded by `confirmOutcomeWin`;
 *  - a verdict of `improved` or `declined` must be backed by the declared evidence bar
 *    (impressions in both windows). A judgement that contradicts the bar is rejected and
 *    the model is asked once more with the reason;
 *  - a missing model is reported as `unjudged`, never defaulted to a verdict.
 */

export type JudgedVerdict = "improved" | "unchanged" | "declined" | "inconclusive";

export type OutcomeEvidence = {
  /** The tenant, so the model can weigh a local service against a national product. */
  siteDomain: string;
  /** What the work said it would do, in the proposal's own words. */
  title: string;
  action: string;
  successMeasure: string | null;
  lane: string | null;
  /** The target the proposal named. `query` may be null when only a page was named. */
  query: string | null;
  url: string | null;
  /** Days since delivery. */
  daysSinceDelivery: number;
  baseline: {
    position: number | null;
    impressions: number | null;
    clicks: number | null;
    observedAt: Date | null;
  };
  after: {
    position: number | null;
    impressions: number | null;
    clicks: number | null;
    observedAt: Date | null;
  };
  /** Signed places gained on our side: positive is better. */
  positionDelta: number | null;
  competitor: {
    domain: string | null;
    positionBefore: number | null;
    positionAfter: number | null;
    delta: number | null;
  };
  /**
   * True when the baseline was reconstructed from dated evidence taken at or before
   * delivery rather than captured at acceptance. The number is the same one a baseline
   * would have recorded; the flag says how it was obtained.
   */
  retrospectiveBaseline: boolean;
  /** Named so the model can weigh the signal: a query's position or a page's aggregate. */
  measuredOn: "query" | "page";
};

export type OutcomeJudgement = {
  verdict: JudgedVerdict;
  confidence: "high" | "medium" | "low";
  /** One or two sentences a person reads. Required. */
  reasoning: string;
  /** What evidence would settle it, when the answer is `inconclusive`. */
  whatWouldSettleIt: string | null;
  /** Which model produced it, or null when no model was available. */
  model: string | null;
  /** The arithmetic classification the model was shown, kept for audit. */
  arithmeticVerdict: JudgedVerdict;
  /** Set when the model was unavailable; the verdict is then `inconclusive` by contract. */
  unjudged: boolean;
};

/** The evidence bar a `improved`/`declined` verdict must clear, in impressions. */
export const OUTCOME_MIN_IMPRESSIONS = 100;

const VERDICTS: readonly JudgedVerdict[] = ["improved", "unchanged", "declined", "inconclusive"];

/**
 * The arithmetic classification, shown to the model rather than hidden from it.
 *
 * Kept deliberately crude: it is an input, not the answer. `OUTCOME_MIN_MOVE` is the
 * band inside which a position change is not worth calling a direction.
 */
export function arithmeticVerdict(positionDelta: number | null, minMove: number): JudgedVerdict {
  if (positionDelta == null) return "inconclusive";
  if (positionDelta >= minMove) return "improved";
  if (positionDelta <= -minMove) return "declined";
  return "unchanged";
}

/**
 * Whether the evidence is substantial enough for a directional verdict.
 *
 * This is arithmetic — two counts against a declared number — so it belongs in code.
 * Both windows must clear the bar: a strong "after" with no "before" is not a comparison.
 */
export function meetsEvidenceBar(input: {
  baselineImpressions: number | null;
  afterImpressions: number | null;
  minImpressions?: number;
}): { ok: boolean; reason: string | null } {
  const bar = input.minImpressions ?? OUTCOME_MIN_IMPRESSIONS;
  const before = input.baselineImpressions ?? 0;
  const after = input.afterImpressions ?? 0;
  if (before < bar && after < bar) {
    return {
      ok: false,
      reason: `Too little traffic to judge: ${before} impressions before and ${after} after, below the ${bar}-impression bar in both windows.`,
    };
  }
  return { ok: true, reason: null };
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const SYSTEM = [
  "You judge whether a piece of SEO work produced a measurable result, for the business described in the payload.",
  "You are given the change that was made, the target page or query, and the position/impressions/clicks before and after it.",
  "",
  "Rules:",
  "- The question is whether the evidence supports a result, not whether the work caused it. Never claim causation; algorithm updates, seasonality and competitors are not excluded.",
  "- Return 'improved' only when the movement is better on balance and the traffic is substantial enough to believe it. A large move on a handful of impressions is noise: return 'inconclusive'.",
  "- Return 'inconclusive' when both windows are below the evidence bar given in the payload, when the two samples are too close together, or when our position held but a competitor moved past us.",
  "- Return 'unchanged' when the evidence is substantial and the position did not move outside the noise band. That is a real answer, not a failure to decide.",
  "- Return 'declined' when the evidence is substantial and moved against us.",
  "- Do not return 'verified_win'. That is a person's confirmation and is recorded separately.",
  "- Weigh the target: a page aggregate is weaker evidence about one query than that query's own position, and say so when you rely on it.",
  "",
  "Return exactly one JSON object:",
  '{ "verdict": "improved"|"unchanged"|"declined"|"inconclusive", "confidence": "high"|"medium"|"low", "reasoning": string, "whatWouldSettleIt": string|null }',
  "Keep reasoning under 400 characters and make it specific to the numbers you were given. Do not restate the rules.",
].join("\n");

function userPayload(evidence: OutcomeEvidence, arithmetic: JudgedVerdict): string {
  const iso = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);
  return JSON.stringify({
    site: evidence.siteDomain,
    work: {
      title: evidence.title.slice(0, 240),
      action: evidence.action.slice(0, 600),
      successMeasure: evidence.successMeasure?.slice(0, 400) ?? null,
      lane: evidence.lane,
    },
    target: { query: evidence.query, url: evidence.url, measuredOn: evidence.measuredOn },
    window: { daysSinceDelivery: evidence.daysSinceDelivery },
    before: {
      position: evidence.baseline.position,
      impressions: evidence.baseline.impressions,
      clicks: evidence.baseline.clicks,
      observedAt: iso(evidence.baseline.observedAt),
    },
    after: {
      position: evidence.after.position,
      impressions: evidence.after.impressions,
      clicks: evidence.after.clicks,
      observedAt: iso(evidence.after.observedAt),
    },
    // Smaller position is better, so a positive delta is a gain.
    positionDelta: evidence.positionDelta,
    competitor: evidence.competitor,
    evidenceBar: {
      minImpressions: OUTCOME_MIN_IMPRESSIONS,
      note: "both windows should clear this for a directional verdict",
    },
    baselineSource: evidence.retrospectiveBaseline ? "reconstructed from dated evidence at delivery" : "captured at acceptance",
    arithmeticClassification: arithmetic,
  });
}

/**
 * Ask the model for its verdict.
 *
 * `judge` is injectable so a test can pin the contract without a provider call. When no
 * model is configured the result is `inconclusive`/`unjudged` — never a guessed verdict,
 * which is the project's rule for every semantic field.
 */
export async function judgeOutcome(
  evidence: OutcomeEvidence,
  options: {
    minMove: number;
    judge?: (input: { evidence: OutcomeEvidence; arithmetic: JudgedVerdict; retryReason?: string }) => Promise<unknown>;
  }
): Promise<OutcomeJudgement> {
  const arithmetic = arithmeticVerdict(evidence.positionDelta, options.minMove);
  const bar = meetsEvidenceBar({
    baselineImpressions: evidence.baseline.impressions,
    afterImpressions: evidence.after.impressions,
  });

  const call =
    options.judge ??
    ((input: { evidence: OutcomeEvidence; arithmetic: JudgedVerdict; retryReason?: string }) => {
      const config = contentWriterConfig();
      if (!config) return Promise.resolve(null);
      return chatJson({
        config,
        system: SYSTEM,
        user:
          userPayload(input.evidence, input.arithmetic) +
          (input.retryReason ? `\n\nYour previous answer was rejected: ${input.retryReason}\nAnswer again, returning the JSON object only.` : ""),
        maxTokens: 1_500,
        temperature: 0.1,
        attempts: 2,
        timeoutMs: 60_000,
        jsonMode: false,
      });
    });

  const config = contentWriterConfig();
  const parse = (value: unknown): { verdict: JudgedVerdict; confidence: "high" | "medium" | "low"; reasoning: string; whatWouldSettleIt: string | null } | { error: string } => {
    const record = asRecord(value);
    const verdict = text(record.verdict, 40);
    const confidence = text(record.confidence, 20);
    const reasoning = text(record.reasoning, 400);
    if (verdict === "verified_win") {
      return { error: "`verified_win` is a person's confirmation and cannot be assigned here" };
    }
    if (!VERDICTS.includes(verdict as JudgedVerdict)) {
      return { error: `the verdict must be one of ${VERDICTS.join(", ")}` };
    }
    if (!reasoning) return { error: "reasoning is required" };
    // The bar is a contract, not a suggestion: a directional verdict below it is refused
    // and asked for once more with the reason. This is the single re-proposal.
    if (!bar.ok && (verdict === "improved" || verdict === "declined" || verdict === "unchanged")) {
      return { error: bar.reason ?? "the evidence is below the bar for a directional verdict" };
    }
    return {
      verdict: verdict as JudgedVerdict,
      confidence: (["high", "medium", "low"].includes(confidence) ? confidence : "low") as "high" | "medium" | "low",
      reasoning,
      whatWouldSettleIt: text(record.whatWouldSettleIt, 300) || null,
    };
  };

  if (!config && !options.judge) {
    return {
      verdict: "inconclusive",
      confidence: "low",
      reasoning:
        "No judgement model is configured, so this outcome is recorded as unjudged rather than labelled by a threshold.",
      whatWouldSettleIt: "Configure CONTENT_LLM_API_KEY so the outcome can be judged.",
      model: null,
      arithmeticVerdict: arithmetic,
      unjudged: true,
    };
  }

  let lastReason: string | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let raw: unknown = null;
    try {
      raw = await call({ evidence, arithmetic, retryReason: lastReason ?? undefined });
    } catch (error) {
      // A provider failure is not a verdict. Report it as unjudged with the reason.
      lastReason = error instanceof Error ? error.message.slice(0, 200) : "the judgement call failed";
      if (attempt === 1) break;
      continue;
    }
    if (raw == null) {
      lastReason = "no judgement model is configured";
      break;
    }
    const parsed = parse(raw);
    if ("error" in parsed) {
      lastReason = parsed.error;
      continue;
    }
    return {
      ...parsed,
      model: config?.model ?? "injected-judge",
      arithmeticVerdict: arithmetic,
      unjudged: false,
    };
  }

  return {
    verdict: "inconclusive",
    confidence: "low",
    reasoning: lastReason ?? "The outcome could not be judged.",
    whatWouldSettleIt: null,
    model: config?.model ?? null,
    arithmeticVerdict: arithmetic,
    unjudged: true,
  };
}
