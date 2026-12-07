import "server-only";
import { SITE } from "@/lib/site";
import { isCountryCode } from "@/lib/location";
import { isPostalCode, postalError } from "@/lib/postal";
import { db, nowIso, transaction } from "./db";
import { CODE_MINUTES, codesThisHour, consumeCodeForUser, issueCode, MAX_CODE_TRIES } from "./email-codes";
import { escapeHtml, sendEmail } from "./email";
import { authAdmin } from "./auth-client";
import type { AuthClient, AuthIdentity, AuthUser } from "./local-auth";
import { isZone } from "./local-auth";

/*
 * Google / Facebook / Apple sign-in, on top of ./local-auth.ts (which runs the OAuth / OpenID Connect flow
 * with PKCE and state, and reads the providers' tokens). What the site adds:
 *
 *   - A first-time social sign-in creates the account with `needs_role`: it chooses Student, Parent or Tutor
 *     once (completeSignup), and gets no data access before that.
 *   - The sign-in attaches a social sign-in to an existing account with the same verified email. The site then
 *     locks that account (`pending_link`) until the 6-digit code sent to the account's email is entered,
 *     so the owner confirms it before the new sign-in method works. Confirmed methods are remembered in
 *     `trusted_identities`. (An account whose email was never confirmed is handled by local-auth.ts itself:
 *     it removes that account's unconfirmed password and sign-in methods before attaching the new one,
 *     which stops "sign up first with someone else's email" takeovers.)
 *   - A provider that gives no email: the account adds one and confirms it with a code (add_email).
 * Provider secrets live in the server's settings (GOOGLE_CLIENT_ID …); tokens never reach the browser or the logs.
 */

export const PROVIDER_LABEL: Record<string, string> = { google: "Google", facebook: "Facebook", apple: "Apple", azure: "Microsoft" };
export const providerLabel = (p: string) => PROVIDER_LABEL[p] ?? p;

/** The identity's own id (what unlinkIdentity removes by). */
export const identityKey = (i: AuthIdentity) => String(i.identity_id ?? i.id);
const when = (i: AuthIdentity) => Date.parse(i.last_sign_in_at ?? i.updated_at ?? i.created_at ?? "") || 0;
const WRONG = "That code isn't right or has expired. Use the code in the newest email, or ask for a new one.";

/** The social sign-in used just now (the provider asked for, else the most recent social identity). */
export function socialIdentity(au: AuthUser, provider: string | null): AuthIdentity | null {
  const social = (au.identities ?? []).filter((i) => i.provider !== "email" && i.provider !== "phone" && (!provider || i.provider === provider));
  return social.sort((a, b) => when(b) - when(a))[0] ?? null;
}

/** "ab***@gmail.com" */
export const maskEmail = (e: string) => e.replace(/^(.{1,2})[^@]*@/, "$1***@");

