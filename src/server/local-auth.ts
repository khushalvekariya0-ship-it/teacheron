import "server-only";
import { createHash, createHmac, createPrivateKey, randomBytes, scrypt as scryptCb, sign as cryptoSign, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { cookies } from "next/headers";
import QRCode from "qrcode";
import { db, nowIso, transaction, type Tx } from "./db";
import { deleteCascade } from "./cascade";
import { env } from "./env";

/*
 * Sign-in, kept in MongoDB (it replaces Supabase Auth). The shape of the API follows the Supabase client
 * calls the rest of the site was written against (`auth.signInWithPassword`, `auth.mfa.enroll`,
 * `auth.admin.createUser` …), so the routes keep their logic; only the storage underneath changed.
 *
 *   auth_accounts     one per account: the password (scrypt), whether the email is confirmed, sign-up details
 *   auth_identities   Google / Facebook / Apple sign-ins connected to an account
 *   auth_sessions     signed-in browsers: only a SHA-256 of the cookie's random token is stored; `aal`
 *                     is "aal2" once the two-step code was entered in that browser
 *   mfa_factors       authenticator apps (TOTP, RFC 6238)
 *   auth_flows        Google / Facebook / Apple sign-ins in progress (state, PKCE verifier), 10 minutes
 *
 * The account row in `users` is created and kept in step here (it was a database trigger before).
 */

export const SESSION_COOKIE = "tl_session";
const SESSION_DAYS = 30;

/* ─── Types (the fields the site reads, named as Supabase names them) ───────── */

export interface AuthFactor {
  id: string;
  status: "verified" | "unverified";
  factor_type: "totp";
  friendly_name?: string;
  created_at: string;
}

export interface AuthIdentity {
  id: string;
  identity_id: string;
  user_id: string;
  provider: string;
  identity_data?: { email?: string; name?: string; sub?: string };
  created_at?: string;
  last_sign_in_at?: string;
  updated_at?: string;
}

export interface AuthUser {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  user_metadata: Record<string, unknown>;
  factors?: AuthFactor[];
  identities?: AuthIdentity[];
  created_at?: string;
}

export interface AuthError {
  code?: string;
  message: string;
  status?: number;
}

export type Provider = "google" | "facebook" | "apple";

type R<T> = Promise<{ data: T; error: AuthError | null }>;
const err = (code: string, message: string, status = 400): AuthError => ({ code, message, status });

/* ─── Passwords ─────────────────────────────────────────────────────────────── */

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) return false;
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const got = await scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/* ─── Ids and tokens ────────────────────────────────────────────────────────── */

const uuid = () => globalThis.crypto.randomUUID();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (bytes = 32) => randomBytes(bytes).toString("base64url");

/* ─── The account row in `users` (what the database trigger did) ────────────── */

