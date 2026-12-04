import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { AppError } from "../../lib/errors.js";
import { cursorArgs, toPage } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { assertValidLocation } from "../locations/location.service.js";
import { notify, runInBackground } from "../notifications/notifier.js";
import { notifyFilled } from "../notifications/triggers.js";
import { getPricing, getPublicConfig } from "../app-config/app-config.service.js";
import { spendCredits } from "../billing/credits.service.js";
import { announceNewRequest } from "./matching.service.js";
import { notifyPromotions, promoteWaitlist } from "../applications/applications.service.js";
import { lockRequest } from "./request-lock.js";
import { toRequest, requestInclude, recruitingTournament, groundFeeShare, type RequestRow, type ViewerContext } from "./requests.presenter.js";
import { MAX_DAYS_AHEAD, MAX_OPEN_REQUESTS, type createRequestBody, type featuredQuery, type mapQuery, type resultBody, type feedQuery, type mineQuery, type updateRequestBody } from "./requests.schema.js";

type Tx = Prisma.TransactionClient;
const DAY_MS = 86_400_000;

const display = (r: RequestRow) => ({
  sport: { bn: r.sport.nameBn, en: r.sport.nameEn },
  venue: r.venueText,
  when: r.matchAt,
});

// ───────────────────────── helpers ─────────────────────────

/** The viewer's own application per request, so the app can render "Applied ✓" without N calls. */
async function viewerContext(viewerId: string, rows: RequestRow[], withPending = false): Promise<ViewerContext> {
  const ids = rows.map((r) => r.id);
  const eventIds = rows.filter((r) => r.kind === "EVENT").map((r) => r.id);
  const [mine, pending, waiting, interestCounts, previewRows, paid] = await Promise.all([
    prisma.application.findMany({
      where: { playerId: viewerId, requestId: { in: ids } },
      select: { id: true, requestId: true, status: true, waitlistedAt: true, createdAt: true, feePaidAt: true, attendanceConfirmedAt: true },
    }),
    withPending
      ? prisma.application.groupBy({
          by: ["requestId"],
          where: { requestId: { in: ids }, status: "PENDING" },
          _count: { _all: true },
        })
      : [],
    prisma.application.groupBy({ by: ["requestId"], where: { requestId: { in: ids }, status: "WAITLISTED" }, _count: { _all: true } }),
    prisma.application.groupBy({ by: ["requestId"], where: { requestId: { in: ids }, status: { in: ["PENDING", "ACCEPTED"] } }, _count: { _all: true } }),
    // A few faces for events, so a player sees who else is going. Only players who are publicly visible.
    eventIds.length === 0
      ? []
      : prisma.application.findMany({
          where: { requestId: { in: eventIds }, status: { in: ["PENDING", "ACCEPTED"] }, player: { status: "ACTIVE", playerProfile: { is: { isVisible: true, hiddenByAdminAt: null } } } },
          orderBy: { createdAt: "desc" },
          take: eventIds.length * 6,
          select: { requestId: true, player: { select: { name: true, avatarUrl: true, playerProfile: { select: { id: true } } } } },
        }),
    withPending
      ? prisma.application.groupBy({ by: ["requestId"], where: { requestId: { in: ids }, status: "ACCEPTED", feePaidAt: { not: null } }, _count: { _all: true } })
      : [],
  ]);
  const previews = new Map<string, { profileId: string; name: string; avatarUrl: string | null }[]>();
  for (const a of previewRows) {
    const list = previews.get(a.requestId) ?? [];
    if (list.length < 5 && a.player.playerProfile) list.push({ profileId: a.player.playerProfile.id, name: a.player.name, avatarUrl: a.player.avatarUrl });
    previews.set(a.requestId, list);
  }
  // Where the viewer stands in the queue: 1 = next in.
  const position = new Map<string, number>();
  for (const a of mine.filter((m) => m.status === "WAITLISTED")) {
    const ahead = await prisma.application.count({
      where: { requestId: a.requestId, status: "WAITLISTED", OR: [{ waitlistedAt: { lt: a.waitlistedAt ?? a.createdAt } }, { waitlistedAt: null, createdAt: { lt: a.createdAt } }] },
    });
    position.set(a.requestId, ahead + 1);
  }
  return {
    waitlistCounts: new Map(waiting.map((w) => [w.requestId, w._count._all])),
    interest: new Map(interestCounts.map((c) => [c.requestId, { count: c._count._all, preview: previews.get(c.requestId) ?? [] }])),
    viewerId,
    myApplications: new Map(mine.map((a) => [a.requestId, { id: a.id, feePaid: !!a.feePaidAt, attendanceConfirmedAt: a.attendanceConfirmedAt, status: a.status, ...(a.status === "WAITLISTED" && { waitlistPosition: position.get(a.requestId) ?? 1 }) }])),
    pendingCounts: withPending ? new Map(pending.map((p) => [p.requestId, p._count._all])) : undefined,
    paidCounts: withPending ? new Map(paid.map((p) => [p.requestId, p._count._all])) : undefined,
  };
}

