ALTER TYPE "PaymentMethod" ADD VALUE 'SUPERCHAT';

ALTER TABLE "Payment"
  ADD COLUMN "checkoutKey" TEXT,
  ADD COLUMN "providerId" TEXT,
  ADD COLUMN "providerEnvironment" TEXT,
  ADD COLUMN "providerAttemptedAt" TIMESTAMP(3),
  ADD COLUMN "providerRefundedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Payment_userId_checkoutKey_key" ON "Payment"("userId", "checkoutKey");
CREATE UNIQUE INDEX "Payment_providerId_key" ON "Payment"("providerId");
CREATE INDEX "Payment_method_status_updatedAt_idx" ON "Payment"("method", "status", "updatedAt");