// Any IANA name the runtime accepts, aliases included (its list has "Asia/Calcutta", not "Asia/Kolkata").
export const isZone = (tz: string) => {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

class SignUpRefused extends Error {}

/** Only learner and tutor roles can be chosen at sign-up; staff roles are granted by an administrator. */
async function insertUserRow(tx: Tx, id: string, email: string, confirmed: boolean, meta: Record<string, unknown>) {
  const s = (k: string) => (typeof meta[k] === "string" ? (meta[k] as string) : "");
  let role = s("role");
  const choose = meta.role === undefined || meta.role === null;
  if (!["student", "parent", "tutor"].includes(role)) role = "student";
  const band = s("age_band");
  if (band === "under13") throw new SignUpRefused("Students under 13 can't create an account. A parent can sign up and add them as a child.");
  const parentEmail = s("parent_email").trim().toLowerCase();
  if (role === "student" && band === "13-17" && !EMAIL_RE.test(parentEmail)) throw new SignUpRefused("Students under 18 need a parent or guardian's email.");
  const full = (s("full_name") || s("name")).trim();
  const first = (s("first_name").trim() || full.split(" ")[0] || "").slice(0, 60);
  const last = (s("last_name").trim() || full.split(" ").slice(1).join(" ")).slice(0, 60);
  const tz = s("timezone");
  let cc: string | null = s("country").toUpperCase() || null;
  if (cc && !/^[A-Z]{2}$/.test(cc)) cc = null;
  const zip = /^[A-Za-z0-9][A-Za-z0-9 -]{1,8}[A-Za-z0-9]$/.test(s("zip")) ? s("zip").toUpperCase() : null;
  const row = {
    id, role, first_name: first, last_name: last, email: email.toLowerCase(), phone: null, needs_role: choose, country: cc, city: null, state: null, zip,
    timezone: tz && isZone(tz) ? tz : "America/New_York", created_at: nowIso(), email_verified: confirmed, mfa_enabled: false, tutor_id: null,
    permissions: null, status: "active",
    parental_consent: role === "student" && band === "13-17" ? { parentEmail, status: "pending" } : null,
    last_login_at: null, chat_moderation: null, trusted_identities: [], pending_link: null,
  };
  await tx.updateOne("users", { _id: id }, { $setOnInsert: row }, { upsert: true });
}

/** Keeps users.email / users.email_verified in step with the sign-in (the old update trigger). */
async function syncUserEmail(tx: Tx, userId: string) {
  const acc = await tx.findOne("auth_accounts", { user_id: userId });
  if (!acc) return;
  await tx.updateOne("users", { _id: userId }, { $set: { email: String(acc.email ?? "").toLowerCase(), email_verified: !!acc.email_confirmed_at } });
}

/* ─── Reading an account ────────────────────────────────────────────────────── */

export async function loadAuthUser(userId: string, tx?: Tx): Promise<AuthUser | null> {
  const t = tx ?? (await db());
  const [acc, factors, identities] = await Promise.all([
    t.findOne("auth_accounts", { user_id: userId }),
    t.find("mfa_factors", { user_id: userId }, { sort: { created_at: 1 } }),
    t.find("auth_identities", { user_id: userId }, { sort: { created_at: 1 } }),
  ]);
  if (!acc) return null;
  const ids: AuthIdentity[] = identities.map((i) => ({
    id: String(i.id), identity_id: String(i.id), user_id: userId, provider: String(i.provider),
    identity_data: (i.identity_data as AuthIdentity["identity_data"]) ?? {}, created_at: i.created_at as string, last_sign_in_at: i.last_sign_in_at as string, updated_at: i.updated_at as string,
  }));
  // A password counts as the "email" sign-in method (as Supabase lists it).
  if (acc.password_hash) ids.unshift({ id: `email-${userId}`, identity_id: `email-${userId}`, user_id: userId, provider: "email", identity_data: { email: String(acc.email ?? "") }, created_at: acc.created_at as string });
  return {
    id: userId, email: String(acc.email ?? ""), email_confirmed_at: (acc.email_confirmed_at as string | null) ?? null, user_metadata: (acc.user_metadata as Record<string, unknown>) ?? {},
    created_at: acc.created_at as string,
    factors: factors.map((f) => ({ id: String(f.id), status: f.status as AuthFactor["status"], factor_type: "totp", friendly_name: f.friendly_name as string, created_at: f.created_at as string })),
    identities: ids,
  };
}

export async function accountHasPassword(userId: string): Promise<boolean> {
  const acc = await (await db()).findOne("auth_accounts", { user_id: userId }, { projection: { password_hash: 1 } });
  return !!acc?.password_hash;
}

/** Checks an account's password without signing anyone in. */
export async function passwordIsRight(email: string, password: string): Promise<boolean> {
  const acc = await (await db()).findOne("auth_accounts", { email: email.trim().toLowerCase() });
  const ok = await verifyPassword(password, acc?.password_hash as string | undefined);
  return ok;
}

/* ─── Sessions ──────────────────────────────────────────────────────────────── */

interface SessionDoc {
  id: string;
  user_id: string;
  aal: "aal1" | "aal2";
}

async function cookieStore() {
  return cookies();
}

/** Names the social sign-in this browser started (10 minutes). */
const FLOW_COOKIE = "tl_flow";
/** Cookies go over https only, except on a site run on http://localhost. On Vercel always, even if the address setting is missing. */
const secureCookies = () => env.siteUrl.startsWith("https://") || !!process.env.VERCEL;

async function setSessionCookie(value: string | null) {
  const store = await cookieStore();
  const secure = secureCookies();
  if (!value) store.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: 0 });
  else store.set(SESSION_COOKIE, value, { httpOnly: true, sameSite: "lax", secure, path: "/", maxAge: SESSION_DAYS * 86400 });
}

