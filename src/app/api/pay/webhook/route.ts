import { after } from "next/server";
import { finishCheckout, isStripeSessionId } from "@/server/checkout";
import { handleChargeback, razorpayChargeback, stripeChargeback, type ChargebackEvent } from "@/server/chargebacks";
import { db } from "@/server/db";
import { env } from "@/server/env";
import { noteError } from "@/server/error-log";
import { json } from "@/server/http";
import { emailNotifications } from "@/server/notify-email";
import { validWebhookSignature } from "@/server/razorpay";
import { validStripeWebhook } from "@/server/stripe";

/*
 * POST /api/pay/webhook: the payment providers' webhook. One address for both; the signature header says
 * which one is calling, and only requests signed with that provider's webhook secret are accepted.
 *
 * Stripe (Dashboard → Developers → Webhooks, with STRIPE_WEBHOOK_SECRET; Stripe-Signature header):
 *   checkout.session.completed / checkout.session.async_payment_succeeded
 *                                         → finishes an order whose browser closed before confirming it
 *   refund.created / refund.updated       → records Stripe's refund id on the matching refund row
 *   charge.dispute.created / .updated / .closed
 *                                         → a bank dispute (src/server/chargebacks.ts)
 * Razorpay (Razorpay Dashboard → Webhooks, with RAZORPAY_WEBHOOK_SECRET; X-Razorpay-Signature header):
 *   payment.authorized / payment.captured → finishes an order whose browser closed before confirming it
 *   refund.processed                      → records Razorpay's refund id on the matching refund row
 *   payment.dispute.*                     → a bank dispute
 *
 * Every other event is acknowledged and ignored. Answers 200 quickly so the provider doesn't retry needlessly;
 * a 500 makes it try again later.
 */
export const dynamic = "force-dynamic";

interface RazorpayEvent {
  event?: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string } };
    refund?: { entity?: { id?: string; notes?: Record<string, string> } };
    dispute?: { entity?: Parameters<typeof razorpayChargeback>[0] };
  };
}

interface StripeEvent {
  type?: string;
  data?: { object?: { id?: string; object?: string; payment_intent?: string | { id?: string } | null; metadata?: Record<string, string> } & Omit<Parameters<typeof stripeChargeback>[0], "payment_intent"> };
}

const finishFromWebhook = async (orderId: string, paymentId: string, request: Request, label: string) => {
  const row = await (await db()).findOne("payment_orders", { id: orderId }, { projection: { status: 1 } });
  if (row?.status !== "created") return;
  const origin = env.siteUrl || new URL(request.url).origin;
  const r = await finishCheckout(orderId, paymentId, { onNotified: (created) => after(() => emailNotifications(created, origin)) });
  console.info("[pay/webhook]", label, "finished an order:", r.ok ? "done" : r.error);
  // Answered with an error, so the provider sends this event again.
  if (!r.ok && r.code === "payment_unread") throw new Error("the payment couldn't be read");
};

const recordRefund = (rowId: string | undefined, refundId: string | undefined) =>
  rowId && refundId ? db().then((d) => d.updateOne("payments", { id: rowId, provider_refund_id: null }, { $set: { provider_refund_id: refundId } })) : Promise.resolve();

const chargeback = async (e: ChargebackEvent | null, request: Request) => {
  if (!e) return;
  const origin = env.siteUrl || new URL(request.url).origin;
  await handleChargeback(e, (created) => after(() => emailNotifications(created, origin)));
};

export async function POST(request: Request) {
  const raw = await request.text();
  const stripeSignature = request.headers.get("stripe-signature");
  if (stripeSignature !== null) return stripeWebhook(request, raw, stripeSignature);
  return razorpayWebhook(request, raw);
}

async function stripeWebhook(request: Request, raw: string, signature: string) {
  if (!env.stripeWebhookSecret) return json({ ok: false, error: "Webhooks aren't set up." }, { status: 503 });
  if (!validStripeWebhook(raw, signature)) return json({ ok: false, error: "Bad signature." }, { status: 400 });
  let evt: StripeEvent;
  try {
    evt = JSON.parse(raw) as StripeEvent;
  } catch {
    return json({ ok: false, error: "Bad body." }, { status: 400 });
  }
  try {
    const obj = evt.data?.object;
    if ((evt.type === "checkout.session.completed" || evt.type === "checkout.session.async_payment_succeeded") && obj?.id && isStripeSessionId(obj.id)) {
      // The payment itself is read from Stripe by finishCheckout; the event only says which session to look at.
      const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : (obj.payment_intent?.id ?? "");
      await finishFromWebhook(obj.id, pi, request, evt.type);
    } else if (evt.type === "refund.created" || evt.type === "refund.updated") {
      await recordRefund(obj?.metadata?.row, obj?.id);
    } else if (obj && (evt.type === "charge.dispute.created" || evt.type === "charge.dispute.updated" || evt.type === "charge.dispute.closed")) {
      await chargeback(stripeChargeback(obj), request);
    }
    return json({ ok: true });
  } catch (e) {
    console.error("[pay/webhook] stripe", evt.type, (e as Error).message);
    noteError(`pay/webhook stripe ${evt.type}`, e);
    return json({ ok: false }, { status: 500 });
  }
}

async function razorpayWebhook(request: Request, raw: string) {
  if (!env.razorpayWebhookSecret) return json({ ok: false, error: "Webhooks aren't set up." }, { status: 503 });
  if (!validWebhookSignature(raw, request.headers.get("x-razorpay-signature") ?? "")) return json({ ok: false, error: "Bad signature." }, { status: 400 });
  let evt: RazorpayEvent;
  try {
    evt = JSON.parse(raw) as RazorpayEvent;
  } catch {
    return json({ ok: false, error: "Bad body." }, { status: 400 });
  }
  try {
    const payment = evt.payload?.payment?.entity;
    if ((evt.event === "payment.authorized" || evt.event === "payment.captured") && payment?.id && payment.order_id) {
      await finishFromWebhook(payment.order_id, payment.id, request, evt.event);
    } else if (evt.event === "refund.processed") {
      const refund = evt.payload?.refund?.entity;
      await recordRefund(refund?.notes?.row, refund?.id);
    } else if (evt.event?.startsWith("payment.dispute.") && evt.payload?.dispute?.entity) {
      await chargeback(razorpayChargeback(evt.payload.dispute.entity), request);
    }
    return json({ ok: true });
  } catch (e) {
    console.error("[pay/webhook] razorpay", evt.event, (e as Error).message);
    noteError(`pay/webhook razorpay ${evt.event}`, e);
    return json({ ok: false }, { status: 500 });
  }
}
