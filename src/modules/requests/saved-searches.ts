import { Router } from "express";
import type { PlayerRequest, Prisma, Tournament } from "@prisma/client";
import { z } from "../../lib/zod.js";
import { AppError } from "../../lib/errors.js";
import { created, ok, valid } from "../../lib/http.js";
import { registerRoute } from "../../lib/openapi.js";
import { prisma } from "../../lib/prisma.js";
import { authUser } from "../../middlewares/auth.js";
import { createRateLimiter } from "../../middlewares/rate-limit.js";
import { validate } from "../../middlewares/validate.js";
import { assertValidLocation } from "../locations/location.service.js";

const id = z.number().int().positive();
const minute = z.number().int().min(0).max(1439);
const body = z.strictObject({
  name: z.string().trim().min(1).max(60),
  tournamentsOnly: z.boolean().optional(),
  sportId: id.nullable().optional(),
  districtId: id.nullable().optional(),
  upazilaId: id.nullable().optional(),
  unionId: id.nullable().optional(),
  position: z.string().trim().min(1).max(20).nullable().optional(),
  kind: z.enum(["MATCH", "EVENT"]).nullable().optional(),
  isPaid: z.boolean().nullable().optional(),
  hasGroundFee: z.boolean().nullable().optional(),
  weekday: z.number().int().min(0).max(6).nullable().optional(),
  startMinute: minute.nullable().optional(),
  endMinute: minute.nullable().optional(),
}).superRefine((b, ctx) => {
  if (b.tournamentsOnly && (!b.districtId || [b.unionId, b.position, b.kind, b.isPaid, b.hasGroundFee, b.weekday, b.startMinute, b.endMinute].some((v) => v != null))) {
    ctx.addIssue({ code: "custom", path: ["tournamentsOnly"], message: "Choose a district and use only sport and area for tournament alerts" });
  }
  if (b.upazilaId != null && b.districtId == null) ctx.addIssue({ code: "custom", path: ["upazilaId"], message: "Choose a district first" });
  if (b.unionId != null && b.upazilaId == null) ctx.addIssue({ code: "custom", path: ["unionId"], message: "Choose an upazila first" });
  if (b.position && b.sportId == null) ctx.addIssue({ code: "custom", path: ["position"], message: "Choose a sport first" });
  if ((b.startMinute == null) !== (b.endMinute == null) || (b.startMinute != null && b.startMinute === b.endMinute)) {
    ctx.addIssue({ code: "custom", path: ["endMinute"], message: "Choose two different times" });
  }
});
const listQuery = z.object({ tournamentsOnly: z.stringbool().optional() });
const params = z.object({ id: z.string().min(1).max(40) });
const patch = z.strictObject({ enabled: z.boolean() });
const limiter = createRateLimiter({ windowMs: 60_000, limit: 30 });
const select = {
  id: true, name: true, sportId: true, districtId: true, upazilaId: true, unionId: true, position: true,
  tournamentsOnly: true, kind: true, isPaid: true, hasGroundFee: true, weekday: true, startMinute: true, endMinute: true, enabled: true,
} satisfies Prisma.SavedGameSearchSelect;

export const savedSearchRoutes = Router();

savedSearchRoutes.get("/", validate({ query: listQuery }), async (req, res) => {
  const { query } = valid<unknown, unknown, z.infer<typeof listQuery>>(req);
  const rows = await prisma.savedGameSearch.findMany({
    where: { userId: authUser(req).userId, tournamentsOnly: query.tournamentsOnly ?? false }, select, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const place = { id: true, nameBn: true, nameEn: true } as const;
  const [districts, upazilas, unions] = await Promise.all([
    prisma.district.findMany({ where: { id: { in: rows.flatMap(r => r.districtId ?? []) } }, select: place }),
    prisma.upazila.findMany({ where: { id: { in: rows.flatMap(r => r.upazilaId ?? []) } }, select: place }),
    prisma.union.findMany({ where: { id: { in: rows.flatMap(r => r.unionId ?? []) } }, select: place }),
  ]);
  ok(res, rows.map(r => ({
    ...r,
    district: districts.find(d => d.id === r.districtId) ?? null,
    upazila: upazilas.find(u => u.id === r.upazilaId) ?? null,
    union: unions.find(u => u.id === r.unionId) ?? null,
  })));
});

async function validateReferences(data: z.infer<typeof body>) {
  if (data.districtId && data.upazilaId) {
    await assertValidLocation({ districtId: data.districtId, upazilaId: data.upazilaId, unionId: data.unionId });
  } else if (data.districtId && !await prisma.district.count({ where: { id: data.districtId } })) {
    throw AppError.invalid("districtId", "Unknown district");
  }
  if (data.sportId && !await prisma.sport.count({ where: { id: data.sportId, isActive: true } })) {
    throw AppError.invalid("sportId", "Unknown or inactive sport");
  }
  if (data.position && !await prisma.position.count({ where: { sportId: data.sportId!, code: data.position } })) {
    throw AppError.invalid("position", "Unknown position");
  }
}
savedSearchRoutes.post("/", limiter, validate({ body }), async (req, res) => {
  const { body: data } = valid<z.infer<typeof body>>(req);
  const { userId } = authUser(req);
  await validateReferences(data);
  const saved = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    if ((await tx.savedGameSearch.count({ where: { userId } })) >= 10) throw AppError.conflict("SAVED_SEARCH_LIMIT", "You can save up to 10 searches");
    return tx.savedGameSearch.create({ data: { ...data, userId }, select });
  });
  created(res, saved);
});
savedSearchRoutes.patch("/:id", limiter, validate({ params, body: patch }), async (req, res) => {
  const { body: data, params: path } = valid<z.infer<typeof patch>, z.infer<typeof params>>(req);
  const saved = await prisma.savedGameSearch.updateManyAndReturn({ where: { id: path.id, userId: authUser(req).userId }, data, select });
  if (!saved[0]) throw AppError.notFound("SAVED_SEARCH_NOT_FOUND", "Saved search not found");
  ok(res, saved[0]);
});
savedSearchRoutes.put("/:id", limiter, validate({ params, body }), async (req, res) => {
  const { body: data, params: path } = valid<z.infer<typeof body>, z.infer<typeof params>>(req);
  await validateReferences(data);
  const [saved] = await prisma.savedGameSearch.updateManyAndReturn({
    where: { id: path.id, userId: authUser(req).userId },
    data: {
      sportId: null, districtId: null, upazilaId: null, unionId: null, position: null,
      kind: null, isPaid: null, hasGroundFee: null, weekday: null, startMinute: null, endMinute: null,
      ...data,
    },
    select,
  });
  if (!saved) throw AppError.notFound("SAVED_SEARCH_NOT_FOUND", "Saved search not found");
  ok(res, saved);
});
savedSearchRoutes.delete("/:id", limiter, validate({ params }), async (req, res) => {
  const { params: path } = valid<unknown, z.infer<typeof params>>(req);
  const { count } = await prisma.savedGameSearch.deleteMany({ where: { id: path.id, userId: authUser(req).userId } });
  if (count === 0) throw AppError.notFound("SAVED_SEARCH_NOT_FOUND", "Saved search not found");
  ok(res, { id: path.id });
});

