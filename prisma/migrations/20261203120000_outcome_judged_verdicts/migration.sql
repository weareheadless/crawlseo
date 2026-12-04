-- The outcome verdict carries what the judgement actually decided.
--
-- `improved` and `inconclusive` were both absent, so `storeOutcome` mapped a measured
-- improvement onto `no_effect` and an undecidable result onto the same value. Every count
-- that reads this column therefore reported a win as nothing happened. `OutcomeVerdict`
-- only gains values here; no existing row is rewritten.

ALTER TYPE "OutcomeVerdict" ADD VALUE IF NOT EXISTS 'improved';
ALTER TYPE "OutcomeVerdict" ADD VALUE IF NOT EXISTS 'inconclusive';