async function presentOne(viewerId: string, r: RequestRow) {
  return toRequest(r, await viewerContext(viewerId, [r], r.createdById === viewerId));
}

function assertOwner(r: { createdById: string }, userId: string) {
  if (r.createdById !== userId) throw AppError.forbidden("REQUEST_NOT_OWNER", "Only the person who posted this request can do that");
}

function assertStillActive(r: { status: string }) {
  if (r.status !== "OPEN" && r.status !== "FILLED") {
    throw AppError.conflict("REQUEST_CLOSED", `This request is ${r.status.toLowerCase()}`);
  }
}

/** Cross-field rules shared by create and update. */
function validateState(s: { matchAt: Date; isPaid: boolean; budgetMin: number | null; budgetMax: number | null }, opts: { checkTime: boolean }) {
  if (opts.checkTime) {
    const now = Date.now();
    if (s.matchAt.getTime() <= now) throw AppError.invalid("matchAt", "Match time must be in the future");
    if (s.matchAt.getTime() > now + MAX_DAYS_AHEAD * DAY_MS) throw AppError.invalid("matchAt", `At most ${MAX_DAYS_AHEAD} days ahead`);
  }
  if (!s.isPaid && (s.budgetMin !== null || s.budgetMax !== null)) {
    throw AppError.invalid("isPaid", "A budget can only be set on a paid request");
  }
  if (s.budgetMin !== null && s.budgetMax !== null && s.budgetMin > s.budgetMax) {
    throw AppError.invalid("budgetMin", "budgetMin must be ≤ budgetMax");
  }
}

async function assertPositionsFor(sportId: number, positions: string[]) {
  if (positions.length === 0) return;
  const valid = new Set((await prisma.position.findMany({ where: { sportId }, select: { code: true } })).map((p) => p.code));
  const unknown = positions.filter((p) => !valid.has(p));
  if (unknown.length) throw AppError.invalid("positionsNeeded", `Unknown position(s): ${unknown.join(", ")}. Valid: ${[...valid].join(", ")}`);
}

// ───────────────────────── create ─────────────────────────