async function startSession(userId: string, aal: "aal1" | "aal2" = "aal1"): Promise<{ access_token: string }> {
  const t = token();
  const id = uuid();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await (await db()).insertOne("auth_sessions", {
    _id: id, id, user_id: userId, token_hash: sha256(t), aal, created_at: nowIso(), last_seen_at: nowIso(), expires_at: expires.toISOString(), expires_at_date: expires,
  });
  await setSessionCookie(t);
  return { access_token: t };
}

/** Whether this browser sent a sign-in cookie at all (it may still be out of date: see requestSession). */
export async function hasSessionCookie(): Promise<boolean> {
  return !!(await cookieStore()).get(SESSION_COOKIE)?.value;
}

/** This request's session, or null. */
export async function requestSession(): Promise<SessionDoc | null> {
  const raw = (await cookieStore()).get(SESSION_COOKIE)?.value;
  if (!raw || raw.length > 200) return null;
  const s = await (await db()).findOne<SessionDoc & { expires_at: string }>("auth_sessions", { token_hash: sha256(raw) });
  if (!s || s.expires_at <= nowIso()) return null;
  return s;
}

/* ─── TOTP (authenticator apps) ─────────────────────────────────────────────── */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(s: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(c);
    if (i < 0) continue;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
/** The time step a code belongs to (±1 step of 30 s for clock drift), or null. */
function totpStep(secret: string, code: string): number | null {
  const now = Math.floor(Date.now() / 30_000);
  for (const s of [now, now - 1, now + 1]) {
    const want = Buffer.from(totpAt(secret, s));
    const got = Buffer.from(code.padEnd(6).slice(0, 6));
    if (timingSafeEqual(want, got)) return s;
  }
  return null;
}

/* ─── Google / Facebook / Apple ─────────────────────────────────────────────── */

export function configuredProviders(): Provider[] {
  return [
    env.googleClientId && env.googleClientSecret ? ("google" as const) : null,
    env.facebookClientId && env.facebookClientSecret ? ("facebook" as const) : null,
    env.appleClientId && env.appleTeamId && env.appleKeyId && env.applePrivateKey ? ("apple" as const) : null,
  ].filter((p): p is Provider => !!p);
}

const callbackUrl = (origin: string) => `${origin}/auth/callback`;

function appleClientSecret(): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "ES256", kid: env.appleKeyId });
  const body = b64({ iss: env.appleTeamId, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub: env.appleClientId });
  const sig = cryptoSign("sha256", Buffer.from(`${head}.${body}`), { key: createPrivateKey(env.applePrivateKey), dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${sig.toString("base64url")}`;
}

function authorizeUrl(provider: Provider, origin: string, state: string, challenge: string): string {
  const redirect = callbackUrl(origin);
  if (provider === "google") {
    const q = new URLSearchParams({ client_id: env.googleClientId, redirect_uri: redirect, response_type: "code", scope: "openid email profile", state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account" });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
  }
  if (provider === "facebook") {
    const q = new URLSearchParams({ client_id: env.facebookClientId, redirect_uri: redirect, response_type: "code", scope: "email,public_profile", state, code_challenge: challenge, code_challenge_method: "S256" });
    return `https://www.facebook.com/v19.0/dialog/oauth?${q}`;
  }
  const q = new URLSearchParams({ client_id: env.appleClientId, redirect_uri: redirect, response_type: "code", scope: "name email", response_mode: "form_post", state });
  return `https://appleid.apple.com/auth/authorize?${q}`;
}

interface ProviderProfile {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
  firstName: string;
  lastName: string;
}

const jwtPayload = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;

