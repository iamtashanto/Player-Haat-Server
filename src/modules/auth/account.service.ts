import { AppError, ErrorCode } from "../../lib/errors.js";
import { verifyPassword } from "../../lib/password.js";
import { queueMediaDeletion, runMediaDeletion } from "../../lib/storage/media-deletion.js";
import type { Prisma } from "@prisma/client";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import { retireParticipation } from "../moderation/participation.js";
import { notify, type NotifyInput } from "../notifications/notifier.js";
import { revokeAllForUser } from "./token.service.js";

/**
 * Account deletion (Google Play / App Store requirement): soft-delete + anonymize.
 * The User row stays so ratings and request history keep referential integrity, but nothing
 * personal remains: name, email, phone, avatar, birth year, credentials, media and tokens are gone.
 */
export async function deleteAccount(userId: string, input: { password?: string }) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });

  // Accounts with a password must re-enter it; social-only accounts are already authenticated by a live token.
  if (user.passwordHash) {
    if (!input.password) throw AppError.badRequest(ErrorCode.AUTH_PASSWORD_REQUIRED, "Password required");
    if (!(await verifyPassword(user.passwordHash, input.password))) {
      throw AppError.badRequest(ErrorCode.AUTH_WRONG_PASSWORD, "Password is incorrect");
    }
  }

  const result = await prisma.$transaction((tx) => anonymizeAccount(tx, userId));
  await finishAccountDeletion(result);
}

export async function anonymizeAccount(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  const recruiter = await tx.recruiterProfile.findUnique({ where: { userId }, select: { id: true, logoPublicId: true } });
  const profile = await tx.playerProfile.findUnique({ where: { userId }, select: { id: true, coverPublicId: true, media: { select: { publicId: true } } } });
  const documents = await tx.verificationFile.findMany({ where: { userId }, select: { path: true, mediaId: true } });
  const verifications = await tx.verificationRequest.findMany({ where: { submitterId: userId }, select: { evidenceImages: true } });
  const legacyPaths = verifications.flatMap(({ evidenceImages }) => Array.isArray(evidenceImages) ? evidenceImages.flatMap((item) =>
    item && typeof item === "object" && !Array.isArray(item) && typeof item.publicId === "string" ? [item.publicId] : []) : []);
  const imagePaths = [user.avatarPublicId, recruiter?.logoPublicId, profile?.coverPublicId, ...profile?.media.map((m) => m.publicId) ?? [], ...legacyPaths];
  const assets = imagePaths.flatMap((path) => path ? [{ path }] : []).concat(documents);
  await queueMediaDeletion(tx, assets);

  await tx.user.update({
    where: { id: userId },
    data: {
      status: "DELETED", deletedAt: new Date(), name: "Deleted user", email: null, emailVerifiedAt: null,
      phone: null, phoneVerifiedAt: null, passwordHash: null, avatarUrl: null, avatarPublicId: null,
      birthYear: null, totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpBackupHashes: [],
    },
  });

  await revokeAllForUser(userId, tx);
  await tx.authAccount.deleteMany({ where: { userId } });
  await tx.verificationCode.deleteMany({ where: { userId } });
  await tx.deviceToken.deleteMany({ where: { userId } });
  await tx.webPushSubscription.deleteMany({ where: { userId } });
  await tx.notification.deleteMany({ where: { userId } });
  await tx.verificationFile.deleteMany({ where: { userId } });
  await tx.verificationRequest.deleteMany({ where: { submitterId: userId } });
  if (recruiter) await tx.recruiterProfile.update({ where: { id: recruiter.id }, data: { logoUrl: null, logoPublicId: null, organization: null, bio: null, sportIds: [], verifiedBadge: false } });
  if (profile) {
    await tx.playerProfile.update({ where: { id: profile.id }, data: { isVisible: false, bio: null, coverUrl: null, coverPublicId: null } });
    await tx.playerAvailability.deleteMany({ where: { profileId: profile.id } });
    await tx.playerMedia.deleteMany({ where: { profileId: profile.id } });
    await tx.playerSport.deleteMany({ where: { profileId: profile.id } });
  }
  const effects = await retireParticipation(tx, userId);
  return { paths: assets.map((asset) => asset.path), effects };
}

export async function finishAccountDeletion(result: { paths: string[]; effects: NotifyInput[] }) {
  for (const effect of result.effects) notify(effect);
  await runMediaDeletion(result.paths.slice(0, 3)).catch((err: unknown) => {
    logger.warn({ err }, "account media deletion queued for retry");
  });
}
