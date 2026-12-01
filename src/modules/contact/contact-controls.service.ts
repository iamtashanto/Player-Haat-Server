import type { Prisma } from "@prisma/client";
import { AppError } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";

const targetSelect = { name: true, role: true, playerProfile: { select: { id: true } }, recruiterProfile: { select: { id: true } } } satisfies Prisma.UserSelect;

export const controlsForPair = (userId: string, targetUserId: string, db: Prisma.TransactionClient = prisma) =>
  db.contactControl.findMany({
    where: { OR: [{ userId, targetUserId }, { userId: targetUserId, targetUserId: userId }] },
  });

export async function isBlocked(userId: string, targetUserId: string) {
  return (await controlsForPair(userId, targetUserId)).some((row) => row.blocked);
}

export async function blockedContacts(userId: string, targetIds: string[]) {
  if (targetIds.length === 0) return new Set<string>();
  const rows = await prisma.contactControl.findMany({
    where: { blocked: true, OR: [{ userId, targetUserId: { in: targetIds } }, { userId: { in: targetIds }, targetUserId: userId }] },
    select: { userId: true, targetUserId: true },
  });
  return new Set(rows.map((row) => row.userId === userId ? row.targetUserId : row.userId));
}

export async function filterContactRecipients(userIds: string[], senderId: string) {
  const controls = await prisma.contactControl.findMany({
    where: {
      OR: [
        { userId: { in: userIds }, targetUserId: senderId, OR: [{ blocked: true }, { muted: true }] },
        { userId: senderId, targetUserId: { in: userIds }, blocked: true },
      ],
    },
    select: { userId: true, targetUserId: true },
  });
  const suppressed = new Set(controls.map((row) => row.userId === senderId ? row.targetUserId : row.userId));
  return userIds.filter((id) => !suppressed.has(id));
}

export function listContactControls(userId: string) {
  return prisma.contactControl.findMany({
    where: { userId, OR: [{ blocked: true }, { muted: true }] },
    select: { targetUserId: true, blocked: true, muted: true, target: { select: targetSelect } },
    orderBy: [{ target: { name: "asc" } }, { targetUserId: "asc" }],
  });
}

export async function setContactControl(userId: string, targetUserId: string, patch: { blocked?: boolean; muted?: boolean }) {
  if (userId === targetUserId) throw AppError.invalid("targetId", "Choose another person");
  const target = await prisma.user.findFirst({ where: { id: targetUserId, role: { in: ["PLAYER", "RECRUITER"] } }, select: targetSelect });
  if (!target) throw AppError.notFound("CONTACT_TARGET_NOT_FOUND", "Person not found");
  const control = await prisma.contactControl.upsert({
    where: { userId_targetUserId: { userId, targetUserId } },
    create: { userId, targetUserId, ...patch },
    update: patch,
    select: { targetUserId: true, blocked: true, muted: true },
  });
  return { ...control, target };
}
