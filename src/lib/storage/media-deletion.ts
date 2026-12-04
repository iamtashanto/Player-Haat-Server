import type { Prisma } from "@prisma/client";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { storage } from "./index.js";

export async function queueMediaDeletion(tx: Prisma.TransactionClient, paths: Array<{ path: string; mediaId?: string | null }>) {
  await tx.mediaDeletion.createMany({ data: paths, skipDuplicates: true });
}

export async function runMediaDeletion(paths?: string[]) {
  if (paths?.length === 0) return;
  const now = new Date();
  const entries = await prisma.mediaDeletion.findMany({
    where: { nextRunAt: { lte: now }, ...(paths && { path: { in: paths } }) },
    orderBy: { nextRunAt: "asc" },
    take: 50,
  });
  for (const entry of entries) {
    const claimed = await prisma.mediaDeletion.updateMany({
      where: { path: entry.path, nextRunAt: { lte: now } },
      data: { attempts: { increment: 1 }, nextRunAt: new Date(Date.now() + Math.min(24 * 60, 5 * 2 ** entry.attempts) * 60_000) },
    });
    if (!claimed.count) continue;
    try {
      await storage.deleteImage(entry.path, entry.mediaId);
      await prisma.$transaction([
        prisma.mediaAsset.deleteMany({ where: { path: entry.path } }),
        prisma.mediaDeletion.delete({ where: { path: entry.path } }),
      ]);
    } catch (err) {
      logger.warn({ path: entry.path, attempts: entry.attempts + 1, err }, "media deletion will be retried");
    }
  }
}
