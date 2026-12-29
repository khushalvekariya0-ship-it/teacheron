import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cancellationRefund, canTransition } from "@/lib/booking";
import { bookingTerms, DEFAULT_POLICY } from "@/lib/data/platform";
import { isCleared, lessonPayoutCents } from "@/lib/earnings";
import type { Booking, Payment } from "@/lib/types";
import { razorpayChargeback, stripeChargeback } from "@/server/chargebacks";
import { validStripeWebhook } from "@/server/stripe";

const HOUR = 3_600_000;
const NOW = Date.parse("2027-01-10T12:00:00.000Z");
const lesson = (hoursAway: number, extra: Partial<Booking> = {}) => ({ id: "b1", type: "regular", status: "completed", paymentStatus: "paid", startUtc: new Date(NOW + hoursAway * HOUR).toISOString(), durationMin: 60, priceCents: 4000, discountCents: 0, platformFeeCents: 600, currency: "USD", history: [], ...extra }) as unknown as Booking;
const back = (cents: number) => ({ bookingId: "b1", amountCents: -cents, description: "Refund" }) as unknown as Payment;

describe("money", () => {
  it("returns everything for an early cancellation or a tutor's, and part for a late one", () => {
    const { freeCancellationHours: free, lateCancellationRefundPercent: late } = DEFAULT_POLICY;
    expect(cancellationRefund(lesson(free + 1), "booker", NOW).refundCents).toBe(4000);
    expect(cancellationRefund(lesson(free - 1), "booker", NOW).refundCents).toBe((4000 * late) / 100);
    expect(cancellationRefund(lesson(1), "tutor", NOW).refundCents).toBe(4000);
  });

  it("keeps a lesson under the policy it was booked with", () => {
    const now = { ...DEFAULT_POLICY, freeCancellationHours: 72, lateCancellationRefundPercent: 0, maxReschedulesPerBooking: 0, disputeWindowDays: 30 };
    const old = { status: "confirmed" as const, policySnapshot: bookingTerms(DEFAULT_POLICY) };
    expect(cancellationRefund(lesson(48, old), "booker", NOW, now).refundCents).toBe(4000);
    expect(cancellationRefund(lesson(1, old), "booker", NOW, now).refundCents).toBe(2000);
    expect(cancellationRefund(lesson(48, { status: "confirmed" }), "booker", NOW, now).refundCents).toBe(0);
    expect(canTransition(lesson(48, old), "rescheduled", "booker", NOW, now).ok).toBe(true);
    expect(canTransition(lesson(48, { status: "confirmed" }), "rescheduled", "booker", NOW, now).ok).toBe(false);
    expect(isCleared(lesson(-10 * 24, old), NOW, now)).toBe(true);
    expect(isCleared(lesson(-10 * 24), NOW, now)).toBe(false);
  });

  it("owes the tutor the price less the fee and refunds, never less than nothing", () => {
    expect(lessonPayoutCents(lesson(-48), [])).toBe(3400);
    expect(lessonPayoutCents(lesson(-48), [back(1000)])).toBe(2400);
    expect(lessonPayoutCents(lesson(-48), [back(4000)])).toBe(0);
    expect(lessonPayoutCents(lesson(-48, { paymentStatus: "refunded" }), [])).toBe(0);
    expect(lessonPayoutCents(lesson(-48, { status: "confirmed" }), [])).toBe(0);
  });
});

describe("Stripe's messages", () => {
  const body = '{"type":"x"}';
  const sign = (t: number, secret = "whsec_unit") => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  it("count only with the right, recent signature", () => {
    expect(validStripeWebhook(body, sign(1000), 1000)).toBe(true);
    expect(validStripeWebhook(`${body} `, sign(1000), 1000)).toBe(false);
    expect(validStripeWebhook(body, sign(1000, "other"), 1000)).toBe(false);
    expect(validStripeWebhook(body, sign(1000), 1400)).toBe(false);
    expect(validStripeWebhook(body, "", 1000)).toBe(false);
  });
});

describe("bank disputes", () => {
  it("reads Stripe's statuses", () => {
    const phase = (status: string) => stripeChargeback({ id: "dp_1", payment_intent: "pi_1", amount: 4000, currency: "usd", status })?.phase ?? null;
    expect(["warning_needs_response", "warning_closed", "needs_response", "under_review", "won", "lost"].map(phase)).toEqual(["inquiry", null, "open", "open", "won", "lost"]);
    expect(stripeChargeback({ id: "dp_1", amount: 4000, currency: "usd", status: "lost" })).toBeNull();
  });
  it("reads Razorpay's phases and statuses", () => {
    const phase = (p: string, status: string) => razorpayChargeback({ id: "disp_1", payment_id: "pay_1", amount: 100, currency: "INR", phase: p, status })?.phase;
    expect([phase("retrieval", "open"), phase("chargeback", "open"), phase("chargeback", "under_review"), phase("chargeback", "won"), phase("chargeback", "lost")]).toEqual(["inquiry", "open", "open", "won", "lost"]);
  });
});