async function fetchProfile(provider: Provider, code: string, verifier: string, origin: string, appleUser?: string | null): Promise<ProviderProfile> {
  const redirect = callbackUrl(origin);
  if (provider === "google") {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.googleClientId, client_secret: env.googleClientSecret, redirect_uri: redirect, grant_type: "authorization_code", code_verifier: verifier }),
    });
    const tok = (await res.json()) as { id_token?: string; error?: string };
    if (!res.ok || !tok.id_token) throw new Error(`google token: ${tok.error ?? res.status}`);
    // Received straight from Google's token endpoint over TLS, so its claims can be read directly.
    const p = jwtPayload(tok.id_token);
    if (p.aud !== env.googleClientId) throw new Error("google token: wrong audience");
    return { sub: String(p.sub), email: (p.email as string) ?? null, emailVerified: p.email_verified === true, name: String(p.name ?? ""), firstName: String(p.given_name ?? ""), lastName: String(p.family_name ?? "") };
  }
  if (provider === "facebook") {
    const q = new URLSearchParams({ client_id: env.facebookClientId, client_secret: env.facebookClientSecret, redirect_uri: redirect, code, code_verifier: verifier });
    const res = await fetch(`https://graph.facebook.com/v19.0/oauth/access_token?${q}`);
    const tok = (await res.json()) as { access_token?: string; error?: { message?: string } };
    if (!res.ok || !tok.access_token) throw new Error(`facebook token: ${tok.error?.message ?? res.status}`);
    const me = (await (await fetch(`https://graph.facebook.com/v19.0/me?fields=id,name,email,first_name,last_name&access_token=${encodeURIComponent(tok.access_token)}`)).json()) as Record<string, string>;
    if (!me.id) throw new Error("facebook profile: no id");
    // Facebook only returns an email the person has confirmed with Facebook.
    return { sub: me.id, email: me.email ?? null, emailVerified: !!me.email, name: me.name ?? "", firstName: me.first_name ?? "", lastName: me.last_name ?? "" };
  }
  const res = await fetch("https://appleid.apple.com/auth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: env.appleClientId, client_secret: appleClientSecret(), redirect_uri: redirect, grant_type: "authorization_code" }),
  });
  const tok = (await res.json()) as { id_token?: string; error?: string };
  if (!res.ok || !tok.id_token) throw new Error(`apple token: ${tok.error ?? res.status}`);
  const p = jwtPayload(tok.id_token);
  if (p.aud !== env.appleClientId) throw new Error("apple token: wrong audience");
  // Apple sends the name only the first time, in the form post.
  let first = "", last = "";
  try {
    const u = appleUser ? (JSON.parse(appleUser) as { name?: { firstName?: string; lastName?: string } }) : null;
    first = u?.name?.firstName ?? "";
    last = u?.name?.lastName ?? "";
  } catch {
    /* no name */
  }
  return { sub: String(p.sub), email: (p.email as string) ?? null, emailVerified: p.email_verified === true || p.email_verified === "true", name: `${first} ${last}`.trim(), firstName: first, lastName: last };
}

/* ─── Account changes shared by the request client and the admin client ─────── */

async function createAccount(email: string, password: string | null, confirmed: boolean, meta: Record<string, unknown>): Promise<{ user: AuthUser | null; error: AuthError | null }> {
  const lower = email.trim().toLowerCase();
  const d = await db();
  if (lower && ((await d.findOne("auth_accounts", { email: lower })) || (await d.findOne("users", { email: lower })))) return { user: null, error: err("email_exists", "A user with this email address has already been registered", 422) };
  const id = uuid();
  const hash = password ? await hashPassword(password) : null;
  try {
    await transaction(async (tx) => {
      await tx.insertOne("auth_accounts", {
        _id: id, user_id: id, email: lower, password_hash: hash, email_confirmed_at: confirmed ? nowIso() : null, user_metadata: meta, created_at: nowIso(), updated_at: nowIso(),
      });
      await insertUserRow(tx, id, lower, confirmed, meta);
    });
  } catch (e) {
    if (e instanceof SignUpRefused) return { user: null, error: err("signup_refused", e.message, 400) };
    if ((e as { code?: number }).code === 11000) return { user: null, error: err("email_exists", "A user with this email address has already been registered", 422) };
    throw e;
  }
  return { user: await loadAuthUser(id), error: null };
}

async function removeAccount(userId: string) {
  await transaction(async (tx) => {
    // The account row and everything that belonged to it (the old "on delete cascade" foreign keys).
    await deleteCascade(tx, "users", { id: userId });
    await tx.deleteMany("auth_accounts", { user_id: userId });
    await tx.deleteMany("auth_identities", { user_id: userId });
    await tx.deleteMany("auth_sessions", { user_id: userId });
    await tx.deleteMany("mfa_factors", { user_id: userId });
  });
}

/**
 * Someone signs up with an address whose earlier sign-up was never confirmed: the old one is removed with its
 * password, codes and answers, so only the newest sign-up can be confirmed. An account that was ever used stays.
 */
