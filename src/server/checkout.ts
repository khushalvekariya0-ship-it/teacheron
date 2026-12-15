import "server-only";
import { randomBytes } from "node:crypto";
import { findPlan, packPrice, planPrice, studyPackAmount } from "@/lib/data/platform";
import { fail, ok, type CreateBookingInput, type Result } from "@/lib/domain/data";
import type { VerifiedPayment } from "@/lib/domain/actions";
import { asCurrency, currencyForCountry, type Currency } from "@/lib/money";
import type { AppNotification, User } from "@/lib/types";
import { ago, db, nowIso } from "./db";
import { runAction } from "./engine";
import { loadPricing } from "./pricing";
import { env, type PaymentProvider } from "./env";
import { checkoutScriptUrl, createOrder, fetchOrderPayments, fetchPayment, listRefunds, methodLabel, razorpayKeyId, refundPayment, validPaymentSignature } from "./razorpay";
import { cancelPaymentIntent, createCheckoutSession, createRefund, fetchCheckoutSession, listRefunds as listStripeRefunds, stripeMethodLabel, stripePublishableKey, type StripePaymentIntent } from "./stripe";

/*
 * Paying on the site through Stripe's embedded Checkout (./stripe.ts) or Razorpay Checkout (./razorpay.ts),
 * whichever is connected (Stripe first; see env.paymentProvider):
 *
 *   startCheckout  the server works out the exact amount itself (a lesson: every booking check and the price,
 *                  in the tutor's currency; credits and plans: the listed price) and creates the provider's
 *                  order for it (a Stripe Checkout Session, or a Razorpay order). Lesson requests hold the money
 *                  (manual capture) until the tutor accepts. The order and what it pays for are kept in
 *                  payment_orders.
 *   finishCheckout runs once per order, from the browser or the provider's webhook, whichever comes first.
 *                  It checks the payment with the provider itself (right order, amount, currency; held or
 *                  taken), then does what was paid for with that checked payment. If that fails (the time was
 *                  just taken…), a taken payment is refunded at once and a held one is released.
 *   checkOpenOrders (scheduler) asks the provider about orders nobody confirmed: the provider couldn't be
 *                  reached at that moment, or the browser closed and the webhook never came.
 */

export type CheckoutKind = "booking" | "booking_retry" | "study_credits" | "lead_credits" | "plan";
export const CHECKOUT_KINDS: CheckoutKind[] = ["booking", "booking_retry", "study_credits", "lead_credits", "plan"];

/** Stripe's Checkout Session ids (the order id of a Stripe payment). */
export const isStripeSessionId = (id: string) => /^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id);
/** Test payments' order ids (PAYMENTS_DEMO=1). */
export const isDemoOrderId = (id: string) => /^demo_order_[a-f0-9]{24}$/.test(id);

export interface CheckoutOrder {
  provider: PaymentProvider;
  orderId: string;
  /** Razorpay's key id, or Stripe's publishable key. */
  keyId: string;
  /** Stripe only: the Checkout Session's client secret, for the payment form in the page. */
  clientSecret?: string;
  amount: number;
  currency: Currency;
  description: string;
  checkoutUrl: string;
  /** Checkout's prefill (the person can change it there). */
  name: string;
  email: string;
  method?: "upi" | "card";
}

type Plan = { amount: number; currency: Currency; hold: boolean; description: string; payload: Record<string, unknown> };