export async function createRequest(userId: string, input: z.infer<typeof createRequestBody>, extra: { seriesId?: string; seriesAsOf?: Date; seriesUpdatedAt?: Date } = {}) {
  const retry = () => input.publishKey ? prisma.playerRequest.findUnique({
    where: { createdById_publishKey: { createdById: userId, publishKey: input.publishKey } },
    include: requestInclude,
  }) : null;
  const existing = await retry();
  if (existing) return presentOne(userId, existing);

  const sport = await prisma.sport.findFirst({ where: { id: input.sportId, isActive: true }, select: { id: true } });
  if (!sport) throw AppError.invalid("sportId", "Unknown or inactive sport");

  const kind = input.kind ?? "MATCH";
  if (kind === "EVENT") {
    const poster = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true, recruiterProfile: { select: { id: true } } } });
    if (poster.role !== "RECRUITER" && !poster.recruiterProfile) throw AppError.forbidden("EVENT_RECRUITERS_ONLY", "Only recruiters can launch events");
  }

  const matchAt = new Date(input.matchAt);
  const isPaid = input.isPaid ?? false;
  const budgetMin = input.budgetMin ?? null;
  const budgetMax = input.budgetMax ?? null;
  const positionsNeeded = [...new Set(input.positionsNeeded ?? [])];
  validateState({ matchAt, isPaid, budgetMin, budgetMax }, { checkTime: true });
  await assertPositionsFor(input.sportId, positionsNeeded);
  await assertValidLocation(input);

  if (input.teamId) {
    const team = await prisma.team.findUnique({ where: { id: input.teamId }, select: { captainId: true, sportId: true } });
    if (!team || team.captainId !== userId) throw AppError.invalid("teamId", "You can only post for a team you captain");
    if (team.sportId !== input.sportId) throw AppError.invalid("teamId", "Team plays a different sport");
  }

  const open = await prisma.playerRequest.count({
    where: { createdById: userId, status: { in: ["OPEN", "FILLED"] }, matchAt: { gt: new Date() } },
  });
  if (open >= MAX_OPEN_REQUESTS) {
    const result = await retry();
    if (result) return presentOne(userId, result);
    throw AppError.conflict("REQUEST_LIMIT", `You can have at most ${MAX_OPEN_REQUESTS} active upcoming requests`);
  }

  const insert = (db: Prisma.TransactionClient): Promise<RequestRow> => db.playerRequest.create({
    data: {
      createdById: userId,
      publishKey: input.publishKey,
      teamId: input.teamId ?? null,
      tournamentId: input.tournamentId ?? null,
      sportId: input.sportId,
      matchAt,
      venueText: input.venueText,
      districtId: input.districtId,
      upazilaId: input.upazilaId,
      unionId: input.unionId ?? null,
      positionsNeeded,
      playersNeeded: input.playersNeeded ?? 1,
      isPaid,
      budgetMin,
      budgetMax,
      notes: input.notes ?? null,
      kind,
      joinMode: kind === "MATCH" ? (input.joinMode ?? "APPROVAL") : "APPROVAL",
      title: kind === "EVENT" ? (input.title ?? null) : null,
      seriesId: extra.seriesId ?? null,
      venueLat: input.venueLat ?? null,
      venueLng: input.venueLng ?? null,
      isTurf: kind === "MATCH" ? (input.isTurf ?? false) : false,
      feeMode: input.feeMode ?? "TOTAL",
      groundFee: kind === "MATCH" ? (input.groundFee ?? null) : null,
      feePayTo: kind === "MATCH" && input.groundFee != null ? (input.feePayTo || null) : null,
    },
    include: requestInclude,
  });
  const seriesId = extra.seriesId;
  const create = () => seriesId ? prisma.$transaction(async (tx) => {
    const [series] = await tx.$queryRaw<{ isActive: boolean; updatedAt: Date }[]>`SELECT "isActive", "updatedAt" FROM "GameSeries" WHERE id = ${seriesId} FOR UPDATE`;
    if (!series?.isActive || (extra.seriesUpdatedAt && series.updatedAt.getTime() !== extra.seriesUpdatedAt.getTime()) || await tx.playerRequest.count({
      where: { seriesId, OR: [{ matchAt }, { status: { in: ["OPEN", "FILLED"] }, matchAt: { gt: extra.seriesAsOf ?? new Date() } }] },
    })) {
      throw AppError.conflict("SERIES_GAME_ALREADY_HANDLED", "This weekly game has already been handled");
    }
    return insert(tx);
  }) : input.tournamentId ? createTournamentOpening(input.tournamentId) : insert(prisma);

  let created;
  try {
    created = await create();
  } catch (err) {
    const result = await retry();
    if (result) return presentOne(userId, result);
    throw err;
  }

  announceNewRequest(created.id);
  return presentOne(userId, created);

  function createTournamentOpening(tournamentId: string) {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Tournament" WHERE id = ${tournamentId} FOR UPDATE`;
      const tournament = kind === "MATCH" && await tx.tournament.findFirst({
        where: {
          ...recruitingTournament, id: tournamentId, sportId: input.sportId, districtId: input.districtId, upazilaId: input.upazilaId,
          OR: [{ createdById: userId }, ...(input.teamId ? [{ teams: { some: { teamId: input.teamId, team: { captainId: userId } } } }] : [])],
        },
        select: { id: true },
      });
      if (!tournament) throw AppError.invalid("tournamentId", "Choose an active tournament you organise or have entered with this team in the same area");
      return insert(tx);
    });
  }
}

// ───────────────────────── map ─────────────────────────

/** Open, upcoming games that can be drawn on a map: the organiser's pin, else the upazila (or district) centre. */
function groundFeeFilter(hasFee?: boolean): Prisma.PlayerRequestWhereInput {
  if (hasFee === undefined) return {};
  if (hasFee) return { groundFee: { gt: 0 } };
  return { AND: [{ OR: [{ groundFee: null }, { groundFee: 0 }] }] };
}

