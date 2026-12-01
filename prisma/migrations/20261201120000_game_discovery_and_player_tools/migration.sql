-- CreateEnum
CREATE TYPE "WeeklyRsvpStatus" AS ENUM ('GOING', 'MAYBE', 'DECLINED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'SAVED_SEARCH_MATCH';

-- AlterTable
ALTER TABLE "PlayerRequest" ADD COLUMN     "checkInCode" TEXT,
ADD COLUMN     "checkInExpiresAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "GameSeries" ADD COLUMN     "feeMode" "FeeMode" NOT NULL DEFAULT 'TOTAL',
ADD COLUMN     "feePayTo" TEXT,
ADD COLUMN     "groundFee" INTEGER,
ADD COLUMN     "isTurf" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "venueLat" DOUBLE PRECISION,
ADD COLUMN     "venueLng" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "ContactControl" (
    "userId" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "blocked" BOOLEAN NOT NULL DEFAULT false,
    "muted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ContactControl_pkey" PRIMARY KEY ("userId","targetUserId")
);

-- CreateTable
CREATE TABLE "SavedGameSearch" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sportId" INTEGER,
    "districtId" INTEGER,
    "upazilaId" INTEGER,
    "unionId" INTEGER,
    "position" TEXT,
    "kind" "RequestKind",
    "isPaid" BOOLEAN,
    "weekday" INTEGER,
    "startMinute" INTEGER,
    "endMinute" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavedGameSearch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WeeklyRsvp" (
    "requestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "WeeklyRsvpStatus" NOT NULL,

    CONSTRAINT "WeeklyRsvp_pkey" PRIMARY KEY ("requestId","userId")
);

-- CreateIndex
CREATE INDEX "ContactControl_targetUserId_idx" ON "ContactControl"("targetUserId");

-- CreateIndex
CREATE INDEX "SavedGameSearch_userId_idx" ON "SavedGameSearch"("userId");

-- CreateIndex
CREATE INDEX "SavedGameSearch_enabled_sportId_districtId_idx" ON "SavedGameSearch"("enabled", "sportId", "districtId");

-- CreateIndex
CREATE INDEX "WeeklyRsvp_userId_idx" ON "WeeklyRsvp"("userId");

-- AddForeignKey
ALTER TABLE "ContactControl" ADD CONSTRAINT "ContactControl_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactControl" ADD CONSTRAINT "ContactControl_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedGameSearch" ADD CONSTRAINT "SavedGameSearch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WeeklyRsvp" ADD CONSTRAINT "WeeklyRsvp_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "PlayerRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WeeklyRsvp" ADD CONSTRAINT "WeeklyRsvp_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Recover each existing series template from its first posted game.
WITH source AS (
    SELECT DISTINCT ON ("seriesId") "seriesId", "venueLat", "venueLng", "groundFee", "feeMode", "feePayTo", "isTurf"
    FROM "PlayerRequest"
    WHERE "seriesId" IS NOT NULL
    ORDER BY "seriesId", "createdAt", id
)
UPDATE "GameSeries" s
SET "venueLat" = source."venueLat", "venueLng" = source."venueLng",
    "groundFee" = source."groundFee", "feeMode" = source."feeMode",
    "feePayTo" = source."feePayTo", "isTurf" = source."isTurf"
FROM source WHERE s.id = source."seriesId";

-- Retain blocks created by older apps.
INSERT INTO "ContactControl" ("userId", "targetUserId", blocked)
SELECT "playerId", "recruiterId", true FROM "Conversation" WHERE "blockedAt" IS NOT NULL;
