-- Set the defaults separately so existing observations retain unknown times.
ALTER TABLE "Keyword" ADD COLUMN "recordedAt" TIMESTAMP(3);
ALTER TABLE "Page" ADD COLUMN "recordedAt" TIMESTAMP(3);
ALTER TABLE "Keyword" ALTER COLUMN "recordedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Page" ALTER COLUMN "recordedAt" SET DEFAULT CURRENT_TIMESTAMP;

-- A repeated provider sync often writes identical values. Preserve the first
-- observation of this version, including NULL for unchanged historical rows.
CREATE FUNCTION stamp_gsc_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."recordedAt" := OLD."recordedAt";
  IF NEW IS DISTINCT FROM OLD THEN
    NEW."recordedAt" := clock_timestamp() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Keyword_version_time" BEFORE UPDATE ON "Keyword"
FOR EACH ROW EXECUTE FUNCTION stamp_gsc_version();
CREATE TRIGGER "Page_version_time" BEFORE UPDATE ON "Page"
FOR EACH ROW EXECUTE FUNCTION stamp_gsc_version();