export async function mapGames(q: z.infer<typeof mapQuery>, viewerId?: string) {
  const rows = await prisma.playerRequest.findMany({
    where: {
      status: "OPEN",
      isHidden: false,
      matchAt: { gt: new Date() },
      createdBy: { status: "ACTIVE" },
      ...(q.sportId && { sportId: q.sportId }),
      ...(q.districtId && { districtId: q.districtId }),
      ...(q.upazilaId && { upazilaId: q.upazilaId }),
      ...(q.kind && { kind: q.kind }),
      ...(q.unionId !== undefined && { unionId: q.unionId }),
      ...(q.isPaid !== undefined && { isPaid: q.isPaid }),
      AND: [groundFeeFilter(q.hasGroundFee), { OR: [{ tournamentId: null }, { tournament: recruitingTournament }] }],
      ...(q.excludeMine && viewerId && { createdById: { not: viewerId } }),
      ...(q.position && q.sportId !== undefined && { OR: [{ positionsNeeded: { has: q.position } }, { positionsNeeded: { isEmpty: true } }] }),
      ...(q.turf !== undefined && { isTurf: q.turf }),
    },
    orderBy: [{ matchAt: "asc" }, { id: "asc" }],
    take: 300,
    select: {
      id: true, kind: true, title: true, districtId: true, upazilaId: true, unionId: true, matchAt: true, venueText: true, playersNeeded: true, playersAccepted: true, isPaid: true, groundFee: true, feeMode: true, venueLat: true, venueLng: true,
      sport: { select: { id: true, code: true, nameBn: true, nameEn: true } },
      upazila: { select: { lat: true, lng: true } },
      district: { select: { lat: true, lng: true } },
    },
  });
  return rows.flatMap((r) => {
    const pin = r.venueLat != null && r.venueLng != null;
    const c = pin ? { lat: r.venueLat!, lng: r.venueLng! } : r.upazila.lat != null && r.upazila.lng != null ? r.upazila : r.district.lat != null && r.district.lng != null ? r.district : null;
    if (!c || c.lat == null || c.lng == null) return [];
    return [{ id: r.id, lat: c.lat, lng: c.lng, exact: pin, kind: r.kind, title: r.title, sport: r.sport, matchAt: r.matchAt.toISOString(), venueText: r.venueText, spotsLeft: Math.max(0, r.playersNeeded - r.playersAccepted), isPaid: r.isPaid, groundFeeShare: groundFeeShare(r), ...(q.nearDistrictId !== undefined && { nearbyRank: areaRank(r, q) }) }];
  });
}

// ───────────────────────── read ─────────────────────────

export async function getRequest(viewerId: string, id: string) {
  const r = await prisma.playerRequest.findUnique({ where: { id }, include: requestInclude });
  // Hidden / suspended-poster requests don't exist for anyone but the poster.
  const hiddenFromViewer = r && r.createdById !== viewerId && (r.isHidden || (await isSuspended(r.createdById)));
  if (!r || hiddenFromViewer) throw AppError.notFound("REQUEST_NOT_FOUND", "Request not found");
  return presentOne(viewerId, r);
}

const isSuspended = async (userId: string) =>
  (await prisma.user.findUnique({ where: { id: userId }, select: { status: true } }))?.status !== "ACTIVE";