async function emailLinkCode(userId: string): Promise<boolean> {
  const u = await (await db()).findOne("users", { id: userId }, { projection: { first_name: 1, email: 1, pending_link: 1 } });
  const pending = u?.pending_link as { provider?: string } | null;
  if (!u?.email || !pending) return false;
  const code = await transaction(async (tx) => ((await codesThisHour(tx, userId, "link_account")) >= 5 ? null : issueCode(tx, userId, "link_account")));
  if (!code) return false;
  const name = providerLabel(String(pending.provider ?? ""));
  const res = await sendEmail({
    to: String(u.email),
    subject: `Confirm signing in to ${SITE.name} with ${name}`,
    text: `Hi ${u.first_name || "there"},\n\nSomeone (hopefully you) just signed in to ${SITE.name} with ${name} using this email address. To connect ${name} to your existing account, enter this code on the sign-in page:\n\n${code}\n\nThe code works once and expires in ${CODE_MINUTES} minutes. If this wasn't you, don't share the code: ${name} won't be connected. Consider changing your password.\n\n— ${SITE.name}`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:520px">
<p>Hi ${escapeHtml(String(u.first_name || "there"))},</p>
<p>Someone (hopefully you) just signed in to ${escapeHtml(SITE.name)} with <b>${escapeHtml(name)}</b> using this email address. To connect ${escapeHtml(name)} to your existing account, enter this code on the sign-in page:</p>
<p style="margin:20px 0 8px;font-family:Consolas,Menlo,monospace;font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p>
<p style="color:#555;font-size:13px">The code works once and expires in ${CODE_MINUTES} minutes. If this wasn't you, don't share the code: ${escapeHtml(name)} won't be connected. Consider changing your password.</p>
<p style="color:#888;font-size:12px">— ${escapeHtml(SITE.name)}</p></div>`,
  });
  if (!res.ok) console.error("[social] couldn't email the link code for account", userId);
  return res.ok;
}

/**
 * Right after a social sign-in. A brand-new account trusts its first sign-in method; a method the sign-in
 * attached to an existing account waits for the email code ("pending"). `connectedBy` is the account that
 * started "Connect" from its own Settings while signed in: that method is trusted straight away.
 */
export async function checkSocialSignIn(au: AuthUser, provider: string | null, connectedBy?: string | null): Promise<"ok" | "pending"> {
  const used = socialIdentity(au, provider);
  if (!used) return "ok";
  const identityId = identityKey(used);
  const d = await db();
  const row = await d.findOne("users", { id: au.id }, { projection: { trusted_identities: 1, pending_link: 1 } });
  if (!row) return "ok";
  const trusted = (row.trusted_identities as string[] | null) ?? [];
  if (trusted.includes(identityId)) return row.pending_link ? "pending" : "ok";
  const others = (au.identities ?? []).filter((i) => identityKey(i) !== identityId);
  if (!others.length || (connectedBy === au.id && !row.pending_link)) {
    await d.updateOne("users", { id: au.id }, { $addToSet: { trusted_identities: identityId } });
    console.info(others.length ? "[social] connected from Settings:" : "[social] new account via", used.provider, au.id);
    return "ok";
  }
  const pending = row.pending_link as { identityId?: string } | null;
  if (pending?.identityId !== identityId) {
    await d.updateOne("users", { id: au.id }, { $set: { pending_link: { provider: used.provider, identityId, at: nowIso() } } });
    await emailLinkCode(au.id);
    console.info("[social]", used.provider, "sign-in attached to existing account", au.id, "; waiting for the email code");
  }
  return "pending";
}

export const resendLinkCode = (userId: string) => emailLinkCode(userId);

/** The owner entered the email code: the new sign-in method is trusted and the account unlocks. */
export async function verifyLinkCode(userId: string, code: string): Promise<{ ok: true; provider: string } | { ok: false; error: string }> {
  const out = await transaction(async (tx): Promise<{ ok: true; provider: string } | { ok: false; error: string }> => {
    // Consuming the code writes it, and the account is written below: two tries at once conflict and one is retried.
    const u = await tx.findOne("users", { id: userId }, { projection: { pending_link: 1 } });
    const pending = u?.pending_link as { provider?: string; identityId?: string } | null;
    if (!pending?.identityId) return { ok: false, error: "There's nothing waiting to be confirmed." };
    const check = await consumeCodeForUser(tx, userId, "link_account", code);
    if (!check.ok) return { ok: false, error: check.reason === "too_many" ? `Too many wrong codes (${MAX_CODE_TRIES}). Ask for a new code.` : WRONG };
    await tx.updateOne("users", { id: userId }, { $set: { pending_link: null }, $addToSet: { trusted_identities: pending.identityId } });
    return { ok: true, provider: String(pending.provider ?? "") };
  });
  if (!out.ok) return out;
  console.info("[social]", out.provider, "connected to account", userId);
  return { ok: true, provider: out.provider };
}

/** "Not me / cancel": the waiting sign-in method is removed again and the browser signed out. */
export async function cancelLink(authClient: AuthClient, userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const d = await db();
  const u = await d.findOne("users", { id: userId }, { projection: { pending_link: 1 } });
  const pending = u?.pending_link as { identityId?: string } | null;
  if (!pending?.identityId) return { ok: true };
  const { data } = await authClient.auth.getUser();
  const identity = data.user?.identities?.find((i) => identityKey(i) === pending.identityId);
  if (identity) {
    const { error } = await authClient.auth.unlinkIdentity(identity);
    if (error) {
      console.error("[social] couldn't remove the waiting sign-in for account", userId, error.message);
      return { ok: false, error: "We couldn't remove that sign-in method. Please try again." };
    }
  }
  await d.updateOne("users", { id: userId }, { $set: { pending_link: null } });
  await d.updateMany("email_codes", { user_id: userId, purpose: "link_account", used_at: null }, { $set: { used_at: nowIso() } });
  console.info("[social] waiting sign-in removed for account", userId);
  return { ok: true };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TAKEN = "That email can't be used here. If it's yours, sign in with it instead.";

/**
 * Sends a code to the address an account wants to use: a social account without an email adds one
 * ("add"), or any account changes its sign-in email ("change"). The address is only used once the code
 * comes back (finishAddEmail), which proves the person can read that inbox.
 */
export async function startAddEmail(userId: string, raw: string, purpose: "add" | "change" = "add"): Promise<{ ok: true } | { ok: false; error: string }> {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 200) return { ok: false, error: "Enter a valid email address." };
  const taken = await (await db()).findOne("users", { email, id: { $ne: userId } }, { projection: { id: 1 } });
  if (taken) return { ok: false, error: TAKEN };
  const code = await transaction(async (tx) => ((await codesThisHour(tx, userId, "add_email")) >= 5 ? null : issueCode(tx, userId, "add_email", undefined, email)));
  if (!code) return { ok: false, error: "Too many codes this hour. Please try again later." };
  const what = purpose === "change" ? `make this the sign-in email of your ${SITE.name} account` : `add this email to your ${SITE.name} account`;
  const ignore = purpose === "change" ? "If you didn't ask for this, ignore this email: nothing changes." : "If you didn't ask for this, ignore this email.";
  const res = await sendEmail({
    to: email,
    subject: `Your ${SITE.name} code: confirm this email`,
    text: `Your code to ${what}: ${code}\n\nIt works once and expires in ${CODE_MINUTES} minutes. ${ignore}\n\n— ${SITE.name}`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a;max-width:520px"><p>Your code to ${escapeHtml(what)}:</p><p style="margin:20px 0 8px;font-family:Consolas,Menlo,monospace;font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p style="color:#555;font-size:13px">It works once and expires in ${CODE_MINUTES} minutes. ${escapeHtml(ignore)}</p><p style="color:#888;font-size:12px">— ${escapeHtml(SITE.name)}</p></div>`,
  });
  return res.ok ? { ok: true } : { ok: false, error: "We couldn't send the email. Please try again later." };
}

