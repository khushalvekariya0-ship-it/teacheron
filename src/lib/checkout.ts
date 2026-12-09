/*
 * The payment window in the browser: Stripe's embedded Checkout or Razorpay Checkout, whichever the server
 * chose. The server makes the order (exact amount, see src/server/checkout.ts); this only opens the
 * provider's own payment form for it and hands back what it returns, which the server then checks with the
 * provider. No card or UPI details ever touch TutorLink.
 */

export type CheckoutKind = "booking" | "booking_retry" | "study_credits" | "lead_credits" | "plan";

export interface CheckoutOrder {
  provider: "stripe" | "razorpay" | "demo";
  orderId: string;
  /** Razorpay's key id, or Stripe's publishable key. */
  keyId: string;
  /** Stripe only: the Checkout Session's client secret. */
  clientSecret?: string;
  amount: number;
  currency: string;
  description: string;
  checkoutUrl: string;
  name: string;
  email: string;
  method?: "upi" | "card";
}

interface RazorpayResponse {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}
interface RazorpayInstance {
  open(): void;
  on(event: "payment.failed", cb: (r: { error?: { description?: string } }) => void): void;
}
interface StripeEmbeddedCheckout {
  mount(el: HTMLElement): void;
  destroy(): void;
}
interface StripeInstance {
  initEmbeddedCheckout(options: { fetchClientSecret: () => Promise<string>; onComplete?: () => void }): Promise<StripeEmbeddedCheckout>;
}
declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => RazorpayInstance;
    Stripe?: (publishableKey: string) => StripeInstance;
  }
}

const loading = new Map<string, Promise<void>>();

/*
 * Whether the payment window is open. It sits on top of the page, outside any of the site's dialogs or
 * drawers, so while it's open those stop trapping clicks and keyboard focus (see Dialog in
 * src/components/ui/Overlay.tsx); otherwise the payment window couldn't be used.
 */
let windowOpen = false;
const listeners = new Set<() => void>();
export const checkoutWindowOpen = () => windowOpen;
export function subscribeCheckoutWindow(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function setWindowOpen(v: boolean) {
  windowOpen = v;
  listeners.forEach((l) => l());
}

/** Loads the provider's script (Razorpay's checkout.js or Stripe.js) once. */
function loadCheckout(url: string, ready: () => boolean): Promise<void> {
  if (ready()) return Promise.resolve();
  const pending = loading.get(url);
  if (pending) return pending;
  const p = new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = url;
    s.async = true;
    s.onload = () => (ready() ? resolve() : reject(new Error("Checkout didn't load")));
    s.onerror = () => {
      loading.delete(url);
      s.remove();
      reject(new Error("Checkout didn't load"));
    };
    document.head.appendChild(s);
  });
  loading.set(url, p);
  return p;
}

/** Stripe: no payment id or signature; the server reads the payment from Stripe. */
export type CheckoutOutcome = { ok: true; paymentId: string; signature: string } | { ok: false; error: string };

const NOT_OPENED = "The payment window couldn't open. Check your connection and try again.";

/** Opens the provider's payment window for an order and waits until it's paid or closed. */
export function openCheckout(order: CheckoutOrder): Promise<CheckoutOutcome> {
  return order.provider === "stripe" ? openStripe(order) : order.provider === "demo" ? openDemo(order) : openRazorpay(order);
}

/** An empty panel over the page, with a close button; removing `root` takes it away again. */
function overlayPanel(label: string): { root: HTMLDivElement; panel: HTMLDivElement; close: HTMLButtonElement } {
  const root = document.createElement("div");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", label);
  root.style.cssText = "position:fixed;inset:0;z-index:2147483000;display:flex;align-items:flex-start;justify-content:center;overflow-y:auto;padding:16px;background:rgba(15,14,12,.6)";
  const panel = document.createElement("div");
  panel.style.cssText = "position:relative;width:100%;max-width:560px;margin:auto 0;border-radius:16px;background:#fff;color:#15140f;padding:44px 8px 8px;box-shadow:0 20px 60px rgba(0,0,0,.35);font-family:inherit";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "✕";
  close.setAttribute("aria-label", "Close the payment window");
  close.style.cssText = "position:absolute;top:8px;right:10px;width:36px;height:36px;border:0;border-radius:999px;background:#f1efe9;color:#15140f;font-size:16px;cursor:pointer";
  panel.append(close);
  root.append(panel);
  return { root, panel, close };
}

/**
 * Test payments (PAYMENTS_DEMO=1 on the server, no Stripe / Razorpay keys): a small box with the amount and a
 * Pay button. Pressing it counts as paid; no money moves. Lets the whole flow be tried before Stripe is set up.
 */