/** Open, upcoming requests from other people, soonest first. */
export async function feed(viewerId: string, q: z.infer<typeof feedQuery>) {
  const where: Prisma.PlayerRequestWhereInput = {
    status: "OPEN",
    isHidden: false,
    matchAt: { gt: new Date() },
    createdById: { not: viewerId },
    createdBy: { status: "ACTIVE" },
    ...(q.sportId !== undefined && { sportId: q.sportId }),
    ...(q.districtId !== undefined && { districtId: q.districtId }),
    ...(q.upazilaId !== undefined && { upazilaId: q.upazilaId }),
    ...(q.unionId !== undefined && { unionId: q.unionId }),
    ...(q.isPaid !== undefined && { isPaid: q.isPaid }),
    AND: [
      groundFeeFilter(q.hasGroundFee),
      q.tournamentId ? { tournamentId: q.tournamentId, tournament: recruitingTournament } : {
        OR: [{ tournamentId: null }, { tournament: recruitingTournament }],
      },
    ],
    ...(q.kind && { kind: q.kind }),
    ...(q.turf !== undefined && { isTurf: q.turf }),
    // A request listing no positions is open to everyone, so it matches any position filter.
    ...(q.position && { OR: [{ positionsNeeded: { has: q.position } }, { positionsNeeded: { isEmpty: true } }] }),
  };
  if (q.forMe) {
    const me = await prisma.playerProfile.findUnique({
      where: { userId: viewerId },
      select: { districtId: true, upazilaId: true, unionId: true, sports: { select: { sportId: true, positions: true, khepAvailable: true, rateMin: true, rateMax: true, travelRadius: true } } },
    });
    if (me && me.sports.length > 0) {
      // the same rule that decides who is told about a new game, read from the other side
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        {
          OR: me.sports.map((ps) => ({
            sportId: ps.sportId,
            AND: [
              { OR: [{ positionsNeeded: { isEmpty: true } }, ...(ps.positions.length ? [{ positionsNeeded: { hasSome: ps.positions } }] : [])] },
              ps.travelRadius === "UNION" ? (me.unionId !== null ? { unionId: me.unionId } : { upazilaId: me.upazilaId }) : ps.travelRadius === "UPAZILA" ? { upazilaId: me.upazilaId } : { districtId: me.districtId },
              ps.khepAvailable
                ? { OR: [{ isPaid: false }, { isPaid: true, AND: [{ OR: [{ budgetMax: null }, ...(ps.rateMin !== null ? [{ budgetMax: { gte: ps.rateMin } }] : [{ id: { not: "" } }])] }, { OR: [{ budgetMin: null }, ...(ps.rateMax !== null ? [{ budgetMin: { lte: ps.rateMax } }] : [{ id: { not: "" } }])] }] }] }
                : { isPaid: false },
            ],
          })),
        },
      ];
    }
  }
  if (q.sort === "near") return nearFeed(viewerId, where, q);
  const rows = await prisma.playerRequest.findMany({
    where,
    include: requestInclude,
    orderBy: [{ matchAt: "asc" }, { id: "asc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  const ctx = await viewerContext(viewerId, items);
  return { items: items.map((r) => toRequest(r, ctx)), nextCursor };
}

const NEAR_WINDOW = 300; // open games are few; rank a bounded window in memory and page it with an offset cursor

function areaRank(
  game: { unionId: number | null; upazilaId: number; districtId: number },
  area: { nearUnionId?: number; nearUpazilaId?: number; nearDistrictId?: number },
) {
  if (game.unionId === area.nearUnionId) return 0;
  if (game.upazilaId === area.nearUpazilaId) return 1;
  return game.districtId === area.nearDistrictId ? 2 : 3;
}

/** Same union → same upazila → same district → rest, soonest first inside each band. */
async function nearFeed(viewerId: string, where: Prisma.PlayerRequestWhereInput, q: z.infer<typeof feedQuery>) {
  const offset = (() => {
    if (!q.cursor) return 0;
    const m = /^o:(\d{1,6})$/.exec(q.cursor);
    if (!m) throw AppError.invalid("cursor", "Invalid or mismatched cursor");
    return Number(m[1]);
  })();
  const rows = await prisma.playerRequest.findMany({ where, include: requestInclude, orderBy: [{ matchAt: "asc" }, { id: "asc" }], take: NEAR_WINDOW });
  const sorted = rows.map((r, i) => ({ r, i, k: areaRank(r, q) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.r);
  const items = sorted.slice(offset, offset + q.limit);
  const nextCursor = offset + q.limit < sorted.length ? `o:${offset + q.limit}` : null;
  const ctx = await viewerContext(viewerId, items);
  return { items: items.map((r) => toRequest(r, ctx)), nextCursor };
}

export async function myRequests(userId: string, q: z.infer<typeof mineQuery>) {
  const rows = await prisma.playerRequest.findMany({
    where: { createdById: userId, ...(q.status && { status: q.status }), ...(q.kind && { kind: q.kind }),
      ...(q.upcoming && { isHidden: false, matchAt: { gt: new Date() }, OR: [{ tournamentId: null }, { tournament: recruitingTournament }] }) },
    include: requestInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  const ctx = await viewerContext(userId, items, true);
  return { items: items.map((r) => toRequest(r, ctx)), nextCursor };
}

// ───────────────────────── update ─────────────────────────

export async function updateRequest(userId: string, id: string, patch: z.infer<typeof updateRequestBody>) {
  const { updated, notifyAccepted, promoted } = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    assertStillActive(r);

    const isPaid = patch.isPaid ?? r.isPaid;
    const state = {
      matchAt: patch.matchAt ? new Date(patch.matchAt) : r.matchAt,
      isPaid,
      // Switching to a free match drops the budget unless the caller says otherwise (validation then rejects it).
      budgetMin: patch.budgetMin !== undefined ? patch.budgetMin : isPaid ? r.budgetMin : null,
      budgetMax: patch.budgetMax !== undefined ? patch.budgetMax : isPaid ? r.budgetMax : null,
    };
    validateState(state, { checkTime: patch.matchAt !== undefined });

    const positionsNeeded = patch.positionsNeeded ? [...new Set(patch.positionsNeeded)] : r.positionsNeeded;
    if (patch.positionsNeeded) await assertPositionsFor(r.sportId, positionsNeeded);

    const playersNeeded = patch.playersNeeded ?? r.playersNeeded;
    if (playersNeeded < r.playersAccepted) {
      throw AppError.invalid("playersNeeded", `Can't be fewer than the ${r.playersAccepted} players already accepted`);
    }
    // Raising the number re-opens a filled request; lowering it to the accepted count fills it.
    const status = playersNeeded <= r.playersAccepted ? "FILLED" : "OPEN";

    // Ground fee: matches only; clearing the fee clears where to pay.
    if (r.kind === "EVENT" && (patch.groundFee != null || patch.feePayTo)) throw AppError.invalid("groundFee", "Events have no ground fee");
    const feeTotal = patch.groundFee !== undefined ? patch.groundFee : r.groundFee;
    if (patch.feePayTo && feeTotal == null) throw AppError.invalid("feePayTo", "Set the ground fee first");
    const feeData = {
      ...(patch.groundFee !== undefined && { groundFee: patch.groundFee }),
      ...(patch.groundFee === null ? { feePayTo: null } : patch.feePayTo !== undefined ? { feePayTo: patch.feePayTo || null } : {}),
    };

    const scheduleChanged =
      (patch.matchAt !== undefined && state.matchAt.getTime() !== r.matchAt.getTime()) ||
      (patch.venueText !== undefined && patch.venueText !== r.venueText);

    const feeChanged = (patch.groundFee !== undefined && patch.groundFee !== r.groundFee)
      || (patch.feeMode !== undefined && patch.feeMode !== r.feeMode)
      || (patch.feePayTo !== undefined && (patch.feePayTo || null) !== r.feePayTo);
    const updated = await tx.playerRequest.update({
      where: { id },
      data: {
        matchAt: state.matchAt,
        ...(scheduleChanged && { checkInCode: null, checkInExpiresAt: null }),
        ...(patch.venueText !== undefined && { venueText: patch.venueText }),
        ...(patch.notes !== undefined && { notes: patch.notes }),
        ...(patch.title !== undefined && r.kind === "EVENT" && { title: patch.title }),
        positionsNeeded,
        playersNeeded,
        isPaid,
        budgetMin: state.budgetMin,
        budgetMax: state.budgetMax,
        status,
        ...feeData,
        ...(patch.isTurf !== undefined && r.kind === "MATCH" && { isTurf: patch.isTurf }),
        ...(patch.feeMode !== undefined && { feeMode: patch.feeMode }),
        ...(patch.venueLat !== undefined && { venueLat: patch.venueLat, venueLng: patch.venueLng }),
      },
      include: requestInclude,
    });
    if (scheduleChanged) {
      await tx.application.updateMany({
        where: { requestId: id, status: "ACCEPTED" },
        data: { attendanceConfirmedAt: null, attendanceReminderSentAt: null },
      });
    }
    if (patch.applyToSeries) {
      if (!r.seriesId) throw AppError.conflict("SERIES_UPDATE_REQUIRES_WEEKLY", "Make the game weekly before editing its recurring template");
      const local = new Date(updated.matchAt.getTime() + 6 * 60 * 60 * 1000);
      await tx.gameSeries.update({
        where: { id: r.seriesId },
        data: {
          weekday: local.getUTCDay(),
          startTime: `${String(local.getUTCHours()).padStart(2, "0")}:${String(local.getUTCMinutes()).padStart(2, "0")}`,
          venueText: updated.venueText, venueLat: updated.venueLat, venueLng: updated.venueLng,
          groundFee: updated.groundFee, feeMode: updated.feeMode, feePayTo: updated.feePayTo, isTurf: updated.isTurf,
          playersNeeded: updated.playersNeeded, positionsNeeded: updated.positionsNeeded, notes: updated.notes,
          isPaid: updated.isPaid, budgetMin: updated.budgetMin, budgetMax: updated.budgetMax,
        },
      });
    }
    // A higher headcount makes room: the waitlist moves up.
    const promoted = playersNeeded > r.playersNeeded ? await promoteWaitlist(tx, updated) : [];
    return { updated, notifyAccepted: scheduleChanged || feeChanged, promoted };
  });
  if (promoted.length) notifyPromotions(updated, promoted);

  if (notifyAccepted) {
    const accepted = await prisma.application.findMany({ where: { requestId: id, status: "ACCEPTED" }, select: { playerId: true } });
    notify({ userIds: accepted.map((a) => a.playerId), type: "REQUEST_UPDATED", data: { requestId: id }, params: display(updated) });
  }
  return presentOne(userId, updated);
}

// ───────────────────────── result ─────────────────────────

/** The organiser records the score of a match that has started. First entry tells the accepted players; later ones correct it. */
export async function recordResult(userId: string, id: string, input: z.infer<typeof resultBody>) {
  const { updated, first, audience, ask } = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    if (r.kind !== "MATCH") throw AppError.conflict("RESULT_MATCH_ONLY", "Scores are recorded for matches, not events");
    if (r.status === "CANCELLED") throw AppError.conflict("REQUEST_NOT_OPEN", "This request was cancelled");
    if (r.matchAt.getTime() > Date.now()) throw AppError.conflict("REQUEST_NOT_STARTED", "The match has not started yet");

    // The opponent team: given now, else the one from the challenge this game came from, else kept as it was.
    const requested = input.opponentTeamId === undefined ? (r.result?.opponentTeam?.id ?? r.opponentTeamId ?? null) : input.opponentTeamId;
    let opponent: { id: string; captainId: string; name: string } | null = null;
    if (requested) {
      if (!r.teamId) throw AppError.conflict("RESULT_TEAM_REQUIRED", "Post the match for your own team to link an opponent team");
      if (requested === r.teamId) throw AppError.invalid("opponentTeamId", "A team can't play itself");
      opponent = await tx.team.findFirst({ where: { id: requested, sportId: r.sportId }, select: { id: true, captainId: true, name: true } });
      if (!opponent) throw AppError.invalid("opponentTeamId", "Unknown team, or it plays a different sport");
    }
    const previous = r.result;
    const sameScore = previous && previous.ourScore === input.ourScore && previous.theirScore === input.theirScore && (previous.opponentTeam?.id ?? null) === (opponent?.id ?? null);
    const data = {
      ourScore: input.ourScore,
      theirScore: input.theirScore,
      opponentName: input.opponentName || opponent?.name || null,
      summary: input.summary || null,
      opponentTeamId: opponent?.id ?? null,
      // a changed score or opponent needs a fresh confirmation
      ...(sameScore ? {} : { opponentConfirmedAt: null }),
    };
    const first = !previous;
    await tx.matchResult.upsert({ where: { requestId: id }, create: { requestId: id, recordedById: userId, ...data }, update: data });
    const updated = await tx.playerRequest.findUniqueOrThrow({ where: { id }, include: requestInclude });
    const audience = first ? await tx.application.findMany({ where: { requestId: id, status: "ACCEPTED" }, select: { playerId: true } }) : [];
    const ask = opponent && !sameScore ? { captainId: opponent.captainId, teamName: r.team?.name ?? "" } : null;
    return { updated, first, audience, ask };
  });
  if (first && audience.length) {
    notify({
      userIds: audience.map((a) => a.playerId),
      type: "RESULT_POSTED",
      data: { requestId: id },
      params: { ...display(updated), text: `${input.ourScore}–${input.theirScore}` },
    });
  }
  if (ask) {
    notify({
      userIds: [ask.captainId],
      type: "RESULT_CONFIRM_ASKED",
      data: { requestId: id },
      params: { ...display(updated), actor: ask.teamName, text: `${input.ourScore}–${input.theirScore}` },
    });
  }
  return presentOne(userId, updated);
}

/** The opponent team's captain answers: confirm makes the score count in standings; reject unlinks it. */
export async function answerResult(userId: string, id: string, confirm: boolean) {
  const { updated, owner } = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    const res = r.result;
    if (!res?.opponentTeam) throw AppError.notFound("RESULT_NOT_FOUND", "There is no score to confirm");
    if (res.opponentTeam.captainId !== userId) throw AppError.forbidden("RESULT_NOT_OPPONENT", "Only the opponent team's captain can answer");
    if (res.opponentConfirmedAt) {
      if (confirm) return { updated: r, owner: null }; // already confirmed: nothing to do
      throw AppError.conflict("RESULT_CONFIRMED", "This score is already confirmed");
    }
    await tx.matchResult.update({ where: { requestId: id }, data: confirm ? { opponentConfirmedAt: new Date() } : { opponentTeamId: null, opponentConfirmedAt: null } });
    return { updated: await tx.playerRequest.findUniqueOrThrow({ where: { id }, include: requestInclude }), owner: r.createdById };
  });
  if (owner) {
    notify({
      userIds: [owner],
      type: "SYSTEM",
      data: { requestId: id, code: confirm ? "RESULT_CONFIRMED" : "RESULT_REJECTED" },
      params: { ...display(updated), code: confirm ? "RESULT_CONFIRMED" : "RESULT_REJECTED" },
    });
  }
  return presentOne(userId, updated);
}

// ───────────────────────── status transitions ─────────────────────────

/** Ends the application phase: anything still pending can no longer be accepted. */
const closePending = (tx: Tx, requestId: string) =>
  tx.application.updateMany({ where: { requestId, status: { in: ["PENDING", "WAITLISTED"] } }, data: { status: "REJECTED", respondedAt: new Date() } });

export async function cancelRequest(userId: string, id: string) {
  const { updated, audience } = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    assertStillActive(r);

    const audience = await tx.application.findMany({
      where: { requestId: id, status: { in: ["ACCEPTED", "PENDING"] } },
      select: { playerId: true },
    });
    await closePending(tx, id);
    const updated = await tx.playerRequest.update({ where: { id }, data: { status: "CANCELLED" }, include: requestInclude });
    return { updated, audience };
  });
  notify({ userIds: audience.map((a) => a.playerId), type: "REQUEST_CANCELLED", data: { requestId: id }, params: display(updated) });
  return presentOne(userId, updated);
}

