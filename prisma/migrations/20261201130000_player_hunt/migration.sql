-- AlterTable
ALTER TABLE "PlayerRequest" ADD COLUMN     "tournamentId" TEXT;

-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "invitedPosition" TEXT;

-- AlterTable
ALTER TABLE "Invite" ADD COLUMN     "applicationId" TEXT,
ADD COLUMN     "offeredRate" INTEGER,
ADD COLUMN     "position" TEXT,
ADD COLUMN     "rosterInvite" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "PlayerAvailabilityWindow" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "sportId" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlayerAvailabilityWindow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlayerAvailabilityWindow_endsAt_idx" ON "PlayerAvailabilityWindow"("endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlayerAvailabilityWindow_profileId_sportId_startsAt_endsAt_key" ON "PlayerAvailabilityWindow"("profileId", "sportId", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "PlayerRequest_tournamentId_status_matchAt_idx" ON "PlayerRequest"("tournamentId", "status", "matchAt");

-- CreateIndex
CREATE INDEX "Invite_applicationId_idx" ON "Invite"("applicationId");

-- AddForeignKey
ALTER TABLE "PlayerAvailabilityWindow" ADD CONSTRAINT "PlayerAvailabilityWindow_profileId_sportId_fkey" FOREIGN KEY ("profileId", "sportId") REFERENCES "PlayerSport"("profileId", "sportId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlayerRequest" ADD CONSTRAINT "PlayerRequest_tournamentId_fkey" FOREIGN KEY ("tournamentId") REFERENCES "Tournament"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invite" ADD CONSTRAINT "Invite_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE SET NULL ON UPDATE CASCADE;


ALTER TABLE "PlayerAvailabilityWindow" ADD CONSTRAINT "PlayerAvailabilityWindow_ordered" CHECK ("endsAt" > "startsAt");

DROP INDEX "Invite_one_pending_per_pair";
CREATE UNIQUE INDEX "Invite_one_pending_per_pair"
  ON "Invite" ("recruiterId", "profileId")
  WHERE "status" = 'PENDING' AND NOT "rosterInvite";
CREATE UNIQUE INDEX "Invite_one_pending_per_match"
  ON "Invite" ("recruiterId", "profileId", "requestId")
  WHERE "status" = 'PENDING' AND "rosterInvite";
