import { randomInt } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { Router, type Request } from "express";
import { AppError } from "../../lib/errors.js";
import { ok, valid } from "../../lib/http.js";
import { prisma } from "../../lib/prisma.js";
import { z } from "../../lib/zod.js";
import { registerRoute } from "../../lib/openapi.js";
import { authUser } from "../../middlewares/auth.js";
import { createRateLimiter } from "../../middlewares/rate-limit.js";
import { validate } from "../../middlewares/validate.js";
import { lockRequest } from "../requests/request-lock.js";
import { recomputeEverything } from "../ratings/ratings.service.js";

const minute = 60_000;
const params = z.object({ requestId: z.string().min(1).max(40) });
const statuses = z.enum(["GOING", "MAYBE", "DECLINED"]);
const rsvpBody = z.strictObject({ status: statuses });
const checkInBody = z.strictObject({ code: z.string().regex(/^\d{8}$/) });
const limiter = createRateLimiter({ windowMs: minute, limit: 30 });
const checkInLimiter = createRateLimiter({ windowMs: minute, limit: 12 });

const select = {
  id: true, kind: true, seriesId: true, createdById: true, matchAt: true, status: true, isHidden: true,
  checkInCode: true, checkInExpiresAt: true, createdBy: { select: { status: true } },
} satisfies Prisma.PlayerRequestSelect;
type Game = Prisma.PlayerRequestGetPayload<{ select: typeof select }>;

async function load(db: Prisma.TransactionClient, requestId: string, userId: string) {
  const game = await db.playerRequest.findUnique({ where: { id: requestId }, select });
  if (!game || game.kind !== "MATCH" || (game.createdById !== userId && (game.isHidden || game.createdBy.status !== "ACTIVE"))) {
    throw AppError.notFound("WEEKLY_GAME_NOT_FOUND", "Weekly game not found");
  }
  const owner = game.createdById === userId;
  const [member, app] = owner ? [null, null] as const : await Promise.all([
    game.seriesId ? db.seriesMember.findUnique({ where: { seriesId_userId: { seriesId: game.seriesId, userId } }, select: { id: true } }) : null,
    db.application.findFirst({ where: { requestId, playerId: userId, status: "ACCEPTED" }, select: { id: true, attendance: true } }),
  ]);
  return { game, owner, member, app };
}

const active = (game: Game) => game.status === "OPEN" || game.status === "FILLED";
function checkInOpen(game: Game, now: Date) {
  const fromKickoff = now.getTime() - game.matchAt.getTime();
  return active(game) && !game.isHidden && fromKickoff >= -30 * minute && fromKickoff < 120 * minute;
}

async function roster(userId: string, requestId: string) {
  const { game, owner, member, app } = await load(prisma, requestId, userId);
  const now = new Date();
  const eligible = !!game.seriesId && !!(member || app);
  const open = checkInOpen(game, now);
  const validCode = open && !!game.checkInExpiresAt && now < game.checkInExpiresAt;
  const where = { requestId_userId: { requestId, userId } };
  const mine = eligible ? await prisma.weeklyRsvp.findUnique({ where, select: { status: true } }) : null;
  let players: { id: string; name: string; rsvp: string | null; accepted: boolean; attendance: string | null }[] = [];
  if (owner) {
    const [responses, accepted, regulars] = await Promise.all([
      prisma.weeklyRsvp.findMany({ where: { requestId, user: { status: "ACTIVE" } }, select: { userId: true, status: true } }),
      prisma.application.findMany({
        where: { requestId, status: "ACCEPTED", player: { status: "ACTIVE" } },
        select: { playerId: true, attendance: true, player: { select: { name: true } } },
      }),
      game.seriesId ? prisma.seriesMember.findMany({ where: { seriesId: game.seriesId, user: { status: "ACTIVE" } }, select: { userId: true, user: { select: { name: true } } } }) : [],
    ]);
    const statuses = new Map(responses.map((row) => [row.userId, row.status]));
    const byId = new Map<string, (typeof players)[number]>();
    for (const row of regulars) byId.set(row.userId, { id: row.userId, name: row.user.name, rsvp: statuses.get(row.userId) ?? null, accepted: false, attendance: null });
    for (const row of accepted) byId.set(row.playerId, { id: row.playerId, name: row.player.name, rsvp: statuses.get(row.playerId) ?? null, accepted: true, attendance: row.attendance });
    players = [...byId.values()].sort((a, b) => Number(b.accepted) - Number(a.accepted) || a.name.localeCompare(b.name));
  }
  return {
    owner,
    canRsvp: eligible && active(game) && now < game.matchAt,
    rsvp: mine?.status ?? null,
    attendance: app?.attendance ?? null,
    canCheckIn: !!app && app.attendance === null && validCode,
    canIssueCode: owner && open,
    code: owner && validCode ? game.checkInCode : null,
    expiresAt: owner && validCode ? game.checkInExpiresAt?.toISOString() ?? null : null,
    players,
  };
}

