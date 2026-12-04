ALTER TABLE "PlayerRequest" ADD COLUMN "publishKey" TEXT;
CREATE UNIQUE INDEX "PlayerRequest_createdById_publishKey_key" ON "PlayerRequest"("createdById", "publishKey");