/** The code was right: the address becomes the account's (confirmed) email. `previous` is the one it replaced. */
export async function finishAddEmail(userId: string, code: string): Promise<{ ok: true; email: string; previous: string } | { ok: false; error: string }> {
  const check = await transaction((tx) => consumeCodeForUser(tx, userId, "add_email", code));
  if (!check.ok || !check.targetEmail) return { ok: false, error: !check.ok && check.reason === "too_many" ? "Too many wrong codes. Ask for a new code." : WRONG };
  const email = check.targetEmail;
  const d = await db();
  const taken = await d.findOne("users", { email: email.toLowerCase(), id: { $ne: userId } }, { projection: { id: 1 } });
  if (taken) return { ok: false, error: TAKEN };
  const before = await d.findOne("users", { id: userId }, { projection: { email: 1 } });
  const { error } = await authAdmin().auth.admin.updateUserById(userId, { email, email_confirm: true });
  if (error) {
    console.error("[social] couldn't set the added email for account", userId, error.message);
    return { ok: false, error: /already|exists|registered/i.test(error.message) ? TAKEN : "We couldn't save that email. Please try again." };
  }
  // updateUserById also copies it to users.email / users.email_verified (see local-auth.ts).
  return { ok: true, email, previous: String(before?.email ?? "") };
}

export interface SignupChoice {
  role: "student" | "parent" | "tutor";
  ageBand?: "18+" | "13-17" | "under13";
  parentEmail?: string;
  country: string;
  zip?: string;
  timezone?: string;
}

/**
 * A first-time social account chooses its role — once. Same rules as signing up with a password:
 * students say their age (under 13 can't have an account; 13–17 need a parent's approval).
 */
export async function completeSignup(userId: string, c: SignupChoice): Promise<{ ok: true; role: SignupChoice["role"]; teen: boolean } | { ok: false; error: string; deleted?: boolean }> {
  const d = await db();
  const u = await d.findOne("users", { id: userId }, { projection: { needs_role: 1, email: 1 } });
  if (!u) return { ok: false, error: "Account not found." };
  if (!u.needs_role) return { ok: false, error: "Your account is already set up." };
  if (!u.email) return { ok: false, error: "Add your email address first." };
  if (!["student", "parent", "tutor"].includes(c.role)) return { ok: false, error: "Choose Student, Parent or Tutor." };
  if (c.role === "student" && !c.ageBand) return { ok: false, error: "Tell us your age range." };
  if (c.role === "student" && c.ageBand === "under13") {
    // Children under 13 can't have their own account (COPPA): nothing is kept (deleteUser removes the sign-in,
    // the account row and everything that belonged to it).
    await authAdmin().auth.admin.deleteUser(userId).catch(() => {});
    return { ok: false, deleted: true, error: "Students under 13 can't create an account. A parent can sign up and add them as a child." };
  }
  const teen = c.role === "student" && c.ageBand === "13-17";
  const parentEmail = (c.parentEmail ?? "").trim().toLowerCase();
  if (teen && !EMAIL_RE.test(parentEmail)) return { ok: false, error: "Students under 18 need a parent or guardian's email." };
  if (teen && parentEmail === String(u.email).toLowerCase()) return { ok: false, error: "Use your parent or guardian's own email address." };
  if (!isCountryCode(c.country)) return { ok: false, error: "Choose your country." };
  const zip = (c.zip ?? "").trim();
  // Like the email sign-up, no PIN/ZIP is asked here (tutors give it in their setup; students only for in-person lessons).
  if (zip && !isPostalCode(zip, c.country)) return { ok: false, error: postalError(c.country) };
  const timezone = c.timezone && isZone(c.timezone) ? c.timezone : null;
  const done = await d.updateOne(
    "users",
    { id: userId, needs_role: true },
    { $set: { role: c.role, needs_role: false, country: c.country, zip: zip || null, parental_consent: teen ? { parentEmail, status: "pending" } : null, ...(timezone ? { timezone } : {}) } },
  );
  if (!done) return { ok: false, error: "Your account is already set up." };
  console.info("[social] account", userId, "chose role", c.role);
  return { ok: true, role: c.role, teen };
}
