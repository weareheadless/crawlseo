-- Existing active runs are recoverable by a verified later queue attempt.
ALTER TABLE "ResearchRun" ADD COLUMN "dispatchAttempt" INTEGER;
