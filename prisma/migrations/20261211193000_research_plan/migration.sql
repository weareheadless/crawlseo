-- The run's decision plan, and the plan question each finding answers.
-- Nullable: a run created before this column existed still reads, and a run
-- that has not planned yet has no plan. The plan is JSON on the run because the
-- plan contract is still moving; it becomes a table only when review needs one.
ALTER TABLE "ResearchRun"
  ADD COLUMN "plan" JSONB,
  ADD COLUMN "planVersion" TEXT,
  ADD COLUMN "stage" TEXT;

ALTER TABLE "ResearchFinding"
  ADD COLUMN "lens" TEXT,
  ADD COLUMN "questionId" TEXT,
  ADD COLUMN "implication" TEXT;
