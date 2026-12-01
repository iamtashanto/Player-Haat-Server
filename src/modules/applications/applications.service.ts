import type { z } from "zod";
import { AppError } from "../../lib/errors.js";
import { cursorArgs, toPage } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { blockedContacts, isBlocked } from "../contact/contact-controls.service.js";
import { cardExtras } from "../players/reliability.service.js";
import { notify, runInBackground } from "../notifications/notifier.js";
import { notifyFilled } from "../notifications/triggers.js";
import { lockRequest } from "../requests/request-lock.js";
import { tournamentAllowsRecruiting, type RequestRow } from "../requests/requests.presenter.js";
import {
  applicantInclude,
  myApplicationInclude,
  toApplicant,
  toMyApplication,
} from "./applications.presenter.js";
import type { applyBody } from "./applications.schema.js";

const display = (r: RequestRow) => ({ sport: { bn: r.sport.nameBn, en: r.sport.nameEn }, venue: r.venueText, when: r.matchAt });

const loadApplicant = async (id: string) => {
  const row = await prisma.application.findUniqueOrThrow({ where: { id }, include: { ...applicantInclude, request: { select: { createdById: true } } } });
  const profile = row.player.playerProfile;
  return toApplicant(row, profile ? await cardExtras([profile]) : undefined, await isBlocked(row.request.createdById, row.playerId));
};

