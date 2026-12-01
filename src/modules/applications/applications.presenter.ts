import type { Prisma } from "@prisma/client";
import { profileInclude, toPlayerCard } from "../players/players.presenter.js";
import type { CardExtras } from "../players/reliability.service.js";
import { requestInclude, toRequest } from "../requests/requests.presenter.js";

export const applicantInclude = {
  player: { select: { id: true, name: true, avatarUrl: true, phone: true, playerProfile: { include: profileInclude } } },
} satisfies Prisma.ApplicationInclude;
export type ApplicantRow = Prisma.ApplicationGetPayload<{ include: typeof applicantInclude }>;

export const myApplicationInclude = {
  request: { include: { ...requestInclude, createdBy: { select: { ...requestInclude.createdBy.select, phone: true } } } },
} satisfies Prisma.ApplicationInclude;
export type MyApplicationRow = Prisma.ApplicationGetPayload<{ include: typeof myApplicationInclude }>;

const base = (a: { id: string; status: string; proposedRate: number | null; invitedPosition: string | null; message: string | null; createdAt: Date; respondedAt: Date | null; feePaidAt?: Date | null; attendanceConfirmedAt: Date | null }) => ({
  id: a.id,
  status: a.status,
  proposedRate: a.proposedRate,
  invitedPosition: a.invitedPosition,
  message: a.message,
  createdAt: a.createdAt.toISOString(),
  respondedAt: a.respondedAt?.toISOString() ?? null,
  feePaidAt: a.feePaidAt?.toISOString() ?? null,
  attendanceConfirmedAt: a.attendanceConfirmedAt?.toISOString() ?? null,
});

/** The poster's view of an applicant. The player's phone appears only after they've been accepted. */
export function toApplicant(a: ApplicantRow, extras?: CardExtras, blocked = false) {
  const profile = a.player.playerProfile;
  return {
    ...base(a),
    player: profile ? { ...toPlayerCard(profile, [], false, extras), id: profile.id } : null,
    attendance: a.attendance,
    ...(a.status === "ACCEPTED" && !blocked && { contact: { phone: a.player.phone } }),
  };
}

/** The player's view of their own application. The poster's phone appears only once accepted. */
export function toMyApplication(a: MyApplicationRow, blocked = false) {
  const { phone, ...creator } = a.request.createdBy;
  return {
    ...base(a),
    request: toRequest({ ...a.request, createdBy: creator }, { viewerId: a.playerId, myApplications: new Map([[a.requestId, { id: a.id, status: a.status as "ACCEPTED", feePaid: !!a.feePaidAt, attendanceConfirmedAt: a.attendanceConfirmedAt }]]) }),
    ...(a.status === "ACCEPTED" && !blocked && { contact: { phone } }),
  };
}