export async function removeUnconfirmedAccount(email: string): Promise<boolean> {
  const d = await db();
  const lower = email.trim().toLowerCase();
  const acc = await d.findOne("auth_accounts", { email: lower }, { projection: { user_id: 1, email_confirmed_at: 1 } });
  if (!acc || acc.email_confirmed_at) return false;
  const user = await d.findOne("users", { id: String(acc.user_id) }, { projection: { last_login_at: 1, email_verified: 1, status: 1, role: 1 } });
  if (user && (user.last_login_at || user.email_verified || user.status === "suspended" || user.role === "admin" || user.role === "support")) return false;
  await removeAccount(String(acc.user_id));
  return true;
}

/** Signs an account out on every browser and device (a suspended account, for example). */
export async function endAllSessions(userId: string): Promise<void> {
  await (await db()).deleteMany("auth_sessions", { user_id: userId });
}

/* ─── The request client: this browser's sign-in ────────────────────────────── */

export function authForRequestClient() {
  const auth = {
    async getUser(): R<{ user: AuthUser | null }> {
      const s = await requestSession();
      if (!s) return { data: { user: null }, error: err("no_session", "Auth session missing!", 401) };
      const user = await loadAuthUser(s.user_id);
      if (!user) return { data: { user: null }, error: err("user_not_found", "User not found", 401) };
      return { data: { user }, error: null };
    },

    /** "aal1" after the password, "aal2" after the two-step code; null when signed out. */
    async aal(): Promise<"aal1" | "aal2" | null> {
      return (await requestSession())?.aal ?? null;
    },

    async signInWithPassword(input: { email: string; password: string }): R<{ user: AuthUser | null; session: { access_token: string } | null }> {
      const d = await db();
      const acc = await d.findOne("auth_accounts", { email: input.email.trim().toLowerCase() });
      if (!acc || !(await verifyPassword(input.password, acc.password_hash as string | undefined))) return { data: { user: null, session: null }, error: err("invalid_credentials", "Invalid login credentials", 400) };
      if (!acc.email_confirmed_at) return { data: { user: null, session: null }, error: err("email_not_confirmed", "Email not confirmed", 400) };
      const session = await startSession(String(acc.user_id));
      return { data: { user: await loadAuthUser(String(acc.user_id)), session }, error: null };
    },

    async signOut(opts: { scope?: "local" | "global" | "others" } = {}): Promise<{ error: AuthError | null }> {
      const s = await requestSession();
      const d = await db();
      if (s) {
        const scope = opts.scope ?? "global";
        if (scope === "local") await d.deleteOne("auth_sessions", { id: s.id });
        else if (scope === "global") await d.deleteMany("auth_sessions", { user_id: s.user_id });
        else await d.deleteMany("auth_sessions", { user_id: s.user_id, id: { $ne: s.id } });
      }
      if (opts.scope !== "others") await setSessionCookie(null);
      return { error: null };
    },

    /**
     * A new account. Used when the site can't send its own email: the account is confirmed straight away and
     * signed in (as Supabase does with "Confirm email" switched off).
     */
    async signUp(input: { email: string; password: string; options?: { data?: Record<string, unknown> } }): R<{ user: AuthUser | null; session: { access_token: string } | null }> {
      const created = await createAccount(input.email, input.password, true, input.options?.data ?? {});
      if (created.error || !created.user) {
        const e = created.error?.code === "email_exists" ? err("user_already_exists", "User already registered", 422) : (created.error ?? err("unexpected", "Sign-up failed", 500));
        return { data: { user: null, session: null }, error: e };
      }
      const session = await startSession(created.user.id);
      return { data: { user: created.user, session }, error: null };
    },

    async updateUser(input: { password?: string }): R<{ user: AuthUser | null }> {
      const s = await requestSession();
      if (!s) return { data: { user: null }, error: err("no_session", "Auth session missing!", 401) };
      if (input.password) {
        const d = await db();
        const acc = await d.findOne("auth_accounts", { user_id: s.user_id });
        if (await verifyPassword(input.password, acc?.password_hash as string | undefined)) return { data: { user: null }, error: err("same_password", "New password should be different from the old password.", 422) };
        await d.updateOne("auth_accounts", { user_id: s.user_id }, { $set: { password_hash: await hashPassword(input.password), updated_at: nowIso() } });
      }
      return { data: { user: await loadAuthUser(s.user_id) }, error: null };
    },

    async unlinkIdentity(identity: { id?: string; identity_id?: string }): Promise<{ error: AuthError | null }> {
      const s = await requestSession();
      if (!s) return { error: err("no_session", "Auth session missing!", 401) };
      const user = await loadAuthUser(s.user_id);
      if ((user?.identities?.length ?? 0) < 2) return { error: err("single_identity_not_deletable", "User must have at least 1 identity after unlinking", 422) };
      const id = String(identity.identity_id ?? identity.id);
      const n = await (await db()).deleteOne("auth_identities", { id, user_id: s.user_id });
      return { error: n ? null : err("identity_not_found", "Identity doesn't exist", 404) };
    },

    /** Sign-up confirmation emails are sent by the site itself (email-verification.ts); nothing to do here. */
    async resend(_input: unknown): Promise<{ error: AuthError | null }> {
      void _input;
      return { error: null };
    },

    async signInWithOAuth(input: { provider: Provider; options: { redirectTo: string } }): R<{ url: string | null }> {
      return startFlow(input.provider, input.options.redirectTo, null);
    },

    async linkIdentity(input: { provider: Provider; options: { redirectTo: string } }): R<{ url: string | null }> {
      const s = await requestSession();
      if (!s) return { data: { url: null }, error: err("no_session", "Auth session missing!", 401) };
      return startFlow(input.provider, input.options.redirectTo, s.user_id);
    },

    /** The provider sent the browser back with `code` and `state`: finish the sign-in and start a session. */
    async exchangeCodeForSession(
      code: string,
      state: string | null,
      appleUser?: string | null,
    ): R<{ user: AuthUser | null; session: { access_token: string } | null; redirectTo: string | null; provider: Provider | null; linkedTo: string | null }> {
      const none = { user: null, session: null, redirectTo: null, provider: null, linkedTo: null };
      if (!state) return { data: none, error: err("bad_oauth_state", "OAuth state missing", 400) };
      const d = await db();
      const flow = await d.findOneAndDelete<{ provider: Provider; verifier: string; redirect_to: string; link_user_id: string | null; origin: string; expires_at: string }>("auth_flows", { _id: state });
      const store = await cookieStore();
      const startedHere = store.get(FLOW_COOKIE)?.value === state;
      store.delete({ name: FLOW_COOKIE, path: "/auth/callback" });
      if (!flow || flow.expires_at <= nowIso()) return { data: none, error: err("flow_state_expired", "OAuth state has expired", 400) };
      // Only the browser that started a sign-in can finish it: a link to someone else's sign-in is refused.
      if (!startedHere) return { data: none, error: err("flow_other_browser", "This sign-in was started in another browser", 400) };
      if (flow.link_user_id) {
        // Connecting a sign-in: still the same account. Apple answers with a post from its own site, which
        // doesn't carry the sign-in cookie, so there the check above is the one that counts.
        const s = await requestSession();
        if (s ? s.user_id !== flow.link_user_id : flow.provider !== "apple") return { data: none, error: err("flow_other_account", "Signed in to a different account", 400) };
      }
      let profile: ProviderProfile;
      try {
        profile = await fetchProfile(flow.provider, code, flow.verifier, flow.origin, appleUser);
      } catch (e) {
        console.error("[auth] provider sign-in failed:", (e as Error).message);
        return { data: none, error: err("bad_code_verifier", "The sign-in couldn't be completed", 400) };
      }
      const userId = await resolveIdentity(flow.provider, profile, flow.link_user_id);
      if (typeof userId !== "string") return { data: none, error: userId };
      const session = await startSession(userId);
      return { data: { user: await loadAuthUser(userId), session, redirectTo: flow.redirect_to, provider: flow.provider, linkedTo: flow.link_user_id }, error: null };
    },

    /** Supabase's emailed confirmation links (token_hash) don't exist any more: the site uses 6-digit codes. */
    async verifyOtp(_input: unknown): R<{ user: AuthUser | null }> {
      void _input;
      return { data: { user: null }, error: err("otp_expired", "Email link is invalid or has expired", 403) };
    },

    mfa: {
      async enroll(input: { factorType: "totp"; friendlyName?: string; issuer?: string }): R<{ id: string; type: "totp"; totp: { qr_code: string; secret: string; uri: string } } | null> {
        const s = await requestSession();
        if (!s) return { data: null, error: err("no_session", "Auth session missing!", 401) };
        const user = await loadAuthUser(s.user_id);
        const secret = base32(randomBytes(20));
        const id = uuid();
        await (await db()).insertOne("mfa_factors", { _id: id, id, user_id: s.user_id, secret, status: "unverified", friendly_name: input.friendlyName ?? "", created_at: nowIso(), last_step: null });
        const issuer = input.issuer ?? "TutorLink";
        const uri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(user?.email || s.user_id)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
        const qr = await QRCode.toDataURL(uri, { margin: 0, width: 240 });
        return { data: { id, type: "totp", totp: { qr_code: qr, secret, uri } }, error: null };
      },

      /** Checks the app's code; on success the factor is verified and this browser's session reaches aal2. */
      async challengeAndVerify(input: { factorId: string; code: string }): Promise<{ data: null; error: AuthError | null }> {
        const s = await requestSession();
        if (!s) return { data: null, error: err("no_session", "Auth session missing!", 401) };
        const d = await db();
        const f = await d.findOne<{ secret: string; last_step: number | null }>("mfa_factors", { id: input.factorId, user_id: s.user_id });
        if (!f) return { data: null, error: err("mfa_factor_not_found", "Factor not found", 404) };
        const step = totpStep(f.secret, input.code);
        // A code works once (a code seen by someone looking over a shoulder can't be used again).
        if (step === null || (f.last_step !== null && step <= f.last_step)) return { data: null, error: err("mfa_verification_failed", "Invalid TOTP code entered", 422) };
        const used = await d.updateOne("mfa_factors", { id: input.factorId, $or: [{ last_step: null }, { last_step: { $lt: step } }] }, { $set: { last_step: step, status: "verified" } });
        if (!used) return { data: null, error: err("mfa_verification_failed", "Invalid TOTP code entered", 422) };
        await d.updateOne("auth_sessions", { id: s.id }, { $set: { aal: "aal2" } });
        return { data: null, error: null };
      },

      async unenroll(input: { factorId: string }): Promise<{ error: AuthError | null }> {
        const s = await requestSession();
        if (!s) return { error: err("no_session", "Auth session missing!", 401) };
        await (await db()).deleteOne("mfa_factors", { id: input.factorId, user_id: s.user_id });
        return { error: null };
      },
    },
  };
  return { auth };
}