/** Requests that must not accept (more) people. Order matters: the most specific reason wins. */
function assertAcceptingPeople(r: RequestRow) {
  if (!tournamentAllowsRecruiting(r.tournament)) throw AppError.conflict("REQUEST_NOT_OPEN", "Recruitment for this tournament is closed");
  if (r.status === "FILLED") throw AppError.conflict("REQUEST_FILLED", "This request is already filled");
  if (r.status !== "OPEN") throw AppError.conflict("REQUEST_NOT_OPEN", `This request is ${r.status.toLowerCase()}`);
  if (r.matchAt.getTime() <= Date.now()) throw AppError.conflict("REQUEST_EXPIRED", "This match has already started");
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export interface Promotion { playerId: string; applicationId: string; instant: boolean; filled: boolean }

/**
 * A spot opened in a MATCH: the people who waited longest move up. Open-join games take them in straight away
 * (and refill the game); approval games move them to the organiser's pending list, one per free spot, because the
 * organiser still chooses. Runs under the request lock the caller already holds. Returns who moved, so the caller
 * notifies after commit.
 */
export async function promoteWaitlist(tx: Tx, request: RequestRow): Promise<Promotion[]> {
  if (!tournamentAllowsRecruiting(request.tournament)) return [];
  if (request.kind !== "MATCH" || request.matchAt.getTime() <= Date.now() || (request.status !== "OPEN" && request.status !== "FILLED")) return [];
  let accepted = request.playersAccepted;
  let free = request.playersNeeded - accepted;
  if (free <= 0) return [];
  const instant = request.joinMode === "OPEN_JOIN";
  if (!instant) free -= await tx.application.count({ where: { requestId: request.id, status: "PENDING" } });
  if (free <= 0) return [];

  const waiting = await tx.application.findMany({
    where: { requestId: request.id, status: "WAITLISTED", player: { status: "ACTIVE" } },
    orderBy: [{ waitlistedAt: "asc" }, { createdAt: "asc" }],
    take: free,
    select: { id: true, playerId: true },
  });
  const moved: Promotion[] = [];
  for (const w of waiting) {
    await tx.application.update({
      where: { id: w.id },
      data: instant ? { status: "ACCEPTED", respondedAt: new Date() } : { status: "PENDING" },
    });
    if (instant) accepted += 1;
    moved.push({ playerId: w.playerId, applicationId: w.id, instant, filled: false });
  }
  if (instant && moved.length > 0) {
    const full = accepted >= request.playersNeeded;
    await tx.playerRequest.update({ where: { id: request.id }, data: { playersAccepted: accepted, status: full ? "FILLED" : "OPEN" } });
    const last = moved[moved.length - 1];
    if (last) last.filled = full;
  } else if (moved.length > 0 && request.status === "FILLED" && accepted < request.playersNeeded) {
    await tx.playerRequest.update({ where: { id: request.id }, data: { status: "OPEN" } });
  }
  return moved;
}

/** After commit: tell each promoted player, and the organiser when approval is still theirs to give. */
export function notifyPromotions(request: RequestRow, moved: Promotion[]) {
  for (const m of moved) {
    notify({
      userIds: [m.playerId],
      type: "WAITLIST_PROMOTED",
      data: { requestId: request.id, applicationId: m.applicationId },
      params: { ...display(request), code: m.instant ? "ACCEPTED" : "PENDING" },
    });
  }
  if (moved.length > 0 && !moved[0]!.instant) {
    notify({ userIds: [request.createdById], type: "NEW_APPLICANT", data: { requestId: request.id, fromWaitlist: "true" }, params: display(request) });
  }
}

// ───────────────────────── apply ─────────────────────────

export async function apply(userId: string, requestId: string, input: z.infer<typeof applyBody>) {
  const profile = await prisma.playerProfile.findUnique({ where: { userId }, select: { id: true, user: { select: { name: true } } } });
  if (!profile) throw AppError.conflict("PLAYER_PROFILE_REQUIRED", "Create your player profile before applying");

  const { application, request, instant, waitlist } = await prisma.$transaction(async (tx) => {
    const request = await lockRequest(tx, requestId);
    const posterActive = (await tx.user.findUnique({ where: { id: request.createdById }, select: { status: true } }))?.status === "ACTIVE";
    if (request.isHidden || !posterActive) throw AppError.notFound("REQUEST_NOT_FOUND", "Request not found");
    if (request.createdById === userId) throw AppError.forbidden("REQUEST_OWN", "You can't apply to your own request");
    // A full MATCH takes a waitlist place instead of turning the player away (events keep the old rule).
    const waitlist = tournamentAllowsRecruiting(request.tournament) && request.status === "FILLED" && request.kind === "MATCH" && request.matchAt.getTime() > Date.now();
    if (!waitlist) assertAcceptingPeople(request);

    const plays = await tx.playerSport.findUnique({
      where: { profileId_sportId: { profileId: profile.id, sportId: request.sportId } },
      select: { id: true },
    });
    if (!plays) throw AppError.conflict("PLAYER_SPORT_REQUIRED", `Add ${request.sport.nameEn} to your profile before applying`);

    const proposedRate = input.proposedRate ?? null;
    if (proposedRate !== null && !request.isPaid) throw AppError.invalid("proposedRate", "This request is unpaid");
    const message = input.message ?? null;

    const existing = await tx.application.findUnique({ where: { requestId_playerId: { requestId, playerId: userId } } });
    if (existing && existing.status !== "WITHDRAWN") {
      throw AppError.conflict("APPLICATION_EXISTS", `You already applied (${existing.status.toLowerCase()})`);
    }
    // Re-applying after a withdrawal revives the same row (unique per request + player).
    // Open-join games skip the approval: the spot is taken here, under the same row lock accept() uses.
    const instant = !waitlist && request.joinMode === "OPEN_JOIN" && request.kind === "MATCH";
    const status = waitlist ? ("WAITLISTED" as const) : instant ? ("ACCEPTED" as const) : ("PENDING" as const);
    const respondedAt = instant ? new Date() : null;
    const waitlistedAt = waitlist ? new Date() : null;
    const application = existing
      ? await tx.application.update({ where: { id: existing.id }, data: { status, proposedRate, invitedPosition: null, message, respondedAt, waitlistedAt, attendance: null, attendanceMarkedAt: null } })
      : await tx.application.create({ data: { requestId, playerId: userId, proposedRate, message, status, respondedAt, waitlistedAt } });
    if (instant) {
      const accepted = request.playersAccepted + 1;
      await tx.playerRequest.update({
        where: { id: requestId },
        data: { playersAccepted: accepted, ...(accepted >= request.playersNeeded && { status: "FILLED" }) },
      });
    }
    return { application, request, instant, waitlist };
  });

  if (instant && request.playersAccepted + 1 >= request.playersNeeded) runInBackground("filled", () => notifyFilled(request.id));
  if (waitlist) return loadApplicant(application.id); // the organiser hears about them when a spot opens
  notify({
    userIds: [request.createdById],
    type: "NEW_APPLICANT",
    data: { requestId, applicationId: application.id, ...(instant && { joined: "true" }) },
    params: { ...display(request), actor: profile.user.name },
  });
  return loadApplicant(application.id);
}

// ───────────────────────── poster: list / accept / reject ─────────────────────────

async function assertPoster(requestId: string, userId: string) {
  const r = await prisma.playerRequest.findUnique({ where: { id: requestId }, select: { createdById: true } });
  if (!r) throw AppError.notFound("REQUEST_NOT_FOUND", "Request not found");
  if (r.createdById !== userId) throw AppError.forbidden("REQUEST_NOT_OWNER", "Only the poster can see applicants");
}

export async function listApplicants(userId: string, requestId: string, q: { cursor?: string; limit: number; status?: string }) {
  await assertPoster(requestId, userId);
  const rows = await prisma.application.findMany({
    where: { requestId, ...(q.status && { status: q.status as "PENDING" }) },
    include: applicantInclude,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  const extras = await cardExtras(items.flatMap((a) => (a.player.playerProfile ? [a.player.playerProfile] : [])));
  const blocked = await blockedContacts(userId, items.map((a) => a.playerId));
  return { items: items.map((a) => toApplicant(a, extras, blocked.has(a.playerId))), nextCursor };
}

/** Shared by accept/reject: lock the request, verify the poster, re-read the application under the lock. */
async function withLockedApplication<T>(
  userId: string,
  applicationId: string,
  fn: (ctx: { tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]; request: RequestRow; app: { id: string; status: string; playerId: string } }) => Promise<T>,
) {
  const found = await prisma.application.findUnique({ where: { id: applicationId }, select: { requestId: true } });
  if (!found) throw AppError.notFound("APPLICATION_NOT_FOUND", "Application not found");
  return prisma.$transaction(async (tx) => {
    const request = await lockRequest(tx, found.requestId);
    if (request.createdById !== userId) throw AppError.forbidden("REQUEST_NOT_OWNER", "Only the poster can do that");
    const app = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, select: { id: true, status: true, playerId: true } });
    return fn({ tx, request, app });
  });
}

