import "server-only";

/*
 * Server configuration, read from environment variables (.env.local in development, the hosting
 * provider's settings in production). Nothing here is sent to the browser: only NEXT_PUBLIC_* values
 * ever reach client code, and secrets (the database URL, AUTH_SECRET, provider secrets) are never NEXT_PUBLIC.
 */

import type { PaymentProvider } from "@/lib/types";

export type { PaymentProvider };

function paymentProviderFromEnv(): PaymentProvider | null {
  if (process.env.PAYMENTS_DISABLED === "1") return null;
  if (process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PUBLISHABLE_KEY) return "stripe";
  if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) return "razorpay";
  // Test payments: "Pay" succeeds without any money changing hands. Only while no real provider is set,
  // so adding Stripe keys switches it off by itself.
  if (process.env.PAYMENTS_DEMO === "1") return "demo";
  return null;
}

export const env = {
  /** MongoDB connection string. Transactions need a replica set, e.g. mongodb://127.0.0.1:27017/?replicaSet=rs0 */
  mongoUri: process.env.MONGODB_URI ?? "",
  mongoDb: process.env.MONGODB_DB || "teacheron",
  /** Folder for uploaded files (photos, videos, documents). Relative paths are from the project folder. */
  uploadDir: process.env.UPLOAD_DIR || "uploads",
  /**
   * Where uploaded files are kept: "disk" (UPLOAD_DIR, for a VPS) or "mongodb" (GridFS in the same database,
   * for hosts without a lasting disk). Defaults to mongodb on Vercel, disk everywhere else.
   */
  fileStorage: (process.env.FILE_STORAGE === "mongodb" || process.env.FILE_STORAGE === "disk" ? process.env.FILE_STORAGE : process.env.VERCEL ? "mongodb" : "disk") as "disk" | "mongodb",
  /** SECRET — signs short-lived upload and download links. At least 32 random characters. */
  authSecret: process.env.AUTH_SECRET ?? "",
  /** Google / Facebook / Apple sign-in. A provider's button shows only when its settings are filled in. SECRETS: server only. */
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  facebookClientId: process.env.FACEBOOK_CLIENT_ID ?? "",
  facebookClientSecret: process.env.FACEBOOK_CLIENT_SECRET ?? "",
  /** Apple: the Services ID, team id, key id and the .p8 private key (newlines as \n). */
  appleClientId: process.env.APPLE_CLIENT_ID ?? "",
  appleTeamId: process.env.APPLE_TEAM_ID ?? "",
  appleKeyId: process.env.APPLE_KEY_ID ?? "",
  applePrivateKey: (process.env.APPLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n"),
  dbPoolMax: Math.max(1, Number(process.env.DATABASE_POOL_MAX ?? 3) || 3),
  siteUrl: (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/$/, ""),
  cronSecret: process.env.CRON_SECRET ?? "",
  resendKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "",
  /** An SMTP mailbox (e.g. Gmail with an app password). Used instead of Resend when set. */
  smtpHost: process.env.SMTP_HOST ?? "",
  smtpPort: Number(process.env.SMTP_PORT ?? 465) || 465,
  smtpUser: process.env.SMTP_USER ?? "",
  smtpPass: process.env.SMTP_PASS ?? "",
  /** Only changed for local testing; production uses Resend's API. */
  resendUrl: (process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/$/, ""),
  /**
   * Razorpay (card, UPI, netbanking, wallets). The key id is public (Checkout needs it); the key secret and
   * webhook secret never leave the server. Test keys start with rzp_test_, live keys with rzp_live_.
   */
  razorpayKeyId: process.env.RAZORPAY_KEY_ID ?? "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET ?? "",
  razorpayWebhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? "",
  /** Only changed for local testing. */
  razorpayApiUrl: (process.env.RAZORPAY_API_URL || "https://api.razorpay.com").replace(/\/$/, ""),
  razorpayCheckoutUrl: process.env.RAZORPAY_CHECKOUT_URL || "https://checkout.razorpay.com/v1/checkout.js",
  /**
   * Stripe (cards, Apple Pay, Google Pay, Link). The publishable key is public (the payment form needs it);
   * the secret key and webhook secret never leave the server. Test keys start with sk_test_ / pk_test_.
   */
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? "",
  stripePublishableKey: process.env.STRIPE_PUBLISHABLE_KEY ?? "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
  /** Only changed for local testing. */
  stripeApiUrl: (process.env.STRIPE_API_URL || "https://api.stripe.com").replace(/\/$/, ""),
  /**
   * Which service takes card payments: Stripe when its keys are set, otherwise Razorpay when its keys are
   * set, otherwise none (payments are refused). PAYMENTS_DISABLED=1 switches them off without removing the
   * keys (an emergency off switch).
   */
  paymentProvider: paymentProviderFromEnv(),
  paymentsEnabled: paymentProviderFromEnv() !== null,
  /** Optional ClamAV server (clamd) that looks for viruses in uploads (src/server/file-safety.ts). */
  clamavHost: process.env.CLAMAV_HOST ?? "",
  clamavPort: Number(process.env.CLAMAV_PORT ?? 3310) || 3310,
  /** Live classroom media server (LiveKit Cloud or self-hosted). The key and secret never leave the server. */
  livekitKey: process.env.LIVEKIT_API_KEY ?? "",
  livekitSecret: process.env.LIVEKIT_API_SECRET ?? "",
  /** What browsers connect to, e.g. wss://your-project.livekit.cloud */
  livekitWsUrl: (process.env.LIVEKIT_WS_URL ?? "").replace(/\/$/, ""),
  /** What this server calls for admin requests (closing a room). A bare origin; defaults to LIVEKIT_WS_URL as http(s). */
  livekitHostUrl: (process.env.LIVEKIT_HOST_URL ?? "").replace(/\/$/, ""),
  /** Optional: an AI recap of the lesson transcript (Google Gemini). Without it the transcript is kept, unsummarised. */
  geminiKey: process.env.GEMINI_API_KEY ?? "",
  /** Where Gemini is called (tests point it at a local stand-in). */
  geminiUrl: (process.env.GEMINI_API_URL ?? "https://generativelanguage.googleapis.com").replace(/\/$/, ""),
};

/** Whether live video for lessons is connected (all three LiveKit settings present). */
export const liveVideoReady = () => !!(env.livekitKey && env.livekitSecret && env.livekitWsUrl);

export interface BackendStatus {
  database: boolean;
  auth: boolean;
  storage: boolean;
  email: boolean;
  payments: boolean;
  missing: string[];
}

export function backendStatus(): BackendStatus {
  const missing = [!env.mongoUri && "MONGODB_URI", !env.authSecret && "AUTH_SECRET"].filter(Boolean) as string[];
  return {
    // Sign-in and files live in the same database and on this server's disk.
    database: !!env.mongoUri,
    auth: !!env.mongoUri,
    storage: !!env.mongoUri,
    email: !!((env.smtpHost || env.resendKey) && env.emailFrom),
    payments: env.paymentsEnabled,
    missing,
  };
}

export class NotConfiguredError extends Error {
  constructor(what: string) {
    super(`${what} isn't connected yet. Add MONGODB_URI to the environment (see docs/MONGODB_SETUP.md).`);
    this.name = "NotConfiguredError";
  }
}