export async function fillRequest(userId: string, id: string) {
  const filled = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    if (r.status !== "OPEN") throw AppError.conflict("REQUEST_NOT_OPEN", `This request is ${r.status.toLowerCase()}`);
    const updated = await tx.playerRequest.update({ where: { id }, data: { status: "FILLED" }, include: requestInclude });
    return toRequest(updated, { viewerId: userId, pendingCounts: new Map() });
  });
  runInBackground("filled", () => notifyFilled(id));
  return filled;
}

export async function completeRequest(userId: string, id: string) {
  const updated = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    assertStillActive(r);
    if (r.matchAt.getTime() > Date.now()) throw AppError.conflict("REQUEST_NOT_STARTED", "The match hasn't started yet");
    if (r.playersAccepted < 1) {
      throw AppError.conflict("REQUEST_NO_ACCEPTED_PLAYERS", "No players were accepted — cancel the request instead");
    }
    await closePending(tx, id);
    return tx.playerRequest.update({ where: { id }, data: { status: "COMPLETED", completedAt: new Date() }, include: requestInclude });
  });

  // Open the rating window with a nudge to everyone who played (the poster is already on the screen).
  const players = await prisma.application.findMany({ where: { requestId: id, status: "ACCEPTED" }, select: { playerId: true } });
  notify({ userIds: players.map((p) => p.playerId), type: "RATING_REMINDER", data: { requestId: id, kind: "now" }, params: display(updated) });
  return presentOne(userId, updated);
}

