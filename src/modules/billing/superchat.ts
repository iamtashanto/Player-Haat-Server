import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";
import { AppError } from "../../lib/errors.js";
import { z } from "../../lib/zod.js";

const apiUrl = "https://api.superchatbd.com/api/v1/payments";
const checkoutOrigin = "https://superchat.bd";

export function superchatEnvironment() {
  const key = env.SUPERCHAT_API_KEY;
  if (!env.SUPERCHAT_WEBHOOK_SECRET) return null;
  if (key?.startsWith("sk_test_") && !env.isProd) return "test";
  if (key?.startsWith("sk_live_") && env.isProd && env.SUPERCHAT_ALLOW_LIVE) return "live";
  return null;
}

export const superchatPayment = z.object({
  id: z.string().regex(/^pay_[a-z0-9]+$/i).max(100),
  status: z.enum(["pending", "completed", "failed", "cancelled", "expired", "refunded"]),
  environment: z.enum(["test", "live"]),
  amount: z.number().positive(),
  currency: z.literal("BDT"),
  metadata: z.object({ orderId: z.string() }),
});
export type SuperchatPayment = z.infer<typeof superchatPayment>;

export const checkoutUrl = (id: string) => `${checkoutOrigin}/checkout/${id}`;
const unavailable = () => new AppError("PAYMENT_METHOD_UNAVAILABLE", 503, "Hosted checkout is unavailable");

async function request(path: string, init?: RequestInit) {
  if (!superchatEnvironment()) throw unavailable();
  try {
    const res = await fetch(apiUrl + path, {
      ...init, headers: { Authorization: `Bearer ${env.SUPERCHAT_API_KEY}`, ...init?.headers },
      redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw unavailable();
    return superchatPayment.parse(await res.json());
  } catch {
    throw unavailable();
  }
}

export async function createSuperchatPayment(input: {
  id: string; amountBdt: number; email: string; name: string; locale: "bn" | "en";
}) {
  const back = new URL(`/${input.locale}/wallet`, env.SUPERCHAT_RETURN_ORIGIN);
  back.searchParams.set("payment", input.id);
  return request("", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.id },
    body: JSON.stringify({
      amount: input.amountBdt, currency: "BDT", description: "PlayerHaat credits",
      customer: { email: input.email, name: input.name }, metadata: { orderId: input.id },
      success_url: back.href, cancel_url: back.href,
    }),
  });
}

export const getSuperchatPayment = (id: string) => request(`/${encodeURIComponent(id)}`);

export function verifySuperchatWebhook(body: Buffer, header: string) {
  const secret = env.SUPERCHAT_WEBHOOK_SECRET;
  if (!secret || !superchatEnvironment()) return false;
  const fields = new URLSearchParams(header.split(",").map((part) => part.trim()).join("&"));
  const timestamp = fields.get("t");
  if (!timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
  return fields.getAll("v1").some((digest) =>
    /^[a-f0-9]{64}$/i.test(digest) && timingSafeEqual(expected, Buffer.from(digest, "hex")));
}
