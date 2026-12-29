-- Connector request IDs are opaque. Keep the local draft lease independent.
ALTER TABLE "ResearchAction" ADD COLUMN "localPreparationUntil" TIMESTAMP(3);
