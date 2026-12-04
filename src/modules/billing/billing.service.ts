import type { Payment, PaymentMethod, Prisma } from "@prisma/client";
import type { z } from "zod";
import { env } from "../../config/env.js";
import { AppError } from "../../lib/errors.js";
import { cursorArgs, toPage } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { getPricing } from "../app-config/app-config.service.js";
import { checkoutUrl, createSuperchatPayment, superchatEnvironment } from "./superchat.js";
import { assertMatches, reconcileSuperchatPayment } from "./superchat-reconciliation.js";
import type { checkoutBody, submitBody, transactionsQuery } from "./billing.schema.js";

const MAX_OPEN_PAYMENTS = 3;
const CHECKOUT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const CHECKOUT_RETRY_DELAY_MS = 60_000;

/** Where users send money for each method; a method with no number configured isn't offered. */
const PAY_TO: Partial<Record<PaymentMethod, string>> = {
  BKASH: env.PAYMENT_BKASH_NUMBER,
  NAGAD: env.PAYMENT_NAGAD_NUMBER,
  ROCKET: env.PAYMENT_ROCKET_NUMBER,
};

/** Payment is manual only: the customer sends money to the number for their method, then an admin confirms it. */
export function availableMethods(hosted = false): Array<{ method: PaymentMethod; payTo: string | null }> {
  const methods = (Object.entries(PAY_TO) as Array<[PaymentMethod, string | undefined]>).flatMap(([method, payTo]) => payTo ? [{ method, payTo }] : []);
  return hosted && superchatEnvironment() ? [{ method: "SUPERCHAT", payTo: null }, ...methods] : methods;
}

export const listPacks = () => prisma.creditPack.findMany({ where: { isActive: true }, orderBy: [{ order: "asc" }, { priceBdt: "asc" }], select: { id: true, code: true, credits: true, priceBdt: true } });

export function toPayment(p: Payment) {
  return {
    id: p.id,
    status: p.status,
    method: p.method,
    credits: p.credits,
    amountBdt: p.amountBdt,
    checkoutUrl: p.status === "PENDING" && p.method === "SUPERCHAT" && p.providerId ? checkoutUrl(p.providerId) : null,
    trxId: p.trxId,
    payTo: p.status === "PENDING" ? (PAY_TO[p.method] ?? null) : null, // only while the customer still has to pay
    reviewNote: p.reviewNote,
    createdAt: p.createdAt.toISOString(),
  };
}

export async function wallet(userId: string, hosted = false) {
  const [user, pricing, packs] = await Promise.all([prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { creditBalance: true, email: true } }), getPricing(), listPacks()]);
  return { balance: user.creditBalance, pricing, methods: availableMethods(hosted && user.email !== null), packs };
}