/* ─── Provider sign-in helpers ──────────────────────────────────────────────── */

async function startFlow(provider: Provider, redirectTo: string, linkUserId: string | null): R<{ url: string | null }> {
  if (!configuredProviders().includes(provider)) return { data: { url: null }, error: err("provider_disabled", "Unsupported provider: provider is not enabled", 400) };
  const origin = new URL(redirectTo).origin;
  const state = token(24);
  const verifier = token(48);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const expires = new Date(Date.now() + 10 * 60_000);
  await (await db()).insertOne("auth_flows", {
    _id: state, provider, verifier, redirect_to: redirectTo, link_user_id: linkUserId, origin, created_at: nowIso(), expires_at: expires.toISOString(), expires_at_date: expires,
  });
  // Apple posts its answer from its own site, which only a SameSite=None cookie (https) comes along with.
  const secure = secureCookies();
  (await cookieStore()).set(FLOW_COOKIE, state, { httpOnly: true, sameSite: provider === "apple" && secure ? "none" : "lax", secure, path: "/auth/callback", maxAge: 600 });
  return { data: { url: authorizeUrl(provider, origin, state, challenge) }, error: null };
}

/**
 * Which account a provider sign-in belongs to, as Supabase decides it:
 *   - an identity seen before signs in to its account;
 *   - "Connect" from Settings attaches it to the signed-in account;
 *   - an account with the same confirmed email gets it attached (the site then asks the owner for an email code);
 *     an account with the same, never-confirmed email loses its password and other sign-ins first, so nobody
 *     can sign up with someone else's address and wait for them;
 *   - otherwise a new account is made, which chooses its role next.
 */
