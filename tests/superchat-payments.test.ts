import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { api, prisma, resetDb, seedWorld, signedIn, V1 } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await seedWorld();
});

const originalKey = env.SUPERCHAT_API_KEY;
const originalSecret = env.SUPERCHAT_WEBHOOK_SECRET;
const webhookSecret = "superchat-signature-test-fixture";
afterEach(() => {
  env.SUPERCHAT_API_KEY = originalKey;
  env.SUPERCHAT_WEBHOOK_SECRET = originalSecret;
  vi.restoreAllMocks();
});

it("reuses hosted orders and credits only a matching, signed payment once", async () => {
  env.SUPERCHAT_API_KEY = "sk_test_example_only";
  env.SUPERCHAT_WEBHOOK_SECRET = webhookSecret;
  const player = await signedIn();
  const pack = await prisma.creditPack.findUniqueOrThrow({ where: { code: "STARTER" } });
  const checkout = { packId: pack.id, method: "SUPERCHAT", checkoutKey: randomUUID() };

  const fetchPayment = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    await new Promise((resolve) => setTimeout(resolve, 75));
    const body = JSON.parse(String(init?.body));
    expect((init?.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.metadata.orderId);
    return Response.json({
      id: "pay_sandboxorder", status: "pending", environment: "test", amount: pack.priceBdt,
      currency: "BDT", metadata: body.metadata,
    }, { status: 201 });
  });
  const legacyWallet = await api().get(`${V1}/billing/wallet`).set(player.auth);
  expect(legacyWallet.body.data.methods).not.toContainEqual(expect.objectContaining({ method: "SUPERCHAT" }));
  const hostedWallet = await api().get(`${V1}/billing/wallet?hosted=true`).set(player.auth);
  expect(hostedWallet.body.data.methods).toContainEqual(expect.objectContaining({ method: "SUPERCHAT" }));

  const start = () => api().post(`${V1}/billing/checkout`).set(player.auth).send(checkout);
  const pending = await Promise.all([start(), start()]);
  const order = pending.find((result) => result.status === 201)!;
  expect(order).toBeDefined();
  const paymentId = order.body.data.id;
  expect(order.body.data.checkoutUrl).toBe("https://superchat.bd/checkout/pay_sandboxorder");
  expect((await api().post(`${V1}/billing/checkout`).set(player.auth).send(checkout)).body.data.id).toBe(paymentId);
  expect(fetchPayment).toHaveBeenCalledTimes(1);

  const send = (amount: number, secret: string, status = "completed") => {
    const body = JSON.stringify({
      event: `payment.${status}`,
      data: {
        id: "pay_sandboxorder", status, environment: "test", amount,
        currency: "BDT", metadata: { orderId: paymentId },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    return api().post(`${V1}/webhooks/superchat`).set("X-Superchat-Signature", `t=${timestamp},v1=${signature}`)
      .set("Content-Type", "application/json").send(body);
  };
  expect((await send(pack.priceBdt, "wrong-fixture")).status).toBe(401);
  expect((await send(pack.priceBdt + 1, webhookSecret)).status).toBe(409);
  expect(await prisma.creditTransaction.count()).toBe(0);
  const duplicates = await Promise.all([send(pack.priceBdt, webhookSecret), send(pack.priceBdt, webhookSecret)]);
  expect(duplicates.map((res) => res.status)).toEqual([200, 200]);
  expect(await prisma.creditTransaction.count({ where: { refId: paymentId } })).toBe(1);
  expect((await prisma.user.findUniqueOrThrow({ where: { id: player.user.id } })).creditBalance).toBe(pack.credits);
  expect((await send(pack.priceBdt, webhookSecret, "refunded")).status).toBe(200);
  expect((await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).providerRefundedAt).toBeInstanceOf(Date);
});
