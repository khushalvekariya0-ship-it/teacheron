import "server-only";
import type { ProviderOp } from "@/lib/domain/actions";
import { ago, db } from "./db";
import { capturePayment, fetchPayment, listRefunds, RazorpayError, refundPayment } from "./razorpay";
import { capturePaymentIntent, createRefund, fetchPaymentIntent, listRefunds as listStripeRefunds, StripeError } from "./stripe";

/*
 * The Stripe / Razorpay calls a saved action asked for (see ProviderOp in src/lib/domain/actions.ts). They run once,
 * AFTER the change is saved, never inside the database transaction (which can be retried): so a refund is
 * never sent twice, and a slow payment service never holds database locks. Which service a payment went
 * through shows in its id: Stripe's PaymentIntents start with pi_, Razorpay's payments with pay_.
 *
 *   capture: take a held payment (the tutor accepted, or an instant booking). If Razorpay refuses (the hold
 *            ran out, the bank declined), the caller marks the lesson "payment failed".
 *   refund:  send the refund recorded in a payments row, tagged with that row's id. Before sending, the
 *            payment's existing refunds are checked for that tag, so a retry after a crash can't refund twice.
 *            A refund that can't be sent now stays pending (provider_refund_id empty) and the scheduler retries it.
 */

export interface FailedCapture {
  bookingId: string;
  reason: string;
}

export async function performProviderOps(ops: ProviderOp[]): Promise<{ failedCaptures: FailedCapture[] }> {
  const failedCaptures: FailedCapture[] = [];
  for (const op of ops) {
    if (op.kind === "capture") {
      const r = await captureOnce(op.paymentId, op.amount, op.currency);
      if (!r.ok) failedCaptures.push({ bookingId: op.bookingId, reason: r.reason });
    } else {
      await refundOnce(op.paymentRowId, op.paymentId, op.amount).catch((e) => console.error("[payments] refund will be retried for row", op.paymentRowId, (e as Error).message));
    }
  }
  return { failedCaptures };
}

/** Stripe's PaymentIntent ids; everything else is a Razorpay payment id. */
const isStripePayment = (paymentId: string) => paymentId.startsWith("pi_");
/** Test payments (PAYMENTS_DEMO=1): no money moved, so taking and refunding them only needs recording. */
const isDemoPayment = (paymentId: string) => paymentId.startsWith("demo_pay_");

async function captureOnce(paymentId: string, amount: number, currency: ProviderOp["currency"]): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (isDemoPayment(paymentId)) return { ok: true };
  const stripe = isStripePayment(paymentId);
  try {
    if (stripe) await capturePaymentIntent(paymentId, amount);
    else await capturePayment(paymentId, amount, currency);
    return { ok: true };
  } catch (e) {
    // Already taken (a repeated call) counts as done.
    const status = e instanceof RazorpayError || e instanceof StripeError ? e.status : 0;
    console.error("[payments] capture failed", paymentId.slice(0, 8), status, (e as Error).message);
    if (stripe) {
      const pi = await fetchPaymentIntent(paymentId).catch(() => null);
      if (pi?.status === "succeeded") return { ok: true };
      if (status >= 500 || status === 0) return { ok: false, reason: "The payment service didn't answer, so the payment couldn't be taken" };
      return { ok: false, reason: pi?.status === "canceled" ? "The payment hold ran out before the lesson was accepted" : "The bank declined the payment" };
    }
    const p = await fetchPayment(paymentId).catch(() => null);
    if (p?.status === "captured") return { ok: true };
    if (status >= 500 || status === 0) return { ok: false, reason: "The payment service didn't answer, so the payment couldn't be taken" };
    return { ok: false, reason: p?.status === "failed" ? "The bank declined the payment" : "The payment hold ran out before the lesson was accepted" };
  }
}

/** Sends the refund for one payments row (idempotent: tagged with the row id). */
export async function refundOnce(rowId: string, paymentId: string, amount: number): Promise<string> {
  let refund: { id: string };
  if (isDemoPayment(paymentId)) refund = { id: `demo_refund_${rowId}` };
  else if (isStripePayment(paymentId)) refund = (await listStripeRefunds(paymentId)).find((r) => r.metadata?.row === rowId) ?? (await createRefund(paymentId, amount, { row: rowId }));
  else refund = (await listRefunds(paymentId)).find((r) => r.notes?.row === rowId) ?? (await refundPayment(paymentId, amount, { row: rowId }));
  await (await db()).updateOne("payments", { id: rowId, provider_refund_id: null }, { $set: { provider_refund_id: refund.id } });
  return refund.id;
}

/** Refunds recorded but not yet sent to Stripe / Razorpay (the service was down, or the server stopped); run by the scheduler. */
export async function retryPendingRefunds(limit = 20): Promise<number> {
  const rows = await (await db()).find(
    "payments",
    { provider: { $in: ["stripe", "razorpay", "demo"] }, amount_cents: { $lt: 0 }, provider_refund_id: null, provider_payment_id: { $ne: null }, created_at: { $gt: ago(60 * 86_400) } },
    { sort: { created_at: 1 }, limit, projection: { id: 1, provider_payment_id: 1, amount_cents: 1 } },
  );
  let sent = 0;
  for (const r of rows) {
    try {
      await refundOnce(String(r.id), String(r.provider_payment_id), -Number(r.amount_cents));
      sent++;
    } catch (e) {
      console.error("[payments] refund retry failed for row", r.id, (e as Error).message);
    }
  }
  return sent;
}
