import "server-only";
import { SITE } from "@/lib/site";
import { formatMoney, isCurrency } from "@/lib/money";
import type { AppNotification } from "@/lib/types";
import { db, nowIso } from "./db";
import { escapeHtml, sendEmail } from "./email";
import { runAction } from "./engine";
import { env } from "./env";
import { alertStaff } from "./staff-alerts";

/*
 * Bank disputes (chargebacks): the family asked their bank, not TutorLink, for the money back. Stripe and
 * Razorpay report them to the webhook (src/app/api/pay/webhook/route.ts).
 *
 *   inquiry  the bank only asks for information; no money moves. Staff are told.
 *   open     the bank took the money back while it decides. The `recordChargeback` action records it against the
 *            lesson, so the tutor isn't paid for it and it can't be refunded a second time meanwhile.
 *   won      the money comes back: the record is removed and the tutor is owed for the lesson again.
 *   lost     the money is gone for good.
 *
 * Answering the bank (with the lesson's attendance, messages…) is done by staff in Stripe's / Razorpay's own
 * dashboard, before the bank's date. `chargebacks` keeps the last step handled for each dispute, so an event sent
 * twice, or late, changes nothing.
 */

export type ChargebackPhase = "inquiry" | "open" | "won" | "lost";
export interface ChargebackEvent {
  provider: "stripe" | "razorpay";
  /** The provider's dispute id. */
  id: string;
  paymentId: string;
  amount: number;
  currency: string;
  phase: ChargebackPhase;
  reason?: string;
  /** The bank's last day for an answer (Unix seconds). */
  respondBy?: number | null;
}

/** Stripe's Dispute object; null when there is nothing to do. */
export function stripeChargeback(d: { id?: string; payment_intent?: string | { id?: string } | null; amount?: number; currency?: string; status?: string; reason?: string; evidence_details?: { due_by?: number | null } | null }): ChargebackEvent | null {
  const paymentId = typeof d.payment_intent === "string" ? d.payment_intent : d.payment_intent?.id;
  if (!d.id || !paymentId || !Number.isInteger(d.amount) || !d.currency) return null;
  const status = d.status ?? "";
  // An inquiry closed without becoming a dispute: nothing ever moved.
  if (status === "warning_closed") return null;
  const phase: ChargebackPhase = status.startsWith("warning_") ? "inquiry" : status === "won" ? "won" : status === "lost" ? "lost" : "open";
  return { provider: "stripe", id: d.id, paymentId, amount: d.amount!, currency: d.currency.toUpperCase(), phase, reason: d.reason, respondBy: d.evidence_details?.due_by };
}

/** Razorpay's dispute entity; null when there is nothing to do. */
export function razorpayChargeback(d: { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string; phase?: string; reason_code?: string; respond_by?: number | null }): ChargebackEvent | null {
  if (!d.id || !d.payment_id || !Number.isInteger(d.amount) || !d.currency) return null;
  // "fraud" and "retrieval" are questions from the bank: money moves only in the chargeback phases.
  const asking = d.phase === "fraud" || d.phase === "retrieval";
  const phase: ChargebackPhase = d.status === "lost" ? "lost" : asking ? "inquiry" : d.status === "won" || d.status === "closed" ? "won" : "open";
  return { provider: "razorpay", id: d.id, paymentId: d.payment_id, amount: d.amount!, currency: d.currency.toUpperCase(), phase, reason: d.reason_code, respondBy: d.respond_by };
}

const FINAL = ["won", "lost"];

export async function handleChargeback(e: ChargebackEvent, onNotified?: (list: AppNotification[]) => void): Promise<"done" | "ignored"> {
  const d = await db();
  const seen = await d.findOne("chargebacks", { id: e.id }, { projection: { phase: 1 } });
  const last = seen?.phase as ChargebackPhase | undefined;
  // Sent twice, or an older event arriving after a newer one.
  if (last && (FINAL.includes(last) || last === e.phase || e.phase === "inquiry")) return "ignored";
  const charge = await d.findOne("payments", { provider_payment_id: e.paymentId, amount_cents: { $gt: 0 } }, { projection: { id: 1 } });
  // A payment of another site on the same Stripe / Razorpay account, or one that was given back unused.
  if (!charge) {
    console.info("[chargeback] not a payment of this site", e.id.slice(0, 10), e.phase);
    return "ignored";
  }

  if (e.phase !== "inquiry") {
    const r = await runAction("recordChargeback", [{ disputeId: e.id, paymentId: e.paymentId, amountCents: e.amount, currency: e.currency, outcome: e.phase }], { userId: null }, onNotified);
    // The provider sends the event again.
    if (!r.ok) throw new Error(r.error);
  }
  await d.updateOne(
    "chargebacks",
    { _id: e.id },
    {
      $set: { id: e.id, provider: e.provider, payment_id: e.paymentId, amount: e.amount, currency: e.currency, phase: e.phase, reason: e.reason ?? null, respond_by: e.respondBy ? new Date(e.respondBy * 1000).toISOString() : null, updated_at: nowIso() },
      $setOnInsert: { created_at: nowIso() },
    },
    { upsert: true },
  );
  await tellStaff(e, String(charge.id));
  return "done";
}

/** The bank's date matters: past it the dispute is lost. So staff get an email as well as the in-app alert. */
async function tellStaff(e: ChargebackEvent, paymentRow: string) {
  const amount = isCurrency(e.currency) ? formatMoney(e.amount, e.currency) : `${(e.amount / 100).toFixed(2)} ${e.currency}`;
  const where = e.provider === "stripe" ? "Stripe Dashboard → Payments → Disputes" : "Razorpay Dashboard → Disputes";
  const by = e.respondBy ? ` by ${new Date(e.respondBy * 1000).toISOString().slice(0, 10)}` : "";
  const why = e.reason ? ` Reason given: ${e.reason.replace(/_/g, " ")}.` : "";
  const text = {
    inquiry: { title: `A bank is asking about a ${amount} payment`, body: `No money has moved yet.${why} Answer${by} in ${where}, or it can become a dispute.` },
    open: { title: `Bank dispute: ${amount}`, body: `The family asked their bank for this money back.${why} Answer${by} in ${where}. The tutor's payout for it is on hold.` },
    won: { title: `Bank dispute won: ${amount}`, body: "The money comes back, and the tutor is owed for the lesson again. If the lesson was cancelled meanwhile, check whether the family is due a refund." },
    lost: { title: `Bank dispute lost: ${amount}`, body: "The bank returned the money to the family. The lesson is no longer counted in the tutor's payouts." },
  }[e.phase];
  const href = `/admin/payments?id=${paymentRow}`;
  await alertStaff("payments.refund", { ...text, href });
  const link = env.siteUrl ? `${env.siteUrl}${href}` : "";
  const sent = await sendEmail({
    to: SITE.supportEmail,
    subject: `[${SITE.name}] ${text.title}`,
    text: `${text.body}${link ? `\n\nThe payment: ${link}` : ""}\n\nDispute ${e.id}`,
    html: `<p>${escapeHtml(text.body)}</p>${link ? `<p><a href="${escapeHtml(link)}">Open the payment</a></p>` : ""}<p style="color:#666;font-size:12px">Dispute ${escapeHtml(e.id)}</p>`,
  });
  if (!sent.ok) console.warn("[chargeback] no email to staff:", sent.error);
}
