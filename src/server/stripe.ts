import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Currency } from "@/lib/money";
import { env } from "./env";

/*
 * Stripe (https://docs.stripe.com/api): the site takes card payments (and Apple Pay, Google Pay, Link)
 * through Stripe's embedded Checkout. The secret key and webhook secret stay on this server; the browser only
 * gets the publishable key and the Checkout Session's client secret.
 *
 *   1. The server creates a Checkout Session for the exact amount (createCheckoutSession). Lesson requests
 *      use manual capture: the card is only authorised (held) until the tutor accepts.
 *   2. The browser shows Stripe's payment form for that session, inside the page; the person pays.
 *   3. The server reads the session and its PaymentIntent from Stripe (fetchCheckoutSession) and checks the
 *      amount, currency and state before acting on it. Nothing the browser says about the payment is trusted.
 *   4. Accept → capturePaymentIntent. Cancel / no-show / dispute refunds → createRefund. A held payment
 *      that is never captured is released by Stripe automatically (after about 7 days).
 *   5. Webhooks (checkout.session.completed, refund.*) are checked with the webhook secret, so a payment
 *      still counts if the browser closed before step 3 ran.
 *
 * Amounts are in the currency's smallest unit, as everywhere on the site (Stripe's unit_amount too).
 * Every currency the site offers has two decimals in Stripe.
 */

/** The API version the requests below are written for; pinned so a Stripe account upgrade can't change them. */
const STRIPE_VERSION = "2024-06-20";

export const stripeReady = () => env.paymentProvider === "stripe";
export const stripePublishableKey = () => env.stripePublishableKey;

export class StripeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "StripeError";
  }
}

type Form = { [key: string]: string | number | boolean | null | undefined | Form | Form[] };

/** Stripe takes form-encoded bodies with bracketed keys: line_items[0][price_data][currency]=usd. */
function encode(form: Form, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(form)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => encode(item, `${key}[${i}]`, out));
    else if (typeof v === "object") encode(v, key, out);
    else out.append(key, String(v));
  }
  return out;
}