async function resolveIdentity(provider: Provider, p: ProviderProfile, linkUserId: string | null): Promise<string | AuthError> {
  const d = await db();
  const now = nowIso();
  const known = await d.findOne("auth_identities", { provider, provider_user_id: p.sub });
  if (known) {
    if (linkUserId && known.user_id !== linkUserId) return err("identity_already_exists", "Identity is already linked to another user", 422);
    await d.updateOne("auth_identities", { id: known.id }, { $set: { last_sign_in_at: now, updated_at: now, ...(p.email ? { "identity_data.email": p.email } : {}) } });
    return String(known.user_id);
  }
  const identity = (userId: string) => {
    const id = uuid();
    return { _id: id, id, user_id: userId, provider, provider_user_id: p.sub, identity_data: { email: p.email ?? undefined, name: p.name, sub: p.sub }, created_at: now, last_sign_in_at: now, updated_at: now };
  };
  if (linkUserId) {
    await d.insertOne("auth_identities", identity(linkUserId));
    return linkUserId;
  }
  const email = p.email && p.emailVerified ? p.email.toLowerCase() : null;
  if (email) {
    const acc = await d.findOne("auth_accounts", { email });
    if (acc) {
      const userId = String(acc.user_id);
      if (!acc.email_confirmed_at) {
        await d.updateOne("auth_accounts", { user_id: userId }, { $set: { password_hash: null, email_confirmed_at: now, updated_at: now } });
        await d.deleteMany("auth_identities", { user_id: userId });
        await d.deleteMany("auth_sessions", { user_id: userId });
        await syncUserEmail(d, userId);
      }
      await d.insertOne("auth_identities", identity(userId));
      return userId;
    }
  }
  const created = await createAccount(email ?? "", null, !!email, { full_name: p.name, first_name: p.firstName, last_name: p.lastName });
  if (created.error || !created.user) return created.error ?? err("unexpected", "Database error saving new user", 500);
  await d.insertOne("auth_identities", identity(created.user.id));
  return created.user.id;
}