export async function transactions(userId: string, q: z.infer<typeof transactionsQuery>) {
  const rows = await prisma.creditTransaction.findMany({
    where: { userId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...cursorArgs(q.cursor, q.limit),
  });
  const { items, nextCursor } = toPage(rows, q.limit);
  return { items: items.map((t) => ({ id: t.id, delta: t.delta, balanceAfter: t.balanceAfter, reason: t.reason, createdAt: t.createdAt.toISOString() })), nextCursor };
}

export async function checkout(userId: string, input: z.infer<typeof checkoutBody>) {
  const hosted = input.method === "SUPERCHAT";
  const environment = hosted ? superchatEnvironment() : null;
  const retryWindow = new Date(Date.now() - CHECKOUT_RETRY_WINDOW_MS);
  await prisma.payment.updateMany({
    where: { userId, method: "SUPERCHAT", providerId: null, status: "PENDING", createdAt: { lt: retryWindow } },
    data: { status: "REJECTED" },
  });
  const order = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    if (input.checkoutKey) {
      const old = await tx.payment.findUnique({ where: { userId_checkoutKey: { userId, checkoutKey: input.checkoutKey } } });
      if (old) {
        if (old.packId !== input.packId || old.method !== input.method) {
          throw AppError.conflict("PAYMENT_NOT_SUBMITTABLE", "Checkout key already belongs to another order");
        }
        return old;
      }
    }
    if (!availableMethods(hosted).some((method) => method.method === input.method)) {
      throw new AppError("PAYMENT_METHOD_UNAVAILABLE", 503, "That payment method isn't available right now");
    }
    if (hosted) {
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
      if (!user.email) throw AppError.invalid("email", "Add an email address to use hosted checkout");
      const pending = await tx.payment.findFirst({
        where: { userId, packId: input.packId, method: "SUPERCHAT", providerEnvironment: environment, status: "PENDING" },
        orderBy: { createdAt: "desc" },
      });
      if (pending) return pending;
    }
    const pack = await tx.creditPack.findFirst({ where: { id: input.packId, isActive: true } });
    if (!pack) throw AppError.notFound("CREDIT_PACK_NOT_FOUND", "Credit pack not found");
    const open = await tx.payment.count({ where: { userId, status: { in: ["PENDING", "SUBMITTED"] } } });
    if (open >= MAX_OPEN_PAYMENTS) throw AppError.conflict("PAYMENT_TOO_MANY_OPEN", "Finish or wait for your open payments first");
    return tx.payment.create({ data: {
      userId, packId: pack.id, credits: pack.credits, amountBdt: pack.priceBdt, method: input.method,
      checkoutKey: input.checkoutKey, providerEnvironment: environment,
    } });
  });
  if (!hosted || order.status !== "PENDING" || order.providerId) return toPayment(order);
  if (!environment || order.providerEnvironment !== environment) {
    throw new AppError("PAYMENT_METHOD_UNAVAILABLE", 503, "Hosted checkout is unavailable");
  }
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, name: true } });
  if (!user.email) throw AppError.invalid("email", "Add an email address to use hosted checkout");
  // Superchat caches finished calls for 24 hours. Reserve the attempt locally before calling it.
  const now = new Date();
  const { count: claimed } = await prisma.payment.updateMany({
    where: {
      id: order.id, status: "PENDING", providerId: null,
      createdAt: { gte: new Date(now.getTime() - CHECKOUT_RETRY_WINDOW_MS) },
      OR: [{ providerAttemptedAt: null }, { providerAttemptedAt: { lt: new Date(now.getTime() - CHECKOUT_RETRY_DELAY_MS) } }],
    },
    data: { providerAttemptedAt: now },
  });
  if (!claimed) {
    const current = await prisma.payment.findUniqueOrThrow({ where: { id: order.id } });
    if (current.providerId || current.status !== "PENDING") return toPayment(current);
    throw new AppError("PAYMENT_METHOD_UNAVAILABLE", 503, "Checkout is being prepared. Try again shortly.");
  }
  const remote = await createSuperchatPayment({ id: order.id, amountBdt: order.amountBdt, email: user.email, name: user.name, locale: input.locale ?? "bn" });
  assertMatches(order, remote);
  await reconcileSuperchatPayment(remote);
  return toPayment(await prisma.payment.findUniqueOrThrow({ where: { id: order.id } }));
}

export async function submitPayment(userId: string, id: string, input: z.infer<typeof submitBody>) {
  const p = await prisma.payment.findFirst({ where: { id, userId } });
  if (!p) throw AppError.notFound("PAYMENT_NOT_FOUND", "Payment not found");
  if (p.method === "SUPERCHAT") throw AppError.conflict("PAYMENT_NOT_SUBMITTABLE", "Superchat confirms this payment");
  try {
    await prisma.payment.updateMany({ where: { id, userId, status: "PENDING" }, data: { status: "SUBMITTED", trxId: input.trxId, senderNumber: input.senderNumber } });
    const saved = await prisma.payment.findUniqueOrThrow({ where: { id } });
    if (saved.trxId !== input.trxId || saved.senderNumber !== input.senderNumber) {
      throw AppError.conflict("PAYMENT_NOT_SUBMITTABLE", `This payment is already ${saved.status.toLowerCase()}`);
    }
    return toPayment(saved);
  } catch (err) {
    if ((err as Prisma.PrismaClientKnownRequestError).code === "P2002") throw AppError.conflict("PAYMENT_TRX_USED", "That transaction id has already been used");
    throw err;
  }
}

export async function myPayments(userId: string, hosted = false) {
  const rows = await prisma.payment.findMany({ where: { userId, ...(!hosted && { method: { not: "SUPERCHAT" } }) }, orderBy: { createdAt: "desc" }, take: 30 });
  return rows.map(toPayment);
}