async function call<T>(method: "GET" | "POST", path: string, form?: Form, idempotencyKey?: string): Promise<T> {
  // Keys alone are enough here: payments already taken through Stripe can still be captured and refunded
  // while new payments are switched off.
  if (!env.stripeSecretKey) throw new StripeError("Payments aren't connected yet.", 503, "not_configured");
  const res = await fetch(`${env.stripeApiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.stripeSecretKey}`,
      "stripe-version": STRIPE_VERSION,
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: form ? encode(form).toString() : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as (T & { error?: { code?: string; message?: string; type?: string } }) | null;
  if (!res.ok || !json) {
    const err = json?.error;
    // Stripe's message is logged, never shown to people (it can mention account settings).
    console.error("[stripe]", method, path.replace(/\/(cs|pi|re|ch)_[A-Za-z0-9_]+/g, "/$1_…").replace(/\?.*$/, ""), res.status, err?.code ?? err?.type ?? "", err?.message ?? "");
    throw new StripeError(err?.message ?? "Stripe request failed", res.status, err?.code);
  }
  return json;
}

export interface StripeCharge {
  id: string;
  payment_method_details?: { type?: string; card?: { brand?: string; last4?: string; wallet?: { type?: string } | null } };
}

export interface StripePaymentIntent {
  id: string;
  amount: number;
  amount_received?: number;
  currency: string;
  status: "requires_payment_method" | "requires_confirmation" | "requires_action" | "processing" | "requires_capture" | "canceled" | "succeeded";
  latest_charge?: string | StripeCharge | null;
  metadata?: Record<string, string>;
}

export interface StripeCheckoutSession {
  id: string;
  client_secret?: string | null;
  status: "open" | "complete" | "expired" | null;
  payment_status: "paid" | "unpaid" | "no_payment_required";
  amount_total: number | null;
  currency: string | null;
  client_reference_id?: string | null;
  payment_intent: string | StripePaymentIntent | null;
  metadata?: Record<string, string>;
}

/** A Checkout Session for an exact amount, shown inside the page. `hold`: manual capture (lesson requests wait for the tutor). */
export function createCheckoutSession(input: {
  amount: number;
  currency: Currency;
  description: string;
  email: string;
  userId: string;
  metadata: Record<string, string>;
  hold: boolean;
}): Promise<StripeCheckoutSession> {
  return call<StripeCheckoutSession>("POST", "/v1/checkout/sessions", {
    mode: "payment",
    ui_mode: "embedded",
    // The page itself carries on once the payment is done (no redirect away from the booking).
    redirect_on_completion: "never",
    line_items: [{ quantity: 1, price_data: { currency: input.currency.toLowerCase(), unit_amount: input.amount, product_data: { name: input.description.slice(0, 250) } } }],
    customer_email: input.email || undefined,
    client_reference_id: input.userId,
    metadata: input.metadata,
    payment_intent_data: { capture_method: input.hold ? "manual" : "automatic", description: `TutorLink: ${input.description}`.slice(0, 1000), metadata: input.metadata },
    // An abandoned payment form stops working after an hour (Stripe's shortest allowed is 30 minutes).
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
  });
}

/** The session with its PaymentIntent and that intent's charge (for the card brand and last 4 digits). */
export const fetchCheckoutSession = (sessionId: string) =>
  call<StripeCheckoutSession>("GET", `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent&expand[]=payment_intent.latest_charge`);

export const fetchPaymentIntent = (id: string) => call<StripePaymentIntent>("GET", `/v1/payment_intents/${encodeURIComponent(id)}`);

export const capturePaymentIntent = (id: string, amount: number) =>
  call<StripePaymentIntent>("POST", `/v1/payment_intents/${encodeURIComponent(id)}/capture`, { amount_to_capture: amount }, `capture-${id}-${amount}`);

export interface StripeRefund {
  id: string;
  payment_intent: string | null;
  amount: number;
  currency: string;
  status: "pending" | "requires_action" | "succeeded" | "failed" | "canceled";
  metadata?: Record<string, string>;
}

/** A payment's refunds so far (to avoid sending one twice). */
export const listRefunds = async (paymentIntentId: string) =>
  (await call<{ data: StripeRefund[] }>("GET", `/v1/refunds?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=100`)).data ?? [];

/**
 * Refunds part or all of a payment. `metadata.row` tags it with the payments row it belongs to; the
 * idempotency key makes a repeated call within Stripe's 24 hours return the same refund.
 */
export const createRefund = (paymentIntentId: string, amount: number, metadata: Record<string, string> = {}) =>
  call<StripeRefund>("POST", "/v1/refunds", { payment_intent: paymentIntentId, amount, metadata }, metadata.row ? `refund-${metadata.row}` : undefined);

/** "Visa •••• 4242", "Apple Pay (Visa •••• 4242)", "Link", … */
export function stripeMethodLabel(charge: StripeCharge | string | null | undefined): string {
  const d = charge && typeof charge === "object" ? charge.payment_method_details : undefined;
  if (!d) return "Card";
  if (d.type === "card" && d.card) {
    const brand = d.card.brand ? (d.card.brand === "amex" ? "Amex" : d.card.brand[0].toUpperCase() + d.card.brand.slice(1)) : "Card";
    const card = [brand, d.card.last4 ? `•••• ${d.card.last4}` : ""].filter(Boolean).join(" ");
    const wallet = d.card.wallet?.type === "apple_pay" ? "Apple Pay" : d.card.wallet?.type === "google_pay" ? "Google Pay" : d.card.wallet?.type === "link" ? "Link" : null;
    return wallet ? `${wallet} (${card})` : card;
  }
  if (d.type === "link") return "Link";
  return d.type ? d.type[0].toUpperCase() + d.type.slice(1).replace(/_/g, " ") : "Card";
}

/**
 * A webhook's Stripe-Signature header: "t=<unix time>,v1=<hex>[,v1=…]", where v1 is HMAC-SHA256 of
 * "<t>.<raw body>" with the webhook secret. Older than 5 minutes is refused (a replayed request).
 */
export function validStripeWebhook(rawBody: string, header: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!env.stripeWebhookSecret || !header) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > 300) return false;
  const expected = Buffer.from(createHmac("sha256", env.stripeWebhookSecret).update(`${t}.${rawBody}`).digest("hex"), "hex");
  return parts.some(([k, v]) => {
    if (k !== "v1" || !v || !/^[0-9a-f]{64}$/i.test(v)) return false;
    return timingSafeEqual(expected, Buffer.from(v, "hex"));
  });
}

/** Releases a held (authorised, not captured) payment straight away instead of waiting for it to run out. */
export const cancelPaymentIntent = (id: string) => call<StripePaymentIntent>("POST", `/v1/payment_intents/${encodeURIComponent(id)}/cancel`, {}, `cancel-${id}`);
