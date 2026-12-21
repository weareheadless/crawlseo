-- The monthly site review is a scheduled stage of the site cycle, run as its
-- own job so the long analyst run does not block the cycle or other stages.
ALTER TYPE "JobKind" ADD VALUE IF NOT EXISTS 'MONTHLY_REVIEW';