const placeRef = z.object({ id, nameBn: z.string(), nameEn: z.string() }).nullable().optional();
const savedSearch = z.object({
  district: placeRef, upazila: placeRef, union: placeRef,
  id: z.string(),
  tournamentsOnly: z.boolean(),
  name: z.string(),
  sportId: id.nullable(), districtId: id.nullable(), upazilaId: id.nullable(), unionId: id.nullable(),
  position: z.string().nullable(), kind: z.enum(["MATCH", "EVENT"]).nullable(), isPaid: z.boolean().nullable(), hasGroundFee: z.boolean().nullable(),
  weekday: z.number().int().nullable(), startMinute: minute.nullable(), endMinute: minute.nullable(), enabled: z.boolean(),
});
const route = { tag: "Saved searches", auth: true } as const;
registerRoute({ ...route, method: "get", path: "/saved-searches", summary: "List my saved game alerts or saved tournament alerts", query: listQuery, response: z.array(savedSearch) });
registerRoute({ ...route, method: "post", path: "/saved-searches", summary: "Save a game alert (day and time in Asia/Dhaka)", body, response: savedSearch, status: 201, errors: [409, 422] });
registerRoute({ ...route, method: "patch", path: "/saved-searches/{id}", summary: "Pause or resume a game alert", params, body: patch, response: savedSearch, errors: [404, 422] });
registerRoute({ ...route, method: "put", path: "/saved-searches/{id}", summary: "Replace my saved game alert criteria", params, body, response: savedSearch, errors: [404, 422] });
registerRoute({ ...route, method: "delete", path: "/saved-searches/{id}", summary: "Delete a game alert", params, response: z.object({ id: z.string() }), errors: [404] });

export async function savedSearchRecipients(r: PlayerRequest) {
  const local = new Date(r.matchAt.getTime() + 6 * 60 * 60 * 1000);
  const day = local.getUTCDay();
  const previousDay = (day + 6) % 7;
  const minuteOfDay = local.getUTCHours() * 60 + local.getUTCMinutes();
  const search = prisma.savedGameSearch.fields;
  const rows = await prisma.savedGameSearch.findMany({
    where: {
      enabled: true,
      tournamentsOnly: false,
      userId: { not: r.createdById },
      user: { status: "ACTIVE" },
      AND: [
        { OR: [{ sportId: null }, { sportId: r.sportId }] },
        { OR: [{ districtId: null }, { districtId: r.districtId }] },
        { OR: [{ upazilaId: null }, { upazilaId: r.upazilaId }] },
        { OR: [{ unionId: null }, { unionId: r.unionId }] },
        { OR: [{ kind: null }, { kind: r.kind }] },
        { OR: [{ isPaid: null }, { isPaid: r.isPaid }] },
        { OR: [{ hasGroundFee: null }, { hasGroundFee: (r.groundFee ?? 0) > 0 }] },
        ...(r.positionsNeeded.length ? [{ OR: [{ position: null }, { position: { in: r.positionsNeeded } }] }] : []),
        { OR: [
          { OR: [{ weekday: null }, { weekday: day }], startMinute: null },
          { OR: [{ weekday: null }, { weekday: day }], startMinute: { lte: minuteOfDay, lt: search.endMinute }, endMinute: { gt: minuteOfDay } },
          // After midnight belongs to the selected starting day for an overnight alert.
          { OR: [{ weekday: null }, { weekday: day }], startMinute: { lte: minuteOfDay, gt: search.endMinute } },
          { OR: [{ weekday: null }, { weekday: previousDay }], endMinute: { gt: minuteOfDay, lt: search.startMinute } },
        ] },
      ],
    },
    distinct: ["userId"],
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
}

export async function savedTournamentRecipients(t: Pick<Tournament, "createdById" | "sportId" | "districtId" | "upazilaId">) {
  const rows = await prisma.savedGameSearch.findMany({
    where: {
      enabled: true, tournamentsOnly: true, districtId: t.districtId,
      userId: { not: t.createdById }, user: { status: "ACTIVE" },
      AND: [
        { OR: [{ sportId: null }, { sportId: t.sportId }] },
        { OR: [{ upazilaId: null }, { upazilaId: t.upazilaId }] },
      ],
    },
    distinct: ["userId"],
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
}
