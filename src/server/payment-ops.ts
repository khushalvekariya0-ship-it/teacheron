import "server-only";
import type { ProviderOp } from "@/lib/domain/actions";
import { randomUUID } from "node:crypto";
import { ago, db, fromNow, nowIso, type Tx } from "./db";
import { capturePayment, fetchPayment, listRefunds, RazorpayError, refundPayment } from "./razorpay";
import { cancelPaymentIntent, capturePaymentIntent, createRefund, fetchPaymentIntent, listRefunds as listStripeRefunds, StripeError } from "./stripe";

/*
 * The Stripe / Razorpay calls a saved action asked for (see ProviderOp in src/lib/domain/actions.ts). They run once,
 * AFTER the change is saved, never inside the database transaction (which can be retried): so a refund is
 * never sent twice, and a slow payment service never holds database locks. Which service a payment went
 * through shows in its id: Stripe's PaymentIntents start with pi_, Razorpay's payments with pay_.
 *
 *   capture: take a held payment (the tutor accepted, or an instant booking). If the service refuses (the hold
 *            ran out, the bank declined), the caller marks the lesson "payment failed". If it just didn't
 *            answer, the capture stays in provider_ops and the scheduler tries again.
 *   release: let go of a held payment nobody will take (declined, cancelled, or never answered).
 *   refund:  send the refund recorded in a payments row, tagged with that row's id. Before sending, the
 *            payment's existing refunds are checked for that tag, so a retry after a crash can't refund twice.
 *            A refund that can't be sent now stays pending (provider_refund_id empty) and the scheduler retries it.
 *
 * Captures and releases are also written to provider_ops together with the change that asked for them
 * (queueOps), so one is never lost if the server stops before it was sent.
 */

export interface FailedCapture {
  bookingId: string;
  reason: string;
}

type HoldOp = Exclude<ProviderOp, { kind: "refund" }>;
/** A capture or release waiting in provider_ops has this row id. */
export type QueuedOp = ProviderOp & { rowId?: string };

/** How long a capture that gets no answer is tried for before the family is asked to pay again. */
const GIVE_UP_AFTER_SEC = 3 * 86_400;

/** Writes the captures and releases down in the same transaction as the change that asked for them. */
export async function queueOps(tx: Tx, ops: ProviderOp[]): Promise<QueuedOp[]> {
  const queued: QueuedOp[] = ops.map((op) => (op.kind === "refund" ? op : { ...op, rowId: randomUUID() }));
  const rows = queued.flatMap((op) =>
    op.kind === "refund"
      ? []
      : [{ _id: op.rowId as never, id: op.rowId, kind: op.kind, payment_id: op.paymentId, amount: op.amount, currency: op.currency, booking_id: op.bookingId, status: "pending", attempts: 0, created_at: nowIso(), next_try_at: fromNow(120) }],
  );
  await tx.insertMany("provider_ops", rows);
  return queued;
}

/** Sends one capture or release and notes the outcome. Returns why a capture was refused for good, or null. */
async function holdOnce(op: HoldOp, rowId: string | undefined, createdAt = nowIso(), attempts = 0): Promise<string | null> {
  const r = op.kind === "capture" ? await captureOnce(op.paymentId, op.amount, op.currency) : await releaseOnce(op.paymentId);
  const giveUp = createdAt < ago(GIVE_UP_AFTER_SEC);
  if (!r.ok && r.retry && !giveUp) {
    if (rowId) await (await db()).updateOne("provider_ops", { id: rowId }, { $set: { attempts: attempts + 1, next_try_at: fromNow(Math.min(3600, 120 * 2 ** attempts)), error: r.reason } });
    return null;
  }
  if (rowId) await (await db()).updateOne("provider_ops", { id: rowId }, { $set: { status: r.ok ? "done" : "failed", attempts: attempts + 1, error: r.ok ? null : r.reason, done_at: nowIso() } });
  return r.ok || op.kind === "release" ? null : r.reason;
}

/** Captures and releases that weren't finished (no answer, or the server stopped); run by the scheduler. */
export async function retryHoldOps(limit = 20): Promise<{ tried: number; failedCaptures: FailedCapture[] }> {
  const rows = await (await db()).find("provider_ops", { status: "pending", next_try_at: { $lte: nowIso() } }, { sort: { next_try_at: 1 }, limit });
  const failedCaptures: FailedCapture[] = [];
  for (const r of rows) {
    try {
      const op: HoldOp = { kind: r.kind === "release" ? "release" : "capture", paymentId: String(r.payment_id), amount: Number(r.amount), currency: r.currency as ProviderOp["currency"], bookingId: String(r.booking_id) };
      const refused = await holdOnce(op, String(r.id), String(r.created_at), Number(r.attempts));
      if (refused) failedCaptures.push({ bookingId: op.bookingId, reason: refused });
    } catch (e) {
      console.error("[payments] hold retry failed for", r.id, (e as Error).message);
    }
  }
  return { tried: rows.length, failedCaptures };
}

export async function performProviderOps(ops: QueuedOp[]): Promise<{ failedCaptures: FailedCapture[] }> {
  const failedCaptures: FailedCapture[] = [];
  for (const op of ops) {
    if (op.kind !== "refund") {
      const refused = await holdOnce(op, op.rowId).catch((e) => (console.error("[payments] will be retried:", op.kind, (e as Error).message), null));
      if (refused) failedCaptures.push({ bookingId: op.bookingId, reason: refused });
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

/** `retry`: the service didn't answer (or was busy), so nothing is decided yet. */
type Outcome = { ok: true } | { ok: false; reason: string; retry: boolean };
const noAnswer = (status: number) => status >= 500 || status === 0 || status === 429 || status === 401;

async function captureOnce(paymentId: string, amount: number, currency: ProviderOp["currency"]): Promise<Outcome> {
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
      if (noAnswer(status) || !pi) return { ok: false, retry: true, reason: "The payment service didn't answer, so the payment couldn't be taken" };
      return { ok: false, retry: false, reason: pi?.status === "canceled" ? "The payment hold ran out before the lesson was accepted" : "The bank declined the payment" };
    }
    const p = await fetchPayment(paymentId).catch(() => null);
    if (p?.status === "captured") return { ok: true };
    if (noAnswer(status) || !p) return { ok: false, retry: true, reason: "The payment service didn't answer, so the payment couldn't be taken" };
    return { ok: false, retry: false, reason: p?.status === "failed" ? "The bank declined the payment" : "The payment hold ran out before the lesson was accepted" };
  }
}

/** Lets go of a held payment. Razorpay has no call for it: its holds run out by themselves. */
async function releaseOnce(paymentId: string): Promise<Outcome> {
  if (!isStripePayment(paymentId)) return { ok: true };
  try {
    await cancelPaymentIntent(paymentId);
    return { ok: true };
  } catch (e) {
    const status = e instanceof StripeError ? e.status : 0;
    const pi = await fetchPaymentIntent(paymentId).catch(() => null);
    if (pi?.status === "canceled") return { ok: true };
    return { ok: false, retry: noAnswer(status) || !pi, reason: "The card hold couldn't be released" };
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
