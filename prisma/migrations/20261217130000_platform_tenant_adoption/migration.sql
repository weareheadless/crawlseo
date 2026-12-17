-- Platform tenant adoption records the previous project identity for audit.
ALTER TABLE "Project" ADD COLUMN "adoptedFromExternalProjectId" TEXT;
ALTER TABLE "Project" ADD COLUMN "adoptedAt" TIMESTAMP(3);