async function openDemo(order: CheckoutOrder): Promise<CheckoutOutcome> {
  const { root, panel, close } = overlayPanel("Test payment");
  let amount: string;
  try {
    amount = new Intl.NumberFormat(undefined, { style: "currency", currency: order.currency }).format(order.amount / 100);
  } catch {
    amount = `${(order.amount / 100).toFixed(2)} ${order.currency}`;
  }
  const body = document.createElement("div");
  body.style.cssText = "padding:4px 20px 20px;text-align:center";
  const badge = document.createElement("p");
  badge.textContent = "TEST PAYMENT · no real money";
  badge.style.cssText = "display:inline-block;margin:0 0 14px;padding:4px 10px;border-radius:999px;background:#fff3cd;color:#7a5200;font-size:12px;font-weight:600;letter-spacing:.03em";
  const what = document.createElement("p");
  what.textContent = order.description;
  what.style.cssText = "margin:0;font-size:15px;color:#55524a";
  const price = document.createElement("p");
  price.textContent = amount;
  price.style.cssText = "margin:6px 0 20px;font-size:32px;font-weight:700";
  const pay = document.createElement("button");
  pay.type = "button";
  pay.textContent = `Pay ${amount}`;
  pay.style.cssText = "width:100%;height:48px;border:0;border-radius:999px;background:#e8552b;color:#fff;font-size:16px;font-weight:600;cursor:pointer";
  const note = document.createElement("p");
  note.textContent = "Payments are in test mode. Pressing Pay completes the payment without charging anything.";
  note.style.cssText = "margin:12px 0 0;font-size:12.5px;color:#7a776f";
  body.append(badge, what, price, pay, note);
  panel.append(body);
  setWindowOpen(true);
  document.body.append(root);
  pay.focus();
  const outcome = await new Promise<CheckoutOutcome>((resolve) => {
    pay.addEventListener("click", () => resolve({ ok: true, paymentId: "", signature: "" }));
    const cancel = () => resolve({ ok: false, error: "Payment cancelled. Nothing was charged." });
    close.addEventListener("click", cancel);
    root.addEventListener("keydown", (e) => e.key === "Escape" && cancel());
  });
  root.remove();
  setWindowOpen(false);
  return outcome;
}

/**
 * Stripe's embedded Checkout, shown in a panel over the page (Stripe draws the form inside it, in its own
 * frame). The panel's close button ends the attempt; Stripe calls onComplete once the payment is done.
 */
async function openStripe(order: CheckoutOrder): Promise<CheckoutOutcome> {
  let checkout: StripeEmbeddedCheckout | null = null;
  const { root, panel, close } = overlayPanel("Pay securely with Stripe");
  try {
    await loadCheckout(order.checkoutUrl, () => !!window.Stripe);
    if (!order.clientSecret) throw new Error("no client secret");
    const secret = order.clientSecret;
    let completed: () => void = () => {};
    const done = new Promise<void>((r) => (completed = r));
    checkout = await window.Stripe!(order.keyId).initEmbeddedCheckout({ fetchClientSecret: async () => secret, onComplete: () => completed() });
    setWindowOpen(true);
    const mountAt = document.createElement("div");
    panel.append(mountAt);
    document.body.append(root);
    checkout.mount(mountAt);
    close.focus();

    const outcome = await new Promise<CheckoutOutcome>((resolve) => {
      done.then(() => resolve({ ok: true, paymentId: "", signature: "" }));
      const cancel = () => resolve({ ok: false, error: "Payment cancelled. Nothing was charged." });
      close.addEventListener("click", cancel);
      root.addEventListener("keydown", (e) => e.key === "Escape" && cancel());
    });
    checkout.destroy();
    root.remove();
    setWindowOpen(false);
    return outcome;
  } catch {
    try {
      checkout?.destroy();
    } catch {
      /* already gone */
    }
    root.remove();
    setWindowOpen(false);
    return { ok: false, error: NOT_OPENED };
  }
}

/** Razorpay's own payment window. */
async function openRazorpay(order: CheckoutOrder): Promise<CheckoutOutcome> {
  try {
    await loadCheckout(order.checkoutUrl, () => !!window.Razorpay);
  } catch {
    return { ok: false, error: NOT_OPENED };
  }
  const Razorpay = window.Razorpay!;
  setWindowOpen(true);
  return new Promise<CheckoutOutcome>((done) => {
    const resolve = (o: CheckoutOutcome) => {
      setWindowOpen(false);
      done(o);
    };
    let lastError: string | null = null;
    const rz = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: "TutorLink",
      description: order.description,
      prefill: { name: order.name, email: order.email, ...(order.method ? { method: order.method } : {}) },
      theme: { color: "#e8552b" },
      handler: (r: RazorpayResponse) => resolve({ ok: true, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature }),
      // A failed try can be retried inside Razorpay's window; closing it ends the attempt.
      modal: { ondismiss: () => resolve({ ok: false, error: lastError ? `${lastError} Nothing was charged.` : "Payment cancelled. Nothing was charged." }) },
    });
    rz.on("payment.failed", (r) => {
      lastError = r?.error?.description ? `${r.error.description.replace(/\.$/, "")}.` : "The payment didn't go through.";
    });
    rz.open();
  });
}

/** "Stripe" / "Razorpay": the service that took a payment, for labels. */
export const paymentProviderName = (provider: "stripe" | "razorpay" | "demo" | null | undefined): string =>
  provider === "stripe" ? "Stripe" : provider === "razorpay" ? "Razorpay" : provider === "demo" ? "Test payment" : "";
