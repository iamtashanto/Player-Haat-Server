CREATE TABLE "MediaDeletion" (
    "path" TEXT NOT NULL,
    "mediaId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MediaDeletion_pkey" PRIMARY KEY ("path")
);
CREATE INDEX "MediaDeletion_nextRunAt_idx" ON "MediaDeletion"("nextRunAt");
