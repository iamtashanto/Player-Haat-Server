import type { Invite, Prisma } from "@prisma/client";
import type { z } from "zod";
import { AppError } from "../../lib/errors.js";
import { cursorArgs, toPage } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { controlsForPair, isBlocked } from "../contact/contact-controls.service.js";
import { notify, runInBackground } from "../notifications/notifier.js";
import { notifyFilled } from "../notifications/triggers.js";
import { tournamentAllowsRecruiting } from "../requests/requests.presenter.js";
import { lockRequest } from "../requests/request-lock.js";
import { DECLINE_COOLDOWN_DAYS, MAX_INVITES_PER_DAY, type answerInviteBody, type createInviteBody, type createMatchInviteBody, type invitesQuery } from "./invites.schema.js";

const DAY_MS = 86_400_000;

const include = {
  application: { select: { status: true } },
  recruiter: { select: { name: true, avatarUrl: true, phone: true, recruiterProfile: { select: { id: true, organization: true, type: true, verifiedBadge: true } } } },
  profile: { select: { id: true, user: { select: { id: true, name: true, avatarUrl: true, phone: true } } } },
  request: { select: { id: true, kind: true, title: true, matchAt: true, venueText: true, status: true, isHidden: true, playersAccepted: true, playersNeeded: true, tournament: { select: { status: true, hiddenByAdmin: true, createdBy: { select: { status: true } } } }, sport: { select: { id: true, code: true, nameBn: true, nameEn: true } } } },
} satisfies Prisma.InviteInclude;
type Row = Prisma.InviteGetPayload<{ include: typeof include }>;

async function sportOf(row: Invite, request: Row["request"]) {
  if (row.sportId === null || row.sportId === request?.sport.id) return request?.sport ?? null;
  return prisma.sport.findUnique({ where: { id: row.sportId }, select: { id: true, code: true, nameBn: true, nameEn: true } });
}

async function present(row: Row, side: "recruiter" | "player") {
  const confirmedSpot = row.rosterInvite && row.request != null && !row.request.isHidden &&
    row.request.status !== "CANCELLED" && row.application?.status === "ACCEPTED";
  const accepted = row.status === "ACCEPTED" && (!row.rosterInvite || confirmedSpot) && !(await isBlocked(row.recruiterId, row.profile.user.id));
  const r = row.recruiter;
  return {
    id: row.id,
    status: row.status,
    message: row.message,
    rosterInvite: row.rosterInvite,
    confirmedSpot,
    canAccept: row.status === "PENDING" && (!row.rosterInvite || (!!row.request && !row.request.isHidden &&
      tournamentAllowsRecruiting(row.request.tournament) && row.request.status === "OPEN" && row.request.playersAccepted < row.request.playersNeeded && row.request.matchAt.getTime() > Date.now())),
    position: row.position,
    offeredRate: row.offeredRate,
    createdAt: row.createdAt.toISOString(),
    respondedAt: row.respondedAt?.toISOString() ?? null,
    sport: await sportOf(row, row.request),
    request: row.request && { id: row.request.id, kind: row.request.kind, title: row.request.title, matchAt: row.request.matchAt.toISOString(), venueText: row.request.venueText },
    // Each side sees who the other is; the number appears only after the player says yes.
    ...(side === "player"
      ? { recruiter: { name: r.name, avatarUrl: r.avatarUrl, recruiterId: r.recruiterProfile?.id ?? null, organization: r.recruiterProfile?.organization ?? null, type: r.recruiterProfile?.type ?? null, verified: r.recruiterProfile?.verifiedBadge ?? false }, ...(accepted && { contact: { phone: r.phone } }) }
      : { player: { profileId: row.profile.id, name: row.profile.user.name, avatarUrl: row.profile.user.avatarUrl }, ...(accepted && { contact: { phone: row.profile.user.phone } }) }),
  };
}

const display = (r: Row["request"], sport: { nameBn: string; nameEn: string } | null) => ({
  ...(sport && { sport: { bn: sport.nameBn, en: sport.nameEn } }),
  ...(r && { venue: r.venueText, when: r.matchAt }),
});

export const createInvite = (recruiterId: string, input: z.infer<typeof createInviteBody>) => sendInvite(recruiterId, input);
export const createMatchInvite = (recruiterId: string, input: z.infer<typeof createMatchInviteBody>) =>
  sendInvite(recruiterId, input, input);