async function planFor(me: User, kind: CheckoutKind, payload: Record<string, unknown>): Promise<Result<Plan | null>> {
  if (kind === "booking") {
    const q = await runAction("quoteBooking", [payload], { userId: me.id });
    if (!q.ok) return q;
    // A single lesson request holds the money until the tutor accepts; weekly lessons are paid at once.
    const { charge, currency, hold, description } = q.data as { charge: number; currency: Currency; instant: boolean; hold: boolean; description: string };
    if (charge <= 0) return ok(null);
    return ok({ amount: charge, currency, hold, description, payload });
  }
  if (kind === "booking_retry") {
    const b = await (await db()).findOne("bookings", { id: String(payload.bookingId ?? ""), booker_id: me.id, status: "payment_failed" }, { projection: { id: 1, price_cents: 1, discount_cents: 1, currency: 1 } });
    if (!b) return fail("This lesson isn't waiting for a payment.");
    const amount = Number(b.price_cents) - Number(b.discount_cents);
    if (amount <= 0) return ok(null);
    return ok({ amount, currency: asCurrency(b.currency), hold: true, description: "Payment for your lesson", payload: { bookingId: String(b.id) } });
  }
  if (kind === "study_credits") {
    if (me.parentalConsent?.status === "pending") return fail("A parent or guardian needs to approve your account before you can add credits.");
    const currency = currencyForCountry(me.country);
    const amount = studyPackAmount(String(payload.packId ?? ""), currency);
    if (!amount) return fail("Choose an amount to add.");
    const method = payload.method === "upi" ? "upi" : "card";
    return ok({ amount, currency, hold: false, description: "Study Credits", payload: { packId: String(payload.packId), method } });
  }
  if (!me.tutorId) return fail("Tutor profile not found.");
  const d = await db();
  const [t, sub, pricing] = await Promise.all([
    d.findOne("tutors", { id: me.tutorId }, { projection: { currency: 1 } }),
    d.findOne("subscriptions", { tutor_id: me.tutorId }, { projection: { plan: 1 } }),
    loadPricing(),
  ]);
  if (kind === "lead_credits") {
    const pack = pricing.packs.find((p) => p.id === payload.packId && !p.hidden);
    if (!pack) return fail("Choose a credit pack.");
    const price = packPrice(pricing, pack.id, t?.currency as string);
    if (price.amount <= 0) return fail("This pack has no price yet. Choose another pack.");
    return ok({ amount: price.amount, currency: price.currency, hold: false, description: `${pack.credits} lead credits`, payload: { packId: pack.id } });
  }
  const plan = findPlan(pricing, String(payload.plan ?? ""));
  // A plan that's no longer offered can only be renewed by tutors already on it (the same rule as changePlan).
  if (!plan || (plan.hidden && sub?.plan !== plan.id)) return fail("Choose a plan.");
  const price = planPrice(pricing, plan.id, t?.currency as string);
  if (price.amount <= 0) return ok(null);
  return ok({ amount: price.amount, currency: price.currency, hold: false, description: `${plan.name} plan, one month`, payload: { plan: plan.id } });
}

/** Creates the provider's order for something the person wants to pay for; `free` when nothing is owed. */
export async function startCheckout(me: User, kind: CheckoutKind, payload: Record<string, unknown>): Promise<Result<CheckoutOrder | { free: true }>> {
  const provider = env.paymentProvider;
  if (!provider) return fail("Card payments aren't switched on yet.");
  const plan = await planFor(me, kind, payload);
  if (!plan.ok) return plan;
  if (!plan.data) return ok({ free: true });
  const p = plan.data;
  if (p.amount < 100) return fail("This amount is too small to pay online.");
  const name = `${me.firstName} ${me.lastName}`.trim();
  const save = async (orderId: string) => {
    const now = nowIso();
    await (await db()).insertOne("payment_orders", {
      _id: orderId, id: orderId, provider, user_id: me.id, kind, amount: p.amount, currency: p.currency, hold: p.hold, payload: p.payload,
      status: "created", payment_id: null, result_id: null, error: null, created_at: now, updated_at: now,
    });
    console.info("[checkout] order", orderId.slice(0, 12), provider, kind, p.amount, p.currency, p.hold ? "held" : "taken at payment");
  };

  if (provider === "demo") {
    // A test payment: the browser shows a "Test payment" box instead of a real payment form.
    const orderId = `demo_order_${randomBytes(12).toString("hex")}`;
    await save(orderId);
    return ok({ provider, orderId, keyId: "", amount: p.amount, currency: p.currency, description: p.description, checkoutUrl: "", name, email: me.email });
  }

  if (provider === "stripe") {
    // app=tutorlink: a Stripe account shared with another site can tell these payments (and their webhook
    // events) apart from its own.
    const session = await createCheckoutSession({ amount: p.amount, currency: p.currency, description: p.description, email: me.email, userId: me.id, metadata: { app: "tutorlink", kind, account: me.id }, hold: p.hold });
    if (!session.client_secret) return fail("The payment form couldn't be prepared. Please try again.");
    await save(session.id);
    return ok({ provider, orderId: session.id, keyId: stripePublishableKey(), clientSecret: session.client_secret, amount: p.amount, currency: p.currency, description: p.description, checkoutUrl: "https://js.stripe.com/v3/", name, email: me.email });
  }

  const order = await createOrder({ amount: p.amount, currency: p.currency, receipt: `${kind}-${Date.now().toString(36)}`, notes: { kind, account: me.id }, hold: p.hold });
  await save(order.id);
  const method = payload.payWith === "upi" || payload.method === "upi" ? "upi" : payload.payWith === "card" || payload.method === "card" ? "card" : undefined;
  return ok({ provider, orderId: order.id, keyId: razorpayKeyId(), amount: p.amount, currency: p.currency, description: p.description, checkoutUrl: checkoutScriptUrl(), name, email: me.email, method });
}

