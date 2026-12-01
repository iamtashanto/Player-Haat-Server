import { Router } from "express";
import { z } from "../../lib/zod.js";
import { registerRoute } from "../../lib/openapi.js";
import { ok, valid } from "../../lib/http.js";
import { authUser } from "../../middlewares/auth.js";
import { createRateLimiter } from "../../middlewares/rate-limit.js";
import { validate } from "../../middlewares/validate.js";
import { AppError } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { listContactControls, setContactControl } from "./contact-controls.service.js";

const params = z.object({ targetId: z.string().min(1).max(40) });
const body = z.object({
  type: z.enum(["user", "player", "recruiter"]),
  blocked: z.boolean().optional(),
  muted: z.boolean().optional(),
}).refine((b) => b.blocked !== undefined || b.muted !== undefined, { message: "Choose a contact control" });
const limiter = createRateLimiter({ windowMs: 60_000, limit: 60 });

export const contactControlsRoutes = Router();
contactControlsRoutes.get("/", async (req, res) => ok(res, await listContactControls(authUser(req).userId)));
contactControlsRoutes.patch("/:targetId", limiter, validate({ params, body }), async (req, res) => {
  const { params: { targetId }, body: { type, ...patch } } = valid<z.infer<typeof body>, z.infer<typeof params>>(req);
  const target = type === "user"
    ? { userId: targetId }
    : type === "player"
      ? await prisma.playerProfile.findFirst({ where: { id: targetId, isVisible: true, hiddenByAdminAt: null, user: { status: "ACTIVE" } }, select: { userId: true } })
      : await prisma.recruiterProfile.findFirst({ where: { id: targetId, user: { status: "ACTIVE" } }, select: { userId: true } });
  if (!target) throw AppError.notFound("CONTACT_TARGET_NOT_FOUND", "Person not found");
  const userId = authUser(req).userId;
  if (type === "user" && !(await prisma.contactControl.findUnique({ where: { userId_targetUserId: { userId, targetUserId: target.userId } } }))) {
    throw AppError.notFound("CONTACT_TARGET_NOT_FOUND", "Person not found");
  }
  ok(res, await setContactControl(userId, target.userId, patch));
});

const profile = z.object({ id: z.string() }).nullable();
const control = z.object({
  targetUserId: z.string(), blocked: z.boolean(), muted: z.boolean(),
  target: z.object({ name: z.string(), role: z.enum(["PLAYER", "RECRUITER"]), playerProfile: profile, recruiterProfile: profile }),
});
const base = { tag: "Contact controls", auth: true };
registerRoute({ ...base, method: "get", path: "/contact-controls", summary: "My blocked and muted people", response: z.array(control) });
registerRoute({ ...base, method: "patch", path: "/contact-controls/{targetId}", summary: "Block or mute a profile, or change a listed control", params, body, response: control, errors: [404, 422, 429] });
