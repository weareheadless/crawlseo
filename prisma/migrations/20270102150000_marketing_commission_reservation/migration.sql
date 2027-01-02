CREATE TABLE "MarketingCommissionReservation" (
    "operationId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "commissionId" TEXT NOT NULL,
    "acceptanceId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "occurrenceId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "definitionRevision" INTEGER NOT NULL CHECK ("definitionRevision" > 0),
    "occurrenceKey" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "command" JSONB NOT NULL,
    "association" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "claimId" TEXT,

    CONSTRAINT "MarketingCommissionReservation_pkey" PRIMARY KEY ("operationId"),
    CONSTRAINT "MarketingCommissionReservation_version_claim_check" CHECK (
      ("version" = 1 AND "claimId" IS NULL) OR ("version" = 2 AND "claimId" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "MarketingCommissionReservation_issuer_commissionId_key" ON "MarketingCommissionReservation"("issuer", "commissionId");
CREATE UNIQUE INDEX "MarketingCommissionReservation_acceptanceId_key" ON "MarketingCommissionReservation"("acceptanceId");
CREATE UNIQUE INDEX "MarketingCommissionReservation_grantId_key" ON "MarketingCommissionReservation"("grantId");
CREATE UNIQUE INDEX "MarketingCommissionReservation_occurrenceId_key" ON "MarketingCommissionReservation"("occurrenceId");
CREATE UNIQUE INDEX "MarketingCommissionReservation_occurrence_key" ON "MarketingCommissionReservation"("jobId", "definitionRevision", "occurrenceKey");
CREATE UNIQUE INDEX "MarketingCommissionReservation_claimId_key" ON "MarketingCommissionReservation"("claimId");

ALTER TABLE "MarketingCommissionReservation" ADD CONSTRAINT "MarketingCommissionReservation_acceptanceId_fkey"
  FOREIGN KEY ("acceptanceId") REFERENCES "MarketingAcceptedTask"("acceptanceId") ON DELETE RESTRICT ON UPDATE RESTRICT;
