import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { AppError, ErrorCode } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { authUser } from "../../middlewares/auth.js";

export const staffPermissions = [
  "dashboard.view", "traffic.view", "users.view", "users.suspend", "profiles.view", "profiles.moderate",
  "requests.view", "requests.moderate", "reports.view", "reports.resolve", "audit.view", "recruiters.view",
  "verifications.review", "payments.review", "config.sports", "config.locations", "config.flags",
] as const;
type Permission = (typeof staffPermissions)[number];
const moderator: Permission[] = [
  "profiles.view", "profiles.moderate", "requests.view", "requests.moderate",
  "reports.view", "reports.resolve", "recruiters.view",
];

export const staffBody = z.object({
  role: z.enum(["ADMIN", "MODERATOR", "CUSTOM"]),
  permissions: z.array(z.enum(staffPermissions)).max(staffPermissions.length).default([]),
}).refine((body) => body.role !== "CUSTOM" || body.permissions.length > 0, { path: ["permissions"], message: "Select a permission" });
const rules: ReadonlyArray<readonly [string, RegExp, Permission]> = [
  ["GET", /^\/stats$/, "dashboard.view"],
  ["GET", /^\/traffic$/, "traffic.view"],
  ["GET", /^\/users(?:\/[^/]+)?$/, "users.view"],
  ["POST", /^\/users\/[^/]+\/(?:un)?suspend$/, "users.suspend"],
  ["GET", /^\/(?:players|sport-profiles(?:\/[^/]+)?)$/, "profiles.view"],
  ["POST", /^\/(?:players|sport-profiles)\/[^/]+\/(?:hide|unhide|verify)$/, "profiles.moderate"],
  ["PATCH", /^\/sport-profiles\/[^/]+$/, "profiles.moderate"],
  ["DELETE", /^\/sport-profiles\/[^/]+\/media\/[^/]+$/, "profiles.moderate"],
  ["GET", /^\/(?:applications|requests(?:\/[^/]+)?)$/, "requests.view"],
  ["POST", /^\/requests\/[^/]+\/(?:hide|unhide|cancel)$/, "requests.moderate"],
  ["GET", /^\/(?:reports(?:\/[^/]+)?|ratings\/(?:disputes|flagged-organisers))$/, "reports.view"],
  ["POST", /^\/reports\/[^/]+\/(?:resolve|competition-visibility)$/, "reports.resolve"],
  ["POST", /^\/ratings\/[^/]+\/(?:hide|resolve)$/, "reports.resolve"],
  ["DELETE", /^\/ratings\/[^/]+\/reply$/, "reports.resolve"],
  ["GET", /^\/recruiters$/, "recruiters.view"],
  ["GET", /^\/(?:verifications|verification\/[^/]+\/files\/[^/]+)$/, "verifications.review"],
  ["POST", /^\/verifications\/[^/]+\/review$/, "verifications.review"],
  ["GET", /^\/payments$/, "payments.review"],
  ["POST", /^\/payments\/[^/]+\/(?:approve|reject)$/, "payments.review"],
  ["GET", /^\/actions$/, "audit.view"],
  ["GET", /^\/sports$/, "config.sports"],
  ["POST", /^\/sports(?:\/[^/]+\/positions)?$/, "config.sports"],
  ["PUT", /^\/(?:sports|positions)\/[^/]+$/, "config.sports"],
  ["DELETE", /^\/positions\/[^/]+$/, "config.sports"],
  ["GET", /^\/locations\/(?:divisions|districts|upazilas|unions)$/, "config.locations"],
  ["PUT", /^\/locations\/(?:divisions|districts|upazilas|unions)\/[^/]+$/, "config.locations"],
  ["GET", /^\/(?:app-config|telemetry\/summary)$/, "config.flags"],
  ["PUT", /^\/app-config\/[^/]+$/, "config.flags"],
];

const selfService = new Set([
  "GET /me", "PUT /me/password", "GET /me/sessions", "GET /me/2fa",
  "POST /me/2fa/setup", "POST /me/2fa/disable", "POST /me/2fa/backup-codes",
]);

export const requireStaffPermission: RequestHandler = async (req, _res, next) => {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: authUser(req).userId }, select: { staffRole: true, staffPermissions: true },
  });
  if (!user.staffRole) return next(); // Existing ADMIN accounts are owners.
  const path = req.path.replace(/\/$/, "");
  if (selfService.has(`${req.method} ${path}`) || (req.method === "DELETE" && /^\/me\/sessions\/[^/]+$/.test(path))) return next();
  const rule = rules.find(([method, pattern]) => method === req.method && pattern.test(path));
  if (!rule || !user.staffPermissions.includes(rule[2])) throw AppError.forbidden(ErrorCode.AUTH_FORBIDDEN);
  next();
};

export const listStaff = () => prisma.user.findMany({
  where: { role: "ADMIN", staffRole: { not: null } },
  select: { id: true, name: true, email: true, staffRole: true, staffPermissions: true },
  orderBy: { email: "asc" },
});

export async function setStaffAccess(ownerId: string, email: string, input: z.infer<typeof staffBody> | null) {
  return prisma.$transaction(async (tx) => {
    const target = await tx.user.findUnique({ where: { email } });
    if (!target || target.id === ownerId || (target.role === "ADMIN" && !target.staffRole) ||
      (input !== null && (!target.emailVerifiedAt || !target.passwordHash || target.status !== "ACTIVE")) ||
      (input === null && (!target.staffRole || !target.staffPreviousRole))) {
      throw AppError.invalid("email", "Use an eligible, verified account with a password. Owners cannot be edited here.");
    }
    const permissions = input?.role === "ADMIN" ? [...staffPermissions] : input?.role === "MODERATOR" ? moderator : [...new Set(input?.permissions)];
    const change = await tx.user.updateMany({
      where: { id: target.id, role: target.role, staffRole: target.staffRole, updatedAt: target.updatedAt },
      data: {
        role: input ? "ADMIN" : target.staffPreviousRole!,
        staffPreviousRole: input ? target.staffPreviousRole ?? target.role : null,
        staffRole: input?.role ?? null,
        staffAccessVersion: input ? randomUUID() : null,
        staffPermissions: permissions,
      },
    });
    if (!change.count) throw AppError.invalid("email", "Access changed. Refresh and try again.");
    await tx.refreshToken.updateMany({ where: { userId: target.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.adminAction.create({ data: {
      adminId: ownerId, action: "USER_ROLE_CHANGE", targetType: "USER", targetId: target.id,
      reason: input ? "Staff access updated" : "Staff access revoked",
      metadata: { from: target.staffRole, to: input?.role ?? null, permissions },
    } });
    return { success: true };
  });
}