/** The provider couldn't answer (down, too slow, wrong key), as opposed to "there is no such payment". */
const couldNotRead = (e: unknown) => ![400, 404].includes(Number((e as { status?: number }).status));

/**
 * The provider's own record of an order's payment: whether it can be used, and the checked payment if so.
 * `unread`: the provider couldn't be asked just now, so nothing is known about the payment.
 */
async function checkPayment(provider: PaymentProvider, orderId: string, paymentId: string, amount: number, currency: string, hold: boolean): Promise<{ payment: VerifiedPayment | null; declined: boolean; unread?: boolean; seen: string }> {
  let unread = false;
  const missing = (e: unknown) => {
    unread = couldNotRead(e);
    return null;
  };
  if (provider === "demo") {
    // Accepted only while test payments are still switched on (not once real keys have been added).
    if (env.paymentProvider !== "demo") return { payment: null, declined: true, seen: "test payments are off" };
    return { payment: { provider, paymentId: orderId.replace("demo_order_", "demo_pay_"), orderId, amount, currency: asCurrency(currency), captured: !hold, method: "Test card" }, declined: false, seen: "test" };
  }
  if (provider === "stripe") {
    const s = await fetchCheckoutSession(orderId).catch(missing);
    const pi = s && s.payment_intent && typeof s.payment_intent === "object" ? (s.payment_intent as StripePaymentIntent) : null;
    const seen = `${s?.status ?? "?"}/${pi?.status ?? "?"} ${pi?.amount ?? ""} ${pi?.currency ?? ""}`;
    const usable =
      !!pi && s!.status === "complete" && (!paymentId || pi.id === paymentId) && pi.amount === amount && pi.currency === currency.toLowerCase() && (pi.status === "requires_capture" || pi.status === "succeeded");
    if (!usable) return { payment: null, declined: pi?.status === "canceled" || s?.status === "expired", unread, seen };
    return { payment: { provider, paymentId: pi.id, orderId, amount: pi.amount, currency: asCurrency(currency), captured: pi.status === "succeeded", method: stripeMethodLabel(pi.latest_charge) }, declined: false, seen };
  }
  const p = await fetchPayment(paymentId).catch(missing);
  const seen = `${p?.status ?? "?"} ${p?.amount ?? ""} ${p?.currency ?? ""}`;
  const usable = !!p && p.order_id === orderId && p.amount === amount && p.currency === currency && (p.status === "authorized" || p.status === "captured");
  if (!usable) return { payment: null, declined: p?.status === "failed", unread, seen };
  return { payment: { provider, paymentId, orderId, amount: p.amount, currency: asCurrency(p.currency), captured: p.status === "captured", method: methodLabel(p) }, declined: false, seen };
}

/** What an action returned that identifies the result (a booking, a credit top-up…). */
const resultIdOf = (data: unknown) => (data && typeof data === "object" && "id" in data ? String((data as { id: unknown }).id) : null);

/**
 * Does what an order paid for, once. `userId` (from the browser) must own the order; the webhook passes none.
 * Razorpay: `paymentId` and Checkout's `signature` come from the browser (the signature is checked here; the
 * webhook's own signature is checked by its route). Stripe: the order id (the Checkout Session) is enough,
 * because the payment is read from Stripe itself; `paymentId` may be empty.
 */
