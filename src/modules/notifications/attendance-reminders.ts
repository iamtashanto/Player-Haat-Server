import { paramsToData } from "../../i18n/push-templates.js";
import { clock } from "../../lib/clock.js";
import { prisma } from "../../lib/prisma.js";
import { pushOnly } from "./notifier.js";

const type = "ATTENDANCE_CONFIRMATION_REMINDER" as const;
const HOUR = 3_600_000;

export async function sendAttendanceReminders(now = clock.now()) {
  const cutoff = new Date(now.getTime() + 2 * HOUR).toISOString();
  const horizon = new Date(now.getTime() + 24 * HOUR).toISOString();
  const reminders = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ id: string; playerId: string; requestId: string; matchAt: Date; venueText: string; nameBn: string; nameEn: string }>>`
      SELECT a.id, a."playerId", r.id AS "requestId", r."matchAt", r."venueText", s."nameBn", s."nameEn"
      FROM "PlayerRequest" r
      JOIN "Application" a ON a."requestId" = r.id
      JOIN "Sport" s ON s.id = r."sportId"
      JOIN "User" player ON player.id = a."playerId" AND player.status = 'ACTIVE'
      JOIN "User" captain ON captain.id = r."createdById" AND captain.status = 'ACTIVE'
      LEFT JOIN "Tournament" t ON t.id = r."tournamentId"
      LEFT JOIN "User" host ON host.id = t."createdById"
      WHERE (t.id IS NULL OR (t.status IN ('REGISTRATION', 'RUNNING') AND NOT t."hiddenByAdmin" AND host.status = 'ACTIVE'))
        AND r.kind = 'MATCH' AND r.status IN ('OPEN', 'FILLED') AND NOT r."isHidden"
        AND r."matchAt" > ${cutoff}::timestamp AND r."matchAt" <= ${horizon}::timestamp
        AND a.status = 'ACCEPTED' AND a."attendanceConfirmedAt" IS NULL AND a."attendanceReminderSentAt" IS NULL
      ORDER BY r."matchAt", r.id, a.id
      LIMIT 500
      FOR UPDATE OF r, a SKIP LOCKED
    `;
    if (!rows.length) return [];
    const records = rows.map((row) => ({
      ...row,
      data: { requestId: row.requestId },
      params: { sport: { bn: row.nameBn, en: row.nameEn }, when: row.matchAt, venue: row.venueText },
    }));
    await tx.application.updateMany({
      where: { id: { in: rows.map((row) => row.id) } }, data: { attendanceReminderSentAt: now },
    });
    await tx.notification.createMany({
      data: records.map((row) => ({
        userId: row.playerId, type, createdAt: now, data: { ...row.data, ...paramsToData(row.params) },
      })),
    });
    return records;
  }, { timeout: 30_000 });

  const audiences = new Map<string, { reminder: (typeof reminders)[number]; userIds: string[] }>();
  for (const reminder of reminders) {
    const existing = audiences.get(reminder.requestId);
    if (existing) existing.userIds.push(reminder.playerId);
    else audiences.set(reminder.requestId, { reminder, userIds: [reminder.playerId] });
  }
  for (const { reminder, userIds } of audiences.values()) {
    await pushOnly(userIds, type, reminder.data, reminder.params, { expiresAt: reminder.matchAt });
  }
  return reminders.length;
}