export async function accept(userId: string, applicationId: string) {
  const out = await withLockedApplication(userId, applicationId, async ({ tx, request, app }) => {
    if (app.status === "ACCEPTED") return { request, app, changed: false }; // idempotent retry
    if (app.status !== "PENDING") throw AppError.conflict("APPLICATION_NOT_PENDING", `Application is ${app.status.toLowerCase()}`);
    assertAcceptingPeople(request);

    await tx.application.update({ where: { id: app.id }, data: { status: "ACCEPTED", respondedAt: new Date() } });
    const accepted = request.playersAccepted + 1;
    await tx.playerRequest.update({
      where: { id: request.id },
      data: { playersAccepted: accepted, ...(accepted >= request.playersNeeded && { status: "FILLED" }) },
    });
    return { request, app, changed: true };
  });

  if (out.changed && out.request.playersAccepted + 1 >= out.request.playersNeeded) runInBackground("filled", () => notifyFilled(out.request.id));
  if (out.changed) {
    notify({
      userIds: [out.app.playerId],
      type: "APPLICATION_ACCEPTED",
      data: { requestId: out.request.id, applicationId },
      params: display(out.request),
    });
  }
  return loadApplicant(applicationId);
}

/** The organiser's own tick-list of who has sent their share of the ground fee. */
export async function setFeePaid(userId: string, applicationId: string, paid: boolean) {
  await withLockedApplication(userId, applicationId, async ({ tx, request, app }) => {
    if (request.groundFee == null) throw AppError.conflict("FEE_NOT_SET", "This match has no ground fee");
    if (app.status !== "ACCEPTED") throw AppError.conflict("APPLICATION_NOT_ACCEPTED", "Only accepted players have a share to pay");
    await tx.application.update({ where: { id: app.id }, data: { feePaidAt: paid ? new Date() : null } });
  });
  return loadApplicant(applicationId);
}

