import type { RequestHandler } from "express";
import { z } from "../../lib/zod.js";
import { reconcileSuperchatPayment } from "./superchat-reconciliation.js";
import { superchatPayment, verifySuperchatWebhook } from "./superchat.js";

const envelope = z.object({ event: z.string(), data: z.unknown().optional() });

export const superchatWebhook: RequestHandler = async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !verifySuperchatWebhook(req.body, req.get("X-Superchat-Signature") ?? "")) {
    res.status(401).json({ error: "Invalid webhook signature" });
    return;
  }
  let event;
  try {
    event = envelope.parse(JSON.parse(req.body.toString("utf8")));
  } catch {
    res.status(400).json({ error: "Invalid webhook envelope" });
    return;
  }
  if (event.event === "payment.completed" || event.event === "payment.refunded") {
    const payment = superchatPayment.safeParse(event.data);
    if (!payment.success || event.event !== `payment.${payment.data.status}`) {
      res.status(400).json({ error: "Invalid webhook payment" });
      return;
    }
    await reconcileSuperchatPayment(payment.data);
  }
  res.json({ received: true });
};
