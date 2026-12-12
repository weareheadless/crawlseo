-- Owner-facing text for the research feed.
--
-- `brief` is the finding body the owner reads (one or two plain sentences, no
-- source numbering). `takeaway` and `kind` are the news item's sentence and
-- label. All three are written by the model; all are nullable because rows
-- written before this migration have none, and the feed omits a line it has no
-- text for rather than inventing one.

ALTER TABLE "ResearchFinding" ADD COLUMN "brief" TEXT;

ALTER TABLE "ResearchSource" ADD COLUMN "takeaway" TEXT;

ALTER TABLE "ResearchSource" ADD COLUMN "kind" TEXT;
