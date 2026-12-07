-- The anonymised public telemetry feed reads real work and publishes none of its detail.
--
-- Two columns, both operator-set and both defaulting to "publish nothing":
--   `publicTelemetry` is the opt-in. Off by default, so a site that has not been opted in
--     produces no events at all, whatever else it does.
--   `publicCategory` is the coarse business label the feed shows ("real estate",
--     "upholstery"). It is written by an operator, not inferred from page content, because
--     what a business is is a judgement, not a fact the code can read.
--
-- Neither column is backfilled. A backfill would be an opt-in nobody gave.
ALTER TABLE "Site" ADD COLUMN "publicTelemetry" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Site" ADD COLUMN "publicCategory" TEXT;