/* ─── The admin client: server-side account management ─────────────────────── */

export function authAdminClient() {
  return {
    auth: {
      admin: {
        async createUser(input: { email: string; password?: string; email_confirm?: boolean; user_metadata?: Record<string, unknown> }): R<{ user: AuthUser | null }> {
          const r = await createAccount(input.email, input.password ?? null, !!input.email_confirm, input.user_metadata ?? {});
          return { data: { user: r.user }, error: r.error };
        },

        async deleteUser(userId: string): Promise<{ data: null; error: AuthError | null }> {
          await removeAccount(userId);
          return { data: null, error: null };
        },

        async updateUserById(userId: string, input: { password?: string; email?: string; email_confirm?: boolean }): R<{ user: AuthUser | null }> {
          const d = await db();
          const acc = await d.findOne("auth_accounts", { user_id: userId });
          if (!acc) return { data: { user: null }, error: err("user_not_found", "User not found", 404) };
          const set: Record<string, unknown> = { updated_at: nowIso() };
          if (input.email !== undefined) {
            const email = input.email.trim().toLowerCase();
            const taken = await d.findOne("auth_accounts", { email, user_id: { $ne: userId } });
            if (taken) return { data: { user: null }, error: err("email_exists", "A user with this email address has already been registered", 422) };
            set.email = email;
          }
          if (input.password) set.password_hash = await hashPassword(input.password);
          if (input.email_confirm) set.email_confirmed_at = acc.email_confirmed_at && input.email === undefined ? acc.email_confirmed_at : nowIso();
          await d.updateOne("auth_accounts", { user_id: userId }, { $set: set });
          await syncUserEmail(d, userId);
          return { data: { user: await loadAuthUser(userId) }, error: null };
        },

        mfa: {
          async listFactors(input: { userId: string }): R<{ factors: AuthFactor[] }> {
            const user = await loadAuthUser(input.userId);
            return { data: { factors: user?.factors ?? [] }, error: null };
          },
          async deleteFactor(input: { id: string; userId: string }): Promise<{ data: null; error: AuthError | null }> {
            const d = await db();
            await d.deleteOne("mfa_factors", { id: input.id, user_id: input.userId });
            // Sessions that passed the code drop back: they had it only because of this app.
            await d.updateMany("auth_sessions", { user_id: input.userId }, { $set: { aal: "aal1" } });
            return { data: null, error: null };
          },
        },
      },
    },
  };
}

export type AuthClient = ReturnType<typeof authForRequestClient>;
