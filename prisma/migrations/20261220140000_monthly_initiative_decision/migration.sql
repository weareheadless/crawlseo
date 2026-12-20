-- Owner decision on a monthly initiative (docs/opportunities-improvement-plan.md §3)
--
-- `MonthlyInitiative` is proposed by a review and decided by the owner, exactly
-- like an opportunity: accept, park or reject. The decision is stored on the
-- initiative so a re-run of the same review replaces the proposal's wording
-- without erasing what the owner already accepted.
--
-- `agentTaskId` is the single task an acceptance dispatches (§3: an accepted
-- initiative becomes one agent task, not one per card).

-- CreateEnum
CREATE TYPE "MonthlyInitiativeDecision" AS ENUM ('pending', 'accepted', 'parked', 'rejected');

-- AlterTable
ALTER TABLE "MonthlyInitiative"
    ADD COLUMN "priority" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "doneWhen" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "decision" "MonthlyInitiativeDecision" NOT NULL DEFAULT 'pending',
    ADD COLUMN "decidedAt" TIMESTAMP(3),
    ADD COLUMN "decidedBy" TEXT,
    ADD COLUMN "decisionReason" TEXT,
    ADD COLUMN "agentTaskId" TEXT;