// ───────────────────────── boost ─────────────────────────

/** Running boosts the viewer may see, using the same visibility rules as the feed. */
export async function featured(viewerId: string, q: z.infer<typeof featuredQuery>) {
  const rows = await prisma.playerRequest.findMany({
    where: {
      status: "OPEN",
      isHidden: false,
      matchAt: { gt: new Date() },
      boostedUntil: { gt: new Date() },
      createdById: { not: viewerId },
      createdBy: { status: "ACTIVE" },
      ...(q.unionId !== undefined && { unionId: q.unionId }),
      ...(q.isPaid !== undefined && { isPaid: q.isPaid }),
      ...groundFeeFilter(q.hasGroundFee),
      ...(q.position && q.sportId !== undefined && { OR: [{ positionsNeeded: { has: q.position } }, { positionsNeeded: { isEmpty: true } }] }),
      ...(q.kind && { kind: q.kind }),
      ...(q.sportId !== undefined && { sportId: q.sportId }),
      ...(q.districtId !== undefined && { districtId: q.districtId }),
      ...(q.upazilaId !== undefined && { upazilaId: q.upazilaId }),
    },
    include: requestInclude,
    orderBy: [{ boostedUntil: "desc" }, { id: "asc" }],
    take: q.limit,
  });
  const ctx = await viewerContext(viewerId, rows);
  return rows.map((r) => toRequest(r, ctx));
}

export async function boostRequest(userId: string, id: string) {
  const pricing = (await getPublicConfig()).flags.boost_enabled ? await getPricing() : null;
  if (!pricing) throw AppError.conflict("BOOST_UNAVAILABLE", "Boosting isn't available right now");

  const updated = await prisma.$transaction(async (tx) => {
    const r = await lockRequest(tx, id);
    assertOwner(r, userId);
    assertStillActive(r);
    if (r.isHidden) throw AppError.conflict("REQUEST_CLOSED", "A hidden request can't be boosted");
    if (r.matchAt.getTime() <= Date.now()) throw AppError.conflict("REQUEST_EXPIRED", "This match has already started");

    await spendCredits(tx, userId, pricing.boostCreditCost, "BOOST", { refType: "PlayerRequest", refId: id });
    const base = Math.max(Date.now(), r.boostedUntil?.getTime() ?? 0); // boosting again extends, never overlaps
    return tx.playerRequest.update({ where: { id }, data: { boostedUntil: new Date(base + pricing.boostHours * 3_600_000) }, include: requestInclude });
  });
  return presentOne(userId, updated);
}