export const weeklyRosterRoutes = Router();
const ids = (req: Request) => ({
  requestId: valid<unknown, z.infer<typeof params>>(req).params.requestId, userId: authUser(req).userId,
});

weeklyRosterRoutes.get("/:requestId/weekly-roster", validate({ params }), async (req, res) => {
  const { userId, requestId } = ids(req);
  ok(res, await roster(userId, requestId));
});

weeklyRosterRoutes.put("/:requestId/weekly-roster/rsvp", limiter, validate({ params, body: rsvpBody }), async (req, res) => {
  const { userId, requestId } = ids(req);
  const { status } = valid<z.infer<typeof rsvpBody>>(req).body;
  await prisma.$transaction(async (tx) => {
    await lockRequest(tx, requestId);
    const { member, app, game } = await load(tx, requestId, userId);
    if (!game.seriesId || (!member && !app)) throw AppError.forbidden("WEEKLY_RSVP_UNAVAILABLE", "Join the weekly regulars or be accepted for this game first");
    if (!active(game) || new Date() >= game.matchAt) throw AppError.conflict("WEEKLY_RSVP_CLOSED", "RSVP is closed");
    await tx.weeklyRsvp.upsert({
      where: { requestId_userId: { requestId, userId } }, create: { requestId, userId, status }, update: { status },
    });
  });
  ok(res, await roster(userId, requestId));
});

weeklyRosterRoutes.post("/:requestId/weekly-roster/code", limiter, validate({ params }), async (req, res) => {
  const { userId, requestId } = ids(req);
  await prisma.$transaction(async (tx) => {
    await lockRequest(tx, requestId);
    const { game, owner } = await load(tx, requestId, userId);
    const now = new Date();
    if (!owner) throw AppError.forbidden("REQUEST_NOT_OWNER", "Only the organiser can issue a code");
    if (!checkInOpen(game, now)) throw AppError.conflict("WEEKLY_CHECK_IN_CLOSED", "Check-in opens 30 minutes before the match and closes two hours after it starts");
    let code: string;
    do {
      code = randomInt(0, 100_000_000).toString().padStart(8, "0");
    } while (code === game.checkInCode);
    await tx.playerRequest.update({
      where: { id: requestId },
      data: {
        checkInCode: code,
        checkInExpiresAt: new Date(Math.min(now.getTime() + 45 * minute, game.matchAt.getTime() + 120 * minute)),
      },
    });
  });
  ok(res, await roster(userId, requestId));
});

weeklyRosterRoutes.post("/:requestId/weekly-roster/check-in", checkInLimiter, validate({ params, body: checkInBody }), async (req, res) => {
  const { userId, requestId } = ids(req);
  const { code } = valid<z.infer<typeof checkInBody>>(req).body;
  await prisma.$transaction(async (tx) => {
    await lockRequest(tx, requestId);
    const { game, app } = await load(tx, requestId, userId);
    if (!app) throw AppError.forbidden("WEEKLY_CHECK_IN_UNAVAILABLE", "Only accepted players can check in");
    if (app.attendance === "ATTENDED") return;
    if (app.attendance) throw AppError.conflict("ATTENDANCE_ALREADY_MARKED", "The organiser already marked your attendance");
    const now = new Date();
    if (!checkInOpen(game, now) || !game.checkInExpiresAt || now >= game.checkInExpiresAt) {
      throw AppError.conflict("WEEKLY_CHECK_IN_CLOSED", "Ask the organiser for an active check-in code");
    }
    if (game.checkInCode !== code) throw AppError.invalid("code", "Check the code with your organiser");
    await tx.application.update({ where: { id: app.id }, data: { attendance: "ATTENDED", attendanceMarkedAt: now } });
    await recomputeEverything(tx, userId);
  });
  ok(res, await roster(userId, requestId));
});

const rosterResponse = z.object({
  owner: z.boolean(), canRsvp: z.boolean(), rsvp: statuses.nullable(),
  attendance: z.enum(["ATTENDED", "NO_SHOW"]).nullable(), canCheckIn: z.boolean(), canIssueCode: z.boolean(),
  code: z.string().nullable(), expiresAt: z.iso.datetime().nullable(),
  players: z.array(z.object({
    id: z.string(), name: z.string(), rsvp: statuses.nullable(), accepted: z.boolean(),
    attendance: z.enum(["ATTENDED", "NO_SHOW"]).nullable(),
  })),
});
const base = { tag: "Weekly games", auth: true, params, response: rosterResponse, errors: [403, 404, 409, 422, 429] };
const path = "/requests/{requestId}/weekly-roster";
registerRoute({ ...base, method: "get", path, summary: "My RSVP and check-in availability, or the organiser's roster" });
registerRoute({ ...base, method: "put", path: `${path}/rsvp`, summary: "Set my RSVP without reserving a spot", body: rsvpBody });
registerRoute({ ...base, method: "post", path: `${path}/code`, summary: "Issue or rotate the organiser's check-in code" });
registerRoute({ ...base, method: "post", path: `${path}/check-in`, summary: "Mark my attendance with the organiser's code", body: checkInBody });