async function sendInvite(recruiterId: string, input: z.infer<typeof createInviteBody>, match?: z.infer<typeof createMatchInviteBody>) {
  const row = match
    ? await prisma.$transaction((tx) => recordInvite(tx, recruiterId, input, match))
    : await recordInvite(prisma, recruiterId, input);
  const sport = await sportOf(row, row.request);
  const org = row.recruiter.recruiterProfile?.organization;
  notify({ userIds: [row.profile.user.id], senderId: recruiterId, type: "INVITE_RECEIVED", data: { inviteId: row.id }, params: { actor: org ? `${row.recruiter.name} · ${org}` : row.recruiter.name, ...display(row.request, sport) } });
  return present(row, "recruiter");
}

async function recordInvite(db: Prisma.TransactionClient, recruiterId: string, input: z.infer<typeof createInviteBody>, match?: z.infer<typeof createMatchInviteBody>) {
  const target = await db.playerProfile.findFirst({
    where: { id: input.profileId, isVisible: true, hiddenByAdminAt: null, user: { status: "ACTIVE" } },
    select: { id: true, userId: true, sports: { where: { isVisible: true, hiddenByAdminAt: null }, select: { sportId: true, positions: true } } },
  });
  if (!target) throw AppError.notFound("PLAYER_PROFILE_NOT_FOUND", "Player not found");

  if (match && target.userId === recruiterId) throw AppError.invalid("profileId", "Choose another player");
  if ((await controlsForPair(recruiterId, target.userId, db)).some((control) => control.blocked)) throw AppError.forbidden("INVITE_UNAVAILABLE", "This invitation is unavailable");

  let sportId = input.sportId ?? null;
  let request: { id: string; sportId: number } | null = null;
  if (match) {
    const matchRequest = await lockRequest(db, match.requestId);
    if (matchRequest.createdById !== recruiterId || matchRequest.kind !== "MATCH" || matchRequest.status !== "OPEN" ||
        matchRequest.isHidden || !tournamentAllowsRecruiting(matchRequest.tournament) ||
        matchRequest.playersAccepted >= matchRequest.playersNeeded || matchRequest.matchAt.getTime() <= Date.now()) {
      throw AppError.invalid("requestId", "Pick one of your own upcoming open matches");
    }
    request = matchRequest;
    sportId = matchRequest.sportId;
    assertMatchTerms(matchRequest, match, target.sports.find((s) => s.sportId === sportId)?.positions);
    if (await db.application.findFirst({ where: { requestId: request.id, playerId: target.userId, status: "ACCEPTED" }, select: { id: true } })) {
      throw AppError.conflict("APPLICATION_EXISTS", "This player is already on the match roster");
    }
  } else if (input.requestId) {
    request = await loadOwnRequest(recruiterId, input.requestId);
    if (!request) throw AppError.invalid("requestId", "Pick one of your own upcoming events or requests");
    sportId ??= request.sportId;
  }
  if (sportId !== null && !target.sports.some((s) => s.sportId === sportId)) throw AppError.invalid("sportId", "This player has no public profile for that sport");

  const [pending, declined, today] = await Promise.all([
    db.invite.findFirst({ where: { recruiterId, profileId: target.id, status: "PENDING", rosterInvite: !!match, ...(match && { requestId: match.requestId }) }, select: { id: true } }),
    db.invite.findFirst({ where: { recruiterId, profileId: target.id, status: "DECLINED", rosterInvite: !!match, ...(match && { requestId: match.requestId }), respondedAt: { gte: new Date(Date.now() - DECLINE_COOLDOWN_DAYS * DAY_MS) } }, select: { id: true } }),
    db.invite.count({ where: { recruiterId, createdAt: { gte: new Date(Date.now() - DAY_MS) } } }),
  ]);
  if (pending) throw AppError.conflict("INVITE_ALREADY_PENDING", "You've already invited this player; wait for their answer");
  if (declined) throw AppError.conflict("INVITE_COOLDOWN", `This player declined recently; try again after ${DECLINE_COOLDOWN_DAYS} days`);
  if (today >= MAX_INVITES_PER_DAY) throw new AppError("INVITE_LIMIT", 429, `You can send up to ${MAX_INVITES_PER_DAY} invitations a day`);

  try {
    return await db.invite.create({
      data: {
        recruiterId, profileId: target.id, sportId, requestId: request?.id ?? null, message: input.message ?? null,
        rosterInvite: !!match, position: match?.position, offeredRate: match?.offeredRate,
      },
      include,
    });
  } catch (err) {
    if ((err as Prisma.PrismaClientKnownRequestError).code === "P2002") throw AppError.conflict("INVITE_ALREADY_PENDING", "You've already invited this player; wait for their answer");
    throw err;
  }
}

