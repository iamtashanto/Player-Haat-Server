import type { z } from "zod";
import { AppError } from "../../lib/errors.js";
import { cursorArgs, toPage, type pageQuery } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { profileInclude, toPlayerCard } from "../players/players.presenter.js";
import { cardExtras } from "../players/reliability.service.js";
import { lockRequest } from "./request-lock.js";
import { tournamentAllowsRecruiting } from "./requests.presenter.js";
import type { confirmAttendanceBody } from "./requests.schema.js";

export async function confirmAttendance(userId: string, id: string, seen: z.infer<typeof confirmAttendanceBody>) {
  return prisma.$transaction(async (tx) => {
    const match = await lockRequest(tx, id);
    const application = await tx.application.findUnique({
      where: { requestId_playerId: { requestId: id, playerId: userId } },
      select: { id: true, status: true, attendanceConfirmedAt: true },
    });
    if (application?.status !== "ACCEPTED") {
      throw AppError.forbidden("APPLICATION_NOT_ACCEPTED", "Only accepted players can confirm attendance");
    }
    const now = new Date();
    if (match.kind !== "MATCH" || match.isHidden || !tournamentAllowsRecruiting(match.tournament) || !["OPEN", "FILLED"].includes(match.status) || match.matchAt <= now) {
      throw AppError.conflict("REQUEST_NOT_OPEN", "This match is no longer accepting attendance confirmations");
    }
    if (match.matchAt.getTime() !== new Date(seen.matchAt).getTime() || match.venueText !== seen.venueText) {
      throw AppError.conflict("ATTENDANCE_MATCH_CHANGED", "The match time or venue changed. Review it before confirming.");
    }
    if (application.attendanceConfirmedAt) return { attendanceConfirmedAt: application.attendanceConfirmedAt.toISOString() };
    await tx.application.update({ where: { id: application.id }, data: { attendanceConfirmedAt: now } });
    return { attendanceConfirmedAt: now.toISOString() };
  });
}

export async function previousPlayers(userId: string, id: string, query: z.infer<typeof pageQuery>, replacements = false) {
  const match = await prisma.playerRequest.findUnique({
    where: { id },
    select: {
      createdById: true, sportId: true, districtId: true, kind: true, status: true, isHidden: true, matchAt: true, positionsNeeded: true,
      tournament: { select: { status: true, hiddenByAdmin: true, createdBy: { select: { status: true } } } },
    },
  });
  if (!match) throw AppError.notFound("REQUEST_NOT_FOUND", "Request not found");
  if (match.createdById !== userId) throw AppError.forbidden("REQUEST_NOT_OWNER", "Only the organiser can see previous players");
  const now = new Date();
  if (match.kind !== "MATCH" || match.status !== "OPEN" || match.isHidden || match.matchAt <= now || !tournamentAllowsRecruiting(match.tournament)) {
    throw AppError.conflict("REQUEST_NOT_OPEN", "Choose an upcoming match with open places");
  }

  const rows = await prisma.playerProfile.findMany({
    where: {
      isVisible: true, hiddenByAdminAt: null,
      ...(replacements && {
        districtId: match.districtId,
        OR: [
          { availability: { some: { sportId: match.sportId, startsAt: { lte: match.matchAt }, endsAt: { gt: match.matchAt } } } },
          { sports: { some: { sportId: match.sportId, isVisible: true, hiddenByAdminAt: null,
            availabilityWindows: { some: { startsAt: { lte: match.matchAt }, endsAt: { gt: match.matchAt } } },
          } } },
        ],
      }),
      sports: { some: {
        sportId: match.sportId, isVisible: true, hiddenByAdminAt: null,
        positions: match.positionsNeeded.length ? { hasSome: match.positionsNeeded } : { isEmpty: false },
      } },
      invites: { none: { requestId: id, recruiterId: userId, rosterInvite: true, status: "PENDING" } },
      user: {
        id: { not: userId }, status: "ACTIVE",
        contactControls: { none: { targetUserId: userId, blocked: true } },
        controlledBy: { none: { userId, blocked: true } },
        applications: {
          ...(!replacements && { some: { attendance: "ATTENDED", status: "ACCEPTED", request: {
            createdById: userId, sportId: match.sportId, kind: "MATCH", isHidden: false,
            status: { not: "CANCELLED" }, matchAt: { lt: now },
          } } }),
          none: { requestId: id, status: { in: ["ACCEPTED", ...(replacements ? ["PENDING", "WAITLISTED"] as const : [])] } },
        },
      },
    },
    include: profileInclude,
    orderBy: [{ lastActiveAt: "desc" }, { id: "asc" }],
    ...cursorArgs(query.cursor, query.limit),
  });
  const { items, nextCursor } = toPage(rows, query.limit);
  const extras = await cardExtras(items);
  return { items: items.map((row) => toPlayerCard(row, [match.sportId], false, extras)), nextCursor };
}