export async function finishCheckout(
  orderId: string,
  paymentId: string,
  opts: { userId?: string; signature?: string; onNotified?: (list: AppNotification[]) => void },
): Promise<Result<{ kind: CheckoutKind; resultId: string | null }>> {
  const stripe = isStripeSessionId(orderId);
  const demo = isDemoOrderId(orderId);
  if (!stripe && !demo && opts.signature !== undefined && !validPaymentSignature(orderId, paymentId, opts.signature)) return fail("We couldn't confirm that payment. If money left your account, it will be returned automatically.");
  const d = await db();
  // Only one caller can move the order from "created" to "processing" (the status is part of the filter).
  const claimed = await d.findOneAndUpdate(
    "payment_orders",
    { id: orderId, status: "created", ...(opts.userId ? { user_id: opts.userId } : {}) },
    { $set: { status: "processing", payment_id: paymentId || null, updated_at: nowIso() } },
  );
  if (!claimed) {
    // Already handled (the provider's webhook or a double click got there first), or not this person's order.
    // If the other one is still working on it, wait a little for its result rather than answering "not yet".
    for (let i = 0; i < 24; i++) {
      const row = await d.findOne("payment_orders", { id: orderId }, { projection: { user_id: 1, kind: 1, status: 1, payment_id: 1, result_id: 1, error: 1 } });
      if (!row || (opts.userId && row.user_id !== opts.userId)) return fail("Payment not found.");
      if (row.status === "done" && (!paymentId || row.payment_id === paymentId)) return ok({ kind: row.kind as CheckoutKind, resultId: row.result_id ? String(row.result_id) : null });
      if (row.status === "failed") return fail(String(row.error ?? "That payment couldn't be used."));
      if (row.status !== "processing") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    return fail("Still finishing your payment. Refresh in a moment.");
  }
  const kind = claimed.kind as CheckoutKind;
  const done = async (status: "done" | "failed", resultId: string | null, error?: string) =>
    d.updateOne("payment_orders", { id: orderId }, { $set: { status, result_id: resultId, error: error ?? null, updated_at: nowIso() } });

  const provider: PaymentProvider = demo ? "demo" : claimed.provider === "stripe" || stripe ? "stripe" : "razorpay";
  const { payment, declined, unread, seen } = await checkPayment(provider, orderId, paymentId, Number(claimed.amount), String(claimed.currency), claimed.hold === true);
  if (!payment) {
    // Let a later confirmation, the webhook or the scheduler (checkOpenOrders) try again.
    await d.updateOne("payment_orders", { id: orderId, status: "processing" }, { $set: { status: "created", payment_id: null, unread: !!unread, updated_at: nowIso() } });
    if (unread) {
      console.error("[checkout] the payment service couldn't be read", orderId.slice(0, 12), provider);
      return fail("We couldn't reach the payment service to confirm your payment. Please don't pay again: we keep checking, and if your payment went through, this is finished on its own within a few minutes.", "payment_unread");
    }
    console.error("[checkout] payment didn't match its order", orderId.slice(0, 12), provider, seen);
    return fail(declined ? "The payment didn't go through. Nothing was charged." : "We couldn't confirm that payment yet. If money left your account, it will be returned automatically.");
  }
  if (payment.paymentId !== paymentId) await d.updateOne("payment_orders", { id: orderId }, { $set: { payment_id: payment.paymentId } });
  const payload = (claimed.payload ?? {}) as Record<string, unknown>;
  const actor = { userId: String(claimed.user_id) };
  const ctx = { payment };
  const r =
    kind === "booking"
      ? await runAction("createBooking", [payload as unknown as CreateBookingInput], actor, opts.onNotified, ctx)
      : kind === "booking_retry"
        ? await runAction("transitionBooking", [String(payload.bookingId), "pending"], actor, opts.onNotified, ctx)
        : kind === "study_credits"
          ? await runAction("topUpWallet", [String(payload.packId), payload.method === "upi" ? "upi" : "card"], actor, opts.onNotified, ctx)
          : kind === "lead_credits"
            ? await runAction("buyCredits", [String(payload.packId)], actor, opts.onNotified, ctx)
            : await runAction("changePlan", [String(payload.plan)], actor, opts.onNotified, ctx);
  if (r.ok) {
    // Answered with something saved earlier (the same booking, paid for by another order in the meantime): this
    // payment wasn't used, so it goes back.
    if (!(await d.findOne("payments", { provider_payment_id: payment.paymentId, amount_cents: { $gt: 0 } }, { projection: { id: 1 } }))) {
      const reason = "This was already paid for.";
      await d.updateOne("payment_orders", { id: orderId }, { $set: { giving_back: reason, updated_at: nowIso() } });
      const back = await giveBack(orderId, provider, payment);
      if (back.settled) await done("failed", resultIdOf(r.data), `${reason} ${back.told}`);
      console.info("[checkout] paid twice, given back", orderId.slice(0, 12), kind);
      return ok({ kind, resultId: resultIdOf(r.data) });
    }
    await done("done", resultIdOf(r.data));
    console.info("[checkout] paid", orderId.slice(0, 12), kind);
    return ok({ kind, resultId: resultIdOf(r.data) });
  }
  // It couldn't be used (the time was just taken, a code ran out…): give the money back straight away. The
  // reason is saved first, so if the server stops here the scheduler gives the money back and doesn't start over.
  await d.updateOne("payment_orders", { id: orderId }, { $set: { giving_back: r.error, updated_at: nowIso() } });
  const back = await giveBack(orderId, provider, payment);
  const message = `${r.error} ${back.told}`;
  // A refund that couldn't be sent stays "processing", and the scheduler sends it (finishStuckOrders).
  if (back.settled) await done("failed", null, message);
  console.info("[checkout] not completed", orderId.slice(0, 12), kind, r.error);
  return fail(message);
}

/** Returns a payment that couldn't be used; safe to repeat. `told`: the sentence for the person; `settled`: false when the refund still has to be sent. */
async function giveBack(orderId: string, provider: PaymentProvider, payment: VerifiedPayment): Promise<{ told: string; settled: boolean }> {
  let settled = true;
  let after = "Your payment wasn't taken: the hold is released automatically.";
  if (!payment.captured && provider === "stripe") {
    // Release the card hold now rather than in about 7 days.
    await cancelPaymentIntent(payment.paymentId).catch((e) => console.error("[checkout] couldn't release an unused hold", orderId.slice(0, 12), (e as Error).message));
  }
  if (payment.captured) {
    try {
      if (provider === "stripe") {
        if (!(await listStripeRefunds(payment.paymentId)).length) await createRefund(payment.paymentId, payment.amount, { order: orderId, row: orderId, reason: "could not complete" });
      } else if (provider === "demo") { /* no money moved */ }
      else if (!(await listRefunds(payment.paymentId)).length) await refundPayment(payment.paymentId, payment.amount, { order: orderId, reason: "could not complete" });
      after = "Your payment has been refunded.";
    } catch (e) {
      console.error("[checkout] couldn't refund an unused payment", orderId.slice(0, 12), (e as Error).message);
      after = "We'll refund your payment; if you don't see it in a few days, contact us.";
      settled = false;
    }
  }
  return { told: after, settled };
}

/**
 * Orders left half done because the server stopped while finishing them: if what was paid for was saved, the
 * order is marked done; if the money was being given back, that's finished; otherwise it's done now.
 */
export async function finishStuckOrders(onNotified?: (list: AppNotification[]) => void): Promise<number> {
  const d = await db();
  const rows = await d.find("payment_orders", { status: "processing", updated_at: { $lt: ago(10 * 60) }, created_at: { $gt: ago(3 * 86_400) } }, { limit: 20 });
  for (const o of rows) {
    const orderId = String(o.id);
    try {
      // Only one server works on it (the old time is part of the filter).
      if (!(await d.updateOne("payment_orders", { id: orderId, status: "processing", updated_at: o.updated_at }, { $set: { updated_at: nowIso() } }))) continue;
      const paid = o.payment_id ? await d.findOne("payments", { provider_payment_id: o.payment_id, amount_cents: { $gt: 0 } }, { projection: { id: 1, booking_id: 1 } }) : null;
      if (paid) {
        await d.updateOne("payment_orders", { id: orderId }, { $set: { status: "done", result_id: paid.booking_id ?? paid.id, updated_at: nowIso() } });
      } else if (o.giving_back) {
        const provider = o.provider as PaymentProvider;
        const { payment, unread } = await checkPayment(provider, orderId, String(o.payment_id ?? ""), Number(o.amount), String(o.currency), o.hold === true);
        if (unread) continue; // next time
        // A hold that was already let go can't be read as a payment any more: nothing is left to return.
        const { told: after, settled } = payment ? await giveBack(orderId, provider, payment) : { told: "Your payment wasn't taken.", settled: true };
        if (!settled) continue;
        await d.updateOne("payment_orders", { id: orderId }, { $set: { status: "failed", error: `${o.giving_back} ${after}`, updated_at: nowIso() } });
      } else {
        await d.updateOne("payment_orders", { id: orderId }, { $set: { status: "created", updated_at: nowIso() } });
        await finishCheckout(orderId, String(o.payment_id ?? ""), { onNotified });
      }
    } catch (e) {
      console.error("[checkout] stuck order", orderId.slice(0, 12), (e as Error).message);
    }
  }
  return rows.length;
}

/**
 * Orders still open that may have been paid: the provider couldn't be read when the browser or the webhook
 * confirmed them, or neither ever did. Each is looked up at the provider (first after 10 minutes, then every two
 * hours, for 3 days) and finished like any other; a payment form that ran out unused is closed.
 */
export async function checkOpenOrders(onNotified?: (list: AppNotification[]) => void): Promise<number> {
  const d = await db();
  const rows = await d.find(
    "payment_orders",
    {
      status: "created",
      provider: { $in: ["stripe", "razorpay"] },
      created_at: { $gt: ago(3 * 86_400) },
      $or: [{ unread: true }, { checked_at: null, created_at: { $lt: ago(10 * 60) } }, { checked_at: { $lt: ago(2 * 3600) } }],
    },
    { sort: { unread: -1, created_at: 1 }, limit: 20 },
  );
  const down = new Set<string>(); // not asked again in this round
  let finished = 0;
  for (const o of rows) {
    const orderId = String(o.id);
    const provider = String(o.provider);
    if (down.has(provider)) continue;
    // Only one server looks at it (the old time is part of the filter).
    if (!(await d.updateOne("payment_orders", { id: orderId, status: "created", checked_at: o.checked_at ?? null }, { $set: { checked_at: nowIso() } }))) continue;
    try {
      let paymentId: string | null = null;
      let over = false;
      if (provider === "stripe") {
        const s = await fetchCheckoutSession(orderId);
        const pi = s.payment_intent && typeof s.payment_intent === "object" ? s.payment_intent : null;
        if (s.status === "complete" && (pi?.status === "requires_capture" || pi?.status === "succeeded")) paymentId = pi.id;
        over = s.status === "expired" || pi?.status === "canceled";
      } else {
        paymentId = (await fetchOrderPayments(orderId)).find((p) => p.status === "authorized" || p.status === "captured")?.id ?? null;
      }
      if (paymentId) {
        const r = await finishCheckout(orderId, paymentId, { onNotified });
        console.info("[checkout] open order looked up:", orderId.slice(0, 12), r.ok ? "finished" : r.error);
        if (!r.ok && r.code === "payment_unread") down.add(provider);
        else finished++;
      } else {
        await d.updateOne("payment_orders", { id: orderId, status: "created" }, { $set: { unread: false, ...(over ? { status: "failed", error: "This payment wasn't completed. Nothing was charged." } : {}), updated_at: nowIso() } });
      }
    } catch (e) {
      if (!couldNotRead(e)) await d.updateOne("payment_orders", { id: orderId, status: "created" }, { $set: { status: "failed", unread: false, error: "This payment wasn't completed. Nothing was charged.", updated_at: nowIso() } });
      else {
        down.add(provider);
        await d.updateOne("payment_orders", { id: orderId, status: "created" }, { $set: { unread: true } });
      }
      console.error("[checkout] open order", orderId.slice(0, 12), (e as Error).message);
    }
  }
  return finished;
}