export async function reject(userId: string, applicationId: string) {
  const out = await withLockedApplication(userId, applicationId, async ({ tx, request, app }) => {
    if (app.status === "REJECTED") return { request, app, changed: false };
    if (app.status !== "PENDING") throw AppError.conflict("APPLICATION_NOT_PENDING", `Application is ${app.status.toLowerCase()}`);
    await tx.application.update({ where: { id: app.id }, data: { status: "REJECTED", respondedAt: new Date() } });
    return { request, app, changed: true };
  });

  if (out.changed) {
    notify({
      userIds: [out.app.playerId],
      type: "APPLICATION_REJECTED",
      data: { requestId: out.request.id, applicationId },
      params: display(out.request),
    });
  }
  return loadApplicant(applicationId);
}

// ───────────────────────── player: withdraw / list ─────────────────────────

export async function withdraw(userId: string, applicationId: string) {
  const found = await prisma.application.findFirst({
    where: { id: applicationId, playerId: userId },
    select: { requestId: true, player: { select: { name: true } } },
  });
  if (!found) throw AppError.notFound("APPLICATION_NOT_FOUND", "Application not found");

  const out = await prisma.$transaction(async (tx) => {
    const request = await lockRequest(tx, found.requestId);
    const app = await tx.application.findUniqueOrThrow({ where: { id: applicationId } });
    if (app.status === "WITHDRAWN") return { request, wasAccepted: false, changed: false, promoted: [] as Promotion[] };
    if (app.status === "REJECTED") throw AppError.conflict("APPLICATION_NOT_PENDING", "Application was rejected");
    if (request.status !== "OPEN" && request.status !== "FILLED") {
      throw AppError.conflict("REQUEST_CLOSED", `This request is ${request.status.toLowerCase()}`);
    }

    const wasAccepted = app.status === "ACCEPTED";
    await tx.application.update({ where: { id: app.id }, data: { status: "WITHDRAWN", respondedAt: new Date(), attendanceConfirmedAt: null, attendanceReminderSentAt: null } });
    if (wasAccepted) {
      const accepted = Math.max(0, request.playersAccepted - 1);
      await tx.playerRequest.update({
        where: { id: request.id },
        // A spot opened up: a FILLED request that now has room goes back to OPEN.
        data: { playersAccepted: accepted, ...(request.status === "FILLED" && accepted < request.playersNeeded && { status: "OPEN" }) },
      });
    }
    if (wasAccepted) await tx.invite.updateMany({ where: { applicationId: app.id }, data: { applicationId: null } });
    const promoted = wasAccepted ? await promoteWaitlist(tx, { ...request, playersAccepted: Math.max(0, request.playersAccepted - 1) }) : [];
    return { request, wasAccepted, changed: true, promoted };
  });
  if (out.promoted?.length) {
    notifyPromotions(out.request, out.promoted);
    if (out.promoted.some((m) => m.filled)) runInBackground("filled", () => notifyFilled(out.request.id));
  }

  if (out.changed && out.wasAccepted) {
    notify({
      userIds: [out.request.createdById],
      type: "APPLICATION_WITHDRAWN",
      data: { requestId: out.request.id, applicationId },
      params: { ...display(out.request), actor: found.player.name },
    });
  }
  return loadApplicant(applicationId);
}

export async function myApplications(userId: string, q: { cursor?: string; limit: number; status?: string }) {
  const rows = await prisma.application.findMany({
    where: { playerId: userId, ...(q.status && { status: q.status as "PENDING" }) },
    include: myApplicationInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  const blocked = await blockedContacts(userId, items.map((a) => a.request.createdById));
  return { items: items.map((a) => toMyApplication(a, blocked.has(a.request.createdById))), nextCursor };
}
