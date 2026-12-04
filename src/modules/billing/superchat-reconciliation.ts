import type { Payment } from "@prisma/client";
import { AppError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { prisma } from "../../lib/prisma.js";
import { notify } from "../notifications/notifier.js";
import { grantCredits } from "./credits.service.js";
import { getSuperchatPayment, superchatEnvironment, type SuperchatPayment } from "./superchat.js";

export async function reconcileSuperchatPayment(remote: SuperchatPayment) {
  const id = remote.metadata.orderId;
  const applied = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${id} FOR UPDATE`;
    const payment = await tx.payment.findUnique({ where: { id } });
    if (!payment || payment.method !== "SUPERCHAT") return null;
    assertMatches(payment, remote);

    if (payment.providerRefundedAt) return null;
    if (remote.status === "refunded") {
      await tx.payment.update({ where: { id }, data: {
        providerId: remote.id, providerRefundedAt: new Date(),
        status: payment.status === "PAID" ? "PAID" : "REJECTED",
        reviewNote: "Superchat reported a refund. Review credit balance and customer settlement.",
      } });
      return null;
    }

    if (payment.status !== "PENDING" && payment.status !== "REJECTED") return null;
    if (remote.status === "completed") {
      await tx.payment.update({ where: { id }, data: { providerId: remote.id, status: "PAID", reviewedAt: new Date(), reviewNote: null } });
      await grantCredits(tx, payment.userId, payment.credits, "PURCHASE", { refType: "Payment", refId: id });
      return payment;
    }
    if (payment.status === "REJECTED") return null;
    await tx.payment.update({ where: { id }, data: {
      providerId: remote.id, updatedAt: new Date(),
      ...(remote.status !== "pending" && { status: "REJECTED" }),
    } });
    return null;
  });
  if (applied) notify({ userIds: [applied.userId], type: "SYSTEM", data: { paymentId: id }, params: { code: "PAYMENT_APPROVED" } });
}

export function assertMatches(payment: Payment, remote: SuperchatPayment) {
  if (payment.providerEnvironment !== remote.environment || payment.id !== remote.metadata.orderId ||
      payment.amountBdt !== remote.amount || (payment.providerId && payment.providerId !== remote.id)) {
    throw AppError.conflict("PAYMENT_NOT_REVIEWABLE", "Provider payment does not match the order");
  }
}

export async function reconcilePendingSuperchat() {
  const environment = superchatEnvironment();
  if (!environment) return;
  const payments = await prisma.payment.findMany({
    where: { method: "SUPERCHAT", providerEnvironment: environment, providerId: { not: null }, status: "PENDING" },
    orderBy: { updatedAt: "asc" },
    take: 15,
  });
  for (const payment of payments) {
    try {
      await reconcileSuperchatPayment(await getSuperchatPayment(payment.providerId!));
    } catch (err) {
      await prisma.payment.updateMany({ where: { id: payment.id, status: "PENDING" }, data: { updatedAt: new Date() } });
      logger.warn({ paymentId: payment.id, err }, "Superchat reconciliation failed");
    }
  }
}
