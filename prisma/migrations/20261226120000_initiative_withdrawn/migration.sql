-- A re-run of a monthly review can stop proposing an undecided initiative that
-- already has cards. It must leave the board and acceptance without reading as
-- an owner's "parked" verdict in the next review.
ALTER TYPE "MonthlyInitiativeDecision" ADD VALUE IF NOT EXISTS 'withdrawn';
