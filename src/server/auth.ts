import "server-only";
import type { User } from "@/lib/types";
import { db, nowIso } from "./db";
import { configuredProviders, type AuthUser } from "./local-auth";
import { env } from "./env";
import { after } from "next/server";
import { emailNotifications } from "./notify-email";
import { accountById } from "./session";

/** Where emailed links (confirmation, password reset, consent) should point. */
export function siteOrigin(request: Request): string {
  return env.siteUrl || new URL(request.url).origin;
}

/** Only same-site paths are followed after sign-in ("/dashboard", not "https://…" or "//…"). */
export function safePath(raw: unknown, fallback = "/dashboard"): string {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v.startsWith("/")) return fallback;
  try {
    // Read the way a browser reads it: "//", "/\\" or a hidden tab after the slash would lead to another site.
    const u = new URL(v, "https://same.invalid");
    return u.origin === "https://same.invalid" ? `${u.pathname}${u.search}${u.hash}` : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The account row for a sign-in. It is created with the sign-in (local-auth.ts); this covers a sign-in
 * whose row is missing (same rules: only learner and tutor roles can be self-assigned).
 */
export async function ensureAccount(au: AuthUser): Promise<User | null> {
  const existing = await accountById(au.id);
  if (existing) return existing;
  const meta = (au.user_metadata ?? {}) as Record<string, unknown>;
  const role = ["student", "parent", "tutor"].includes(String(meta.role)) ? String(meta.role) : "student";
  // A social sign-in brings no role: the person chooses one before using the account.
  const needsRole = meta.role === undefined || meta.role === null;
  const full = String(meta.full_name ?? meta.name ?? "").trim();
  const first = String(meta.first_name ?? full.split(" ")[0] ?? "").slice(0, 60);
  const last = String(meta.last_name ?? full.split(" ").slice(1).join(" ") ?? "").slice(0, 60);
  const row = {
    id: au.id, role, first_name: first, last_name: last, email: (au.email ?? "").toLowerCase(), email_verified: !!au.email_confirmed_at, needs_role: needsRole,
    timezone: "America/New_York", created_at: nowIso(), status: "active", mfa_enabled: false, tutor_id: null, trusted_identities: [], pending_link: null,
  };
  await (await db()).updateOne("users", { _id: au.id }, { $setOnInsert: row }, { upsert: true });
  return accountById(au.id);
}

export function deviceLabel(request: Request): string {
  const ua = request.headers.get("user-agent") ?? "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export async function recordLogin(userId: string, success: boolean, request: Request) {
  const id = `le_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const d = await db();
  await d.insertOne("login_events", { _id: id, id, user_id: userId, device: deviceLabel(request), success, at: nowIso() });
  if (success) await d.updateOne("users", { id: userId }, { $set: { last_login_at: nowIso() } });
}

export async function recordFailedLogin(email: string, request: Request) {
  const u = await (await db()).findOne("users", { email: email.toLowerCase() }, { projection: { id: 1 } });
  if (u) await recordLogin(String(u.id), false, request);
}

/** Sign-in providers whose settings are filled in (GOOGLE_CLIENT_ID …, see .env.example). */
export async function enabledProviders(): Promise<string[]> {
  return env.mongoUri ? configuredProviders() : [];
}

const rid = (prefix: string) => `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

/** An audit-log entry for account-security events handled outside the domain actions. */
export async function auditDirect(actorId: string, action: string, targetType: string, targetId: string, meta?: Record<string, unknown>) {
  const id = rid("aud");
  await (await db()).insertOne("audit_logs", { _id: id, id, actor_id: actorId, action, target_type: targetType, target_id: targetId, meta: meta ?? null, created_at: nowIso() });
}

/** A security notice (in-app and by email), for account events handled outside the domain actions. Route handlers only. */
export async function notifyDirect(userId: string, n: { title: string; body: string; href?: string }, origin?: string) {
  const id = rid("ntf");
  await (await db()).insertOne("notifications", { _id: id, id, user_id: userId, type: "security", title: n.title, body: n.body, href: n.href ?? null, created_at: nowIso(), read: false });
  after(() => emailNotifications([{ id, userId, type: "security", title: n.title, body: n.body, href: n.href, createdAt: new Date().toISOString(), read: false }], origin));
}

export async function setMfaFlag(userId: string, on: boolean) {
  await (await db()).updateOne("users", { id: userId, mfa_enabled: { $ne: on } }, { $set: { mfa_enabled: on } });
}