function assertMatchTerms(
  request: { positionsNeeded: string[]; isPaid: boolean; budgetMin: number | null; budgetMax: number | null },
  offer: { position: string | null; offeredRate?: number | null | undefined },
  positions: string[] | undefined,
) {
  if (!offer.position || !positions?.includes(offer.position) || (request.positionsNeeded.length && !request.positionsNeeded.includes(offer.position))) {
    throw AppError.invalid("position", "Pick a position supported by the player and needed for this match");
  }
  if (request.isPaid) {
    if (offer.offeredRate == null || offer.offeredRate < (request.budgetMin ?? 0) || offer.offeredRate > (request.budgetMax ?? 1_000_000)) {
      throw AppError.invalid("offeredRate", "Enter an amount within the match budget");
    }
  } else if (offer.offeredRate != null) {
    throw AppError.invalid("offeredRate", "This match is unpaid");
  }
}

const loadOwnRequest = (userId: string, requestId: string) =>
  prisma.playerRequest.findFirst({ where: { id: requestId, createdById: userId, status: { in: ["OPEN", "FILLED"] }, matchAt: { gt: new Date() } }, select: { id: true, sportId: true } });

async function page(where: Prisma.InviteWhereInput, q: z.infer<typeof invitesQuery>, side: "recruiter" | "player") {
  const rows = await prisma.invite.findMany({
    where: { ...where, ...(q.status && { status: q.status }) },
    include,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  return { items: await Promise.all(items.map((r) => present(r, side))), nextCursor };
}

export const listSent = (recruiterId: string, q: z.infer<typeof invitesQuery>) => page({ recruiterId }, q, "recruiter");
export const listReceived = (userId: string, q: z.infer<typeof invitesQuery>) => page({ profile: { userId } }, q, "player");

/** Compare-and-set so a double tap (or two devices) can't answer the same invite twice. */
async function transition(id: string, who: { recruiterId?: string; playerUserId?: string }, from: "PENDING", to: "ACCEPTED" | "DECLINED" | "WITHDRAWN") {
  const existing = await prisma.invite.findFirst({
    where: { id, ...(who.recruiterId && { recruiterId: who.recruiterId }), ...(who.playerUserId && { profile: { userId: who.playerUserId } }) },
    select: { id: true, status: true, recruiterId: true, profile: { select: { userId: true } } },
  });
  if (!existing) throw AppError.notFound("INVITE_NOT_FOUND", "Invitation not found");
  if (to === "ACCEPTED" && await isBlocked(existing.recruiterId, existing.profile.userId)) {
    throw AppError.forbidden("INVITE_UNAVAILABLE", "This invitation is unavailable");
  }
  if (existing.status !== from) throw AppError.conflict("INVITE_NOT_PENDING", `This invitation is already ${existing.status.toLowerCase()}`);
  const { count } = await prisma.invite.updateMany({ where: { id, status: from }, data: { status: to, respondedAt: new Date() } });
  if (count === 0) throw AppError.conflict("INVITE_NOT_PENDING", "This invitation was just answered");
  return prisma.invite.findUniqueOrThrow({ where: { id }, include });
}

export async function acceptInvite(userId: string, id: string, seen?: z.infer<typeof answerInviteBody>) {
  const match = await prisma.invite.findFirst({ where: { id, rosterInvite: true, profile: { userId } } });
  const row = match ? await acceptMatchInvite(userId, match, seen) : await transition(id, { playerUserId: userId }, "PENDING", "ACCEPTED");
  if (!row) return present(await prisma.invite.findUniqueOrThrow({ where: { id }, include }), "player");
  notify({ userIds: [row.recruiterId], senderId: userId, type: "INVITE_ACCEPTED", data: { inviteId: id, profileId: row.profile.id }, params: { actor: row.profile.user.name, ...display(row.request, await sportOf(row, row.request)) } });
  return present(row, "player");
}

async function acceptMatchInvite(userId: string, invite: Invite, seen?: z.infer<typeof answerInviteBody>) {
  if (!invite.requestId) throw AppError.conflict("REQUEST_NOT_OPEN", "This match is no longer available");
  const requestId = invite.requestId;
  const result = await prisma.$transaction(async (tx) => {
    const request = await lockRequest(tx, requestId);
    const current = await tx.invite.findUniqueOrThrow({ where: { id: invite.id } });
    if (current.status === "ACCEPTED") return null;
    if (current.status !== "PENDING") throw AppError.conflict("INVITE_NOT_PENDING", "This invitation was already answered");
    const [application, playerSport, organiser, controls] = await Promise.all([
      tx.application.findUnique({ where: { requestId_playerId: { requestId, playerId: userId } } }),
      tx.playerSport.findFirst({
        where: { profileId: current.profileId, sportId: request.sportId, isVisible: true, hiddenByAdminAt: null, profile: { isVisible: true, hiddenByAdminAt: null } },
        select: { positions: true },
      }),
      tx.user.findUnique({ where: { id: request.createdById }, select: { status: true } }),
      controlsForPair(userId, current.recruiterId, tx),
    ]);
    if (controls.some((c) => c.blocked)) throw AppError.forbidden("INVITE_UNAVAILABLE", "This invitation is unavailable");
    const alreadyAccepted = application?.status === "ACCEPTED";
    if (request.createdById !== current.recruiterId || request.sportId !== current.sportId || request.isHidden || organiser?.status !== "ACTIVE" ||
        !tournamentAllowsRecruiting(request.tournament) || request.matchAt.getTime() <= Date.now() || (request.status !== "OPEN" && !(alreadyAccepted && request.status === "FILLED")) ||
        (!alreadyAccepted && request.playersAccepted >= request.playersNeeded)) {
      throw AppError.conflict("REQUEST_NOT_OPEN", "This match is no longer accepting players");
    }
    if (seen?.matchAt && (new Date(seen.matchAt).getTime() !== request.matchAt.getTime() || seen.venueText !== request.venueText)) {
      throw AppError.conflict("INVITE_MATCH_CHANGED", "The match time or venue changed. Review the invitation before accepting.");
    }
    assertMatchTerms(request, current, playerSport?.positions);
    if (alreadyAccepted && (application.proposedRate !== current.offeredRate || (application.invitedPosition && application.invitedPosition !== current.position))) {
      throw AppError.conflict("APPLICATION_EXISTS", "You already have a spot with different terms");
    }
    const now = new Date();
    const roster = alreadyAccepted ? application : await tx.application.upsert({
      where: { requestId_playerId: { requestId, playerId: userId } },
      create: { requestId, playerId: userId, status: "ACCEPTED", respondedAt: now, proposedRate: current.offeredRate, invitedPosition: current.position },
      update: { status: "ACCEPTED", respondedAt: now, proposedRate: current.offeredRate, invitedPosition: current.position, waitlistedAt: null, feePaidAt: null, attendance: null, attendanceMarkedAt: null },
    });
    const changed = await tx.invite.updateMany({
      where: { id: invite.id, status: "PENDING" },
      data: { status: "ACCEPTED", respondedAt: now, applicationId: roster.id },
    });
    if (!changed.count) throw AppError.conflict("INVITE_NOT_PENDING", "This invitation was already answered");
    const filled = !alreadyAccepted && request.playersAccepted + 1 >= request.playersNeeded;
    if (!alreadyAccepted) {
      await tx.playerRequest.update({ where: { id: requestId }, data: { playersAccepted: { increment: 1 }, ...(filled && { status: "FILLED" }) } });
    }
    return { row: await tx.invite.findUniqueOrThrow({ where: { id: invite.id }, include }), filled };
  });
  if (result?.filled) runInBackground("filled", () => notifyFilled(requestId));
  return result?.row;
}

export async function declineInvite(userId: string, id: string) {
  const row = await transition(id, { playerUserId: userId }, "PENDING", "DECLINED");
  notify({ userIds: [row.recruiterId], senderId: userId, type: "INVITE_DECLINED", data: { inviteId: id }, params: { actor: row.profile.user.name } });
  return present(row, "player");
}

export async function withdrawInvite(recruiterId: string, id: string) {
  return present(await transition(id, { recruiterId }, "PENDING", "WITHDRAWN"), "recruiter");
}
