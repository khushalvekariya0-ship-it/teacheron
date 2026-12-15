import { NextResponse, after } from "next/server";
import { z } from "zod";
import { auditDirect, enabledProviders, ensureAccount, notifyDirect, recordFailedLogin, recordLogin, safePath, setMfaFlag, siteOrigin } from "@/server/auth";
import { hasPermission } from "@/lib/permissions";
import { sendConsentRequest } from "@/server/consent";
import { backendStatus } from "@/server/env";
import { clientIp, json, rateLimit, readJson, sameOrigin, serverError, tooMany } from "@/server/http";
import { accountById, authState, currentSession, hasVerifiedFactor } from "@/server/session";
import { cancelLink, completeSignup, finishAddEmail, identityKey, maskEmail, providerLabel, resendLinkCode, startAddEmail, verifyLinkCode } from "@/server/social";
import { clearRecoveryCodes, hasPassword, newRecoveryCodes, passwordMatches, recoveryCodesLeft, sendEmailChangedNotice, signInMethods, spendRecoveryCode } from "@/server/account-security";
import { buildState } from "@/server/snapshot";
import { contactIn, NAME_RULE } from "@/lib/domain/contact";
import { isPostalCode, POSTAL_CODE, postalError } from "@/lib/postal";
import { isCountryCode } from "@/lib/location";
import { db, nowIso } from "@/server/db";
import { removeUnconfirmedAccount, type Provider } from "@/server/local-auth";
import { emailReady } from "@/server/email";
import { cleanCode, isCodeShape } from "@/server/email-codes";
import { sendVerificationCode, verifyEmailCode } from "@/server/email-verification";
import { checkResetToken, exchangeResetCode, finishPasswordReset, RESET_MINUTES, resetOrigin, sendPasswordChangedEmail, startPasswordReset } from "@/server/password-reset";
import { authAdmin, authForRequest } from "@/server/auth-client";
import { alertStaff, shortName } from "@/server/staff-alerts";
import { GRADES } from "@/lib/data/catalog";
import { emptyStudentProfile } from "@/lib/domain/data";

/** Admin → Users: a new account (in-app alert to staff who can see users). */
const newAccountAlert = (id: string, first: unknown, last: unknown, role: string, how: string) =>
  alertStaff("users.read", { title: "New sign-up", body: `${shortName(first, last)} joined as a ${role} (${how}).`, href: `/admin/users?id=${id}` });

/*
 * Sign-in and account security, backed by the site's own sign-in (src/server/local-auth.ts, MongoDB).
 * Passwords are stored only as scrypt hashes; the session is a random token in an HttpOnly cookie, of
 * which the database keeps only a SHA-256.
 *
 *   POST /api/auth/sign-in    { email, password }
 *   POST /api/auth/sign-up    { role, firstName, lastName, email, password, zip?, ageBand?, parentEmail?, next? }
 *                             → creates the account unconfirmed and emails a 6-digit code (verifyBy "code"); without the site's
 *                               own email, the account is confirmed and signed in straight away
 *   POST /api/auth/verify-email { email, code, password } → checks the code, then confirms the email (no sign-in; same answer for every failure)
 *   POST /api/auth/sign-out
 *   POST /api/auth/forgot     { email }                 → emails a 15-minute, single-use reset code + link (same answer for unknown emails)
 *   POST /api/auth/reset-code { email, code }           → swaps the emailed 6-digit code for a link token (same answer for every failure)
 *   POST /api/auth/reset-check { token }                → whether a reset link still works
 *   POST /api/auth/reset      { token, password }       → sets the new password from a reset link
 *   POST /api/auth/password   { current?, next }        → change password while signed in (other devices are signed out);
 *                                                        an account made with Google / Facebook / Apple sets its first one without `current`
 *   POST /api/auth/change-email { email, password? }    → change the sign-in email: password check, then a code to the new address
 *   POST /api/auth/change-email-verify { code }         → the code from the new address; the old address is told
 *   POST /api/auth/unlink     { identityId }            → disconnect Google / Facebook / Apple (only while another way to sign in remains)
 *   POST /api/auth/resend     { email }                 → a new sign-up code for an unconfirmed account
 *   POST /api/auth/consent    → re-send the parental-consent email (13–17 students)
 *   POST /api/auth/mfa-enroll → start two-step login (any account): QR code + secret for an authenticator app
 *   POST /api/auth/mfa-verify { code, factorId? } → finish setup (answers with 10 backup codes, shown once), or enter the code after the password
 *   POST /api/auth/mfa-disable { code } → turn two-step login off
 *   POST /api/auth/mfa-new-codes { code } → new backup codes (the old ones stop working)
 *   POST /api/auth/mfa-recover { code } → lost phone: a backup code instead of the app's code (turns two-step login off)
 *   POST /api/auth/mfa-reset  { userId } → an administrator clears another account's two-step login
 *   GET  /api/auth/providers  → the social sign-ins whose settings are filled in
 *   GET  /api/auth/methods    → this account's ways to sign in, two-step login and backup codes left
 *   GET  /api/auth/oauth?provider=google&next=/dashboard → redirect to the provider
 *   GET  /api/auth/oauth?provider=google&link=1 → connect it to the signed-in account (Settings → Security)
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ op: string }> };

const email = z.string().trim().toLowerCase().email().max(200);
const password = z.string().min(10, "Use at least 10 characters for your password.").max(200);
/** A reset link's token: 32 random bytes, base64url. */
const resetToken = z.string().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/);
const zone = z.string().max(60).optional();

const signUpSchema = z.object({
  role: z.enum(["student", "parent", "tutor"]),
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  email,
  password,
  country: z.string().refine((v) => isCountryCode(v), "Choose your country.").optional(),
  zip: z.union([z.string().trim().regex(POSTAL_CODE), z.literal("")]).optional(),
  ageBand: z.enum(["18+", "13-17", "under13"]).optional(),
  parentEmail: z.union([email, z.literal("")]).optional(),
  /** A parent or tutor confirms being 18 or older. */
  adult: z.boolean().optional(),
  // A student's class or level, and a tutor's years of experience (asked at sign-up, saved for their setup).
  grade: z.string().refine((v) => GRADES.some((g) => g.value === v), "Choose your class or level.").optional(),
  experienceYears: z.number().int().min(0).max(60).optional(),
  timezone: zone,
  next: z.string().max(300).optional(),
});

/**
 * What the short sign-up asks beyond the account: a student's class or level goes into their learning profile and
 * a tutor's years of experience into their profile setup, so neither is asked again. Never fails the sign-up.
 */
async function saveSignUpDetails(userId: string, input: { role: "student" | "parent" | "tutor"; grade?: string; experienceYears?: number }) {
  try {
    if (input.role === "student" && input.grade) {
      const profile = { ...emptyStudentProfile(userId), grade: input.grade, updatedAt: new Date().toISOString() };
      await (await db()).updateOne("student_profiles", { _id: userId }, { $setOnInsert: { user_id: userId, profile, updated_at: nowIso() } }, { upsert: true });
    }
    if (input.role === "tutor" && input.experienceYears !== undefined) {
      await (await db()).updateOne(
        "onboarding_drafts",
        { _id: userId },
        { $setOnInsert: { user_id: userId, step: 0, data: { experienceYears: input.experienceYears }, updated_at: nowIso(), submitted_at: null } },
        { upsert: true },
      );
    }
  } catch (e) {
    console.error("[auth] sign-up details", e);
  }
}

const fail = (error: string, status = 400, extra?: Record<string, unknown>) => json({ ok: false, error, ...extra }, { status });
const isStaffRole = (role: string) => role === "admin" || role === "support";
const SETTINGS_SECURITY = "/dashboard/settings?tab=security";
/** Where an account manages its sign-in (security notices link here). */
const securityHref = (role: string) => (isStaffRole(role) ? "/admin/security" : SETTINGS_SECURITY);
const sixDigits = z.string().trim().regex(/^\d{6}$/);

export async function POST(request: Request, ctx: Ctx) {
  const { op } = await ctx.params;
  if (!sameOrigin(request)) return fail("This request came from another site.", 403);
  const status = backendStatus();
  if (!status.auth || !status.database) return fail("Sign-in isn't connected yet. Set MONGODB_URI (see docs/MONGODB_SETUP.md).", 503, { notConfigured: true });
  const ip = clientIp(request);
  try {
    const authClient = await authForRequest();
    const body = (await readJson<Record<string, unknown>>(request, 20_000)) ?? {};

    switch (op) {
      case "sign-in": {
        const parsed = z.object({ email, password: z.string().min(1).max(200) }).safeParse(body);
        if (!parsed.success) return fail("Enter your email and password.");
        const limit = rateLimit(`signin:${ip}:${parsed.data.email}`, 8, 10 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        // One address trying many accounts, and one account tried from many addresses.
        const perIp = rateLimit(`signin-ip:${ip}`, 50, 10 * 60_000);
        if (!perIp.ok) return tooMany(perIp.retryAfterSec);
        const perAccount = rateLimit(`signin-account:${parsed.data.email}`, 40, 30 * 60_000);
        if (!perAccount.ok) return tooMany(perAccount.retryAfterSec);
        const { data, error } = await authClient.auth.signInWithPassword(parsed.data);
        const confirmFirst = emailReady() ? "Please confirm your email address first: enter the 6-digit code we emailed you." : "Please confirm your email address first — use the link we sent you.";
        if (error || !data.user) {
          if (error?.code === "email_not_confirmed") return fail(confirmFirst, 400, { code: "email_not_confirmed" });
          // The sign-in service busy or unreachable is not a wrong password: say so, and don't count it as a failed sign-in.
          const status = (error as { status?: number } | null)?.status ?? 0;
          if (error && (status === 429 || error.code === "over_request_rate_limit")) return fail("Too many sign-in attempts just now. Please wait a minute and try again.", 429);
          if (error && (status === 0 || status >= 500)) {
            console.error("[auth:sign-in] sign-in service", error.code ?? error.message, status);
            return fail("We couldn't reach the sign-in service. Please try again in a minute.", 503);
          }
          await recordFailedLogin(parsed.data.email, request);
          // Same message for unknown email and wrong password, so accounts can't be discovered.
          return fail("Email or password is incorrect.", 401);
        }
        // The right password isn't enough until the email is confirmed.
        if (!data.user.email_confirmed_at) {
          await authClient.auth.signOut({ scope: "local" }).catch(() => {});
          return fail(confirmFirst, 400, { code: "email_not_confirmed" });
        }
        const user = await ensureAccount(data.user);
        if (!user || user.status === "suspended") {
          await authClient.auth.signOut();
          return fail(user ? "This account is suspended. If you think this is a mistake, you can appeal." : "We couldn't find your account. Contact support for help.", 403);
        }
        const lock = await (await db()).findOne("users", { id: user.id }, { projection: { pending_link: 1 } });
        if (lock?.pending_link) {
          const p = lock.pending_link as { provider?: string };
          return json({ ok: true, linkRequired: { provider: String(p.provider ?? ""), email: maskEmail(user.email) }, user: { firstName: user.firstName, role: user.role } });
        }
        await recordLogin(user.id, true, request);
        const mfa = hasVerifiedFactor(data.user);
        await setMfaFlag(user.id, mfa);
        // With two-step login on, the password alone isn't enough: the session stays limited until the code is entered.
        if (mfa) return json({ ok: true, mfaRequired: true, user: { firstName: user.firstName, role: user.role } });
        return json({ ok: true, user: { firstName: user.firstName, role: user.role }, state: await buildState(user.id) });
      }

      case "mfa-verify": {
        const parsed = z.object({ code: z.string().trim().regex(/^\d{6}$/), factorId: z.string().max(100).optional() }).safeParse(body);
        if (!parsed.success) return fail("Enter the 6-digit code from your authenticator app.");
        const { data: u } = await authClient.auth.getUser();
        if (!u.user) return fail("Please sign in again.", 401);
        const limit = rateLimit(`mfa:${u.user.id}`, 8, 10 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const factors = (u.user.factors ?? []).filter((f) => f.factor_type === "totp");
        const factor = parsed.data.factorId ? factors.find((f) => f.id === parsed.data.factorId) : factors.find((f) => f.status === "verified");
        if (!factor) return fail("Two-step login isn't set up on this account.");
        const enrolling = factor.status !== "verified";
        const { error } = await authClient.auth.mfa.challengeAndVerify({ factorId: factor.id, code: parsed.data.code });
        if (error) return fail("That code isn't right. Check the time on your phone and try the newest code.");
        const user = await accountById(u.user.id);
        if (!user || user.status === "suspended") {
          await authClient.auth.signOut();
          return fail("This account is suspended. If you think this is a mistake, you can appeal.", 403);
        }
        let recoveryCodes: string[] | undefined;
        if (enrolling) {
          await setMfaFlag(user.id, true);
          recoveryCodes = await newRecoveryCodes(user.id);
          await auditDirect(user.id, "security.mfa_on", "user", user.id);
          await notifyDirect(user.id, { title: "Two-step login is on", body: "You'll enter a code from your authenticator app each time you sign in. Keep your backup codes somewhere safe.", href: securityHref(user.role) }, siteOrigin(request));
        }
        return json({ ok: true, user: { firstName: user.firstName, role: user.role }, recoveryCodes, state: await buildState(user.id) });
      }

      case "mfa-enroll": {
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        if (hasVerifiedFactor(session.authUser)) return fail("Two-step login is already on.");
        for (const f of session.authUser.factors ?? []) if (f.status !== "verified") await authClient.auth.mfa.unenroll({ factorId: f.id });
        const { data, error } = await authClient.auth.mfa.enroll({ factorType: "totp", friendlyName: `TutorLink ${Date.now().toString(36)}`, issuer: "TutorLink" });
        if (error || !data || data.type !== "totp") return fail("We couldn't start two-step login. Please try again.");
        return json({ ok: true, factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
      }

      case "mfa-disable": {
        const parsed = z.object({ code: z.string().trim().regex(/^\d{6}$/) }).safeParse(body);
        if (!parsed.success) return fail("Enter the 6-digit code from your authenticator app.");
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        const limit = rateLimit(`mfa:${session.user.id}`, 8, 10 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const factor = (session.authUser.factors ?? []).find((f) => f.status === "verified" && f.factor_type === "totp");
        if (!factor) return fail("Two-step login is already off.");
        const check = await authClient.auth.mfa.challengeAndVerify({ factorId: factor.id, code: parsed.data.code });
        if (check.error) return fail("That code isn't right. Check the time on your phone and try the newest code.");
        const { error } = await authClient.auth.mfa.unenroll({ factorId: factor.id });
        if (error) return fail("We couldn't turn it off. Please try again.");
        await setMfaFlag(session.user.id, false);
        await clearRecoveryCodes(session.user.id);
        await auditDirect(session.user.id, "security.mfa_off", "user", session.user.id);
        await notifyDirect(session.user.id, { title: "Two-step login was turned off", body: isStaffRole(session.user.role) ? "If this wasn't you, change your password and contact an administrator." : "If this wasn't you, change your password straight away and contact us.", href: securityHref(session.user.role) }, siteOrigin(request));
        return json({ ok: true, state: await buildState(session.user.id) });
      }

      case "mfa-new-codes": {
        // New backup codes (confirmed with the app's code); the old ones stop working.
        const parsed = z.object({ code: sixDigits }).safeParse(body);
        if (!parsed.success) return fail("Enter the 6-digit code from your authenticator app.");
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        const limit = rateLimit(`mfa:${session.user.id}`, 8, 10 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const factor = (session.authUser.factors ?? []).find((f) => f.status === "verified" && f.factor_type === "totp");
        if (!factor) return fail("Two-step login is off.");
        const check = await authClient.auth.mfa.challengeAndVerify({ factorId: factor.id, code: parsed.data.code });
        if (check.error) return fail("That code isn't right. Check the time on your phone and try the newest code.");
        const recoveryCodes = await newRecoveryCodes(session.user.id);
        await auditDirect(session.user.id, "security.mfa_new_codes", "user", session.user.id);
        return json({ ok: true, recoveryCodes });
      }

      case "mfa-recover": {
        // Lost phone: after the password, a backup code gets the person in and turns two-step login off,
        // so they can set it up again on a new phone. Each code works once.
        const parsed = z.object({ code: z.string().trim().min(6).max(40) }).safeParse(body);
        if (!parsed.success) return fail("Enter one of your backup codes.");
        const { data: u } = await authClient.auth.getUser();
        if (!u.user) return fail("Please sign in again.", 401);
        if (!hasVerifiedFactor(u.user)) return fail("Two-step login isn't on for this account.");
        const limit = rateLimit(`mfa-recover:${u.user.id}`, 5, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const user = await accountById(u.user.id);
        if (!user || user.status === "suspended") {
          await authClient.auth.signOut();
          return fail("This account is suspended. If you think this is a mistake, you can appeal.", 403);
        }
        const admin = authAdmin();
        const { data: listed, error: listError } = await admin.auth.admin.mfa.listFactors({ userId: user.id });
        if (listError) return fail("We couldn't reach the sign-in service. Please try again.");
        if (!(await spendRecoveryCode(user.id, parsed.data.code))) return fail("That backup code isn't right or was already used.");
        for (const f of listed?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: user.id });
        await clearRecoveryCodes(user.id);
        await setMfaFlag(user.id, false);
        await auditDirect(user.id, "security.mfa_recovered", "user", user.id);
        await notifyDirect(user.id, { title: "Two-step login was turned off with a backup code", body: "Someone (hopefully you) signed in with a backup code. Turn two-step login on again with your new phone. If this wasn't you, change your password straight away.", href: securityHref(user.role) }, siteOrigin(request));
        const { data: still } = await authClient.auth.getUser();
        if (!still.user) return json({ ok: true, signInAgain: true, state: await buildState(null) });
        return json({ ok: true, user: { firstName: user.firstName, role: user.role }, state: await buildState(user.id) });
      }

      case "mfa-reset": {
        const parsed = z.object({ userId: z.string().min(1).max(120) }).safeParse(body);
        if (!parsed.success) return fail("Choose an account.");
        const session = await currentSession();
        if (!session || session.user.role !== "admin" || !hasPermission(session.user, "users.write")) return fail("Only an administrator with users.write can reset two-step login.", 403);
        // Any account: staff, and members who lost their phone and their backup codes (after checking who they are).
        if (parsed.data.userId === session.user.id) return fail("Turn your own two-step login off from Security.");
        const target = await accountById(parsed.data.userId);
        if (!target) return fail("Account not found.", 404);
        const admin = authAdmin();
        const { data, error } = await admin.auth.admin.mfa.listFactors({ userId: target.id });
        if (error) return fail("We couldn't reach the sign-in service. Please try again.");
        for (const f of data?.factors ?? []) await admin.auth.admin.mfa.deleteFactor({ id: f.id, userId: target.id });
        await setMfaFlag(target.id, false);
        await clearRecoveryCodes(target.id);
        await auditDirect(session.user.id, "user.mfa_reset", "user", target.id);
        await notifyDirect(target.id, { title: "Your two-step login was reset", body: isStaffRole(target.role) ? "An administrator removed your authenticator app. Set it up again in Security." : "We removed your authenticator app as you asked. Set two-step login up again in Settings → Security.", href: securityHref(target.role) }, siteOrigin(request));
        return json({ ok: true, state: await buildState(session.user.id) });
      }

      case "sign-up": {
        const limit = rateLimit(`signup:${ip}`, 6, 60 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const parsed = signUpSchema.safeParse(body);
        if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the form and try again.");
        const input = parsed.data;
        if (contactIn(input.firstName, input.lastName).found) return fail(NAME_RULE);
        if (input.role === "student" && !input.ageBand) return fail("Tell us your age range.");
        if (input.role !== "student" && input.adult !== true) return fail("Please confirm that you're 18 or older.");
        if (input.role === "student" && input.ageBand === "under13") return fail("Students under 13 can't create an account. A parent can sign up and add them as a child.");
        const teen = input.role === "student" && input.ageBand === "13-17";
        if (teen && !input.parentEmail) return fail("Students under 18 need a parent or guardian's email.");
        if (teen && input.parentEmail === input.email) return fail("Use your parent or guardian's own email address.");
        if (input.zip && !isPostalCode(input.zip, input.country ?? "US")) return fail(postalError(input.country ?? "US"));
        const origin = siteOrigin(request);
        const meta = {
          role: input.role, first_name: input.firstName, last_name: input.lastName, country: input.country ?? "US", zip: input.zip ?? "", timezone: input.timezone ?? "",
          age_band: input.role === "student" ? input.ageBand : undefined, parent_email: teen ? input.parentEmail : undefined,
        };
        if (emailReady()) {
          // The site confirms the email itself with a 6-digit code: the account is
          // created unconfirmed, and sign-in is refused until the code is entered (verify-email).
          const admin = authAdmin();
          const perEmail = rateLimit(`signup-email:${input.email.toLowerCase()}`, 6, 60 * 60_000);
          if (!perEmail.ok) return tooMany(perEmail.retryAfterSec);
          // An earlier sign-up with this address that was never confirmed makes way for this one (password and answers).
          const replaced = await removeUnconfirmedAccount(input.email);
          const created = await admin.auth.admin.createUser({ email: input.email, password: input.password, email_confirm: false, user_metadata: meta });
          if (created.error || !created.data.user) {
            const err = created.error;
            if (err?.code === "email_exists" || /already (been )?registered|already exists/i.test(err?.message ?? "")) {
              return fail("An account with this email already exists. Try signing in.", 409);
            }
            if (err?.code === "weak_password") return fail("Choose a stronger password — longer is better.");
            console.error("[auth] sign-up failed", err?.code, err?.message);
            return fail("We couldn't create your account. Please try again.");
          }
          await saveSignUpDetails(created.data.user.id, input);
          let consent: { sent: boolean; error?: string } | undefined;
          if (teen) {
            const r = await sendConsentRequest(created.data.user.id, origin);
            consent = r.ok ? { sent: true } : { sent: false, error: r.error };
          }
          after(() => sendVerificationCode(input.email).catch((e) => console.error("[verify] send", e)));
          if (!replaced) after(() => newAccountAlert(created.data.user!.id, input.firstName, input.lastName, input.role, "email"));
          return json({ ok: true, needsConfirmation: true, verifyBy: "code", email: input.email, consent });
        }
        // Without the site's own email, no code can be sent: the account is confirmed and signed in straight away.
        const { data, error } = await authClient.auth.signUp({ email: input.email, password: input.password, options: { data: meta } });
        if (error) {
          if (error.code === "user_already_exists" || /already registered/i.test(error.message)) return fail("An account with this email already exists. Try signing in.", 409);
          if (error.code === "weak_password") return fail("Choose a stronger password — longer is better.");
          console.error("[auth] sign-up failed", error.code, error.message);
          return fail("We couldn't create your account. Please try again.");
        }
        if (!data.user) return fail("We couldn't create your account. Please try again.");
        const newId = data.user.id;
        await saveSignUpDetails(newId, input);
        after(() => newAccountAlert(newId, input.firstName, input.lastName, input.role, "email"));
        let consent: { sent: boolean; error?: string } | undefined;
        if (teen) {
          const r = await sendConsentRequest(data.user.id, origin);
          consent = r.ok ? { sent: true } : { sent: false, error: r.error };
        }
        if (data.session) {
          await recordLogin(data.user.id, true, request);
          return json({ ok: true, needsConfirmation: false, consent, state: await buildState(data.user.id) });
        }
        return json({ ok: true, needsConfirmation: true, verifyBy: "link", email: input.email, consent });
      }

      case "verify-email": {
        const parsed = z.object({ email, code: z.string().max(40).transform(cleanCode), password: z.string().max(200).default("") }).safeParse(body);
        if (!parsed.success || !isCodeShape(parsed.data.code)) return fail("Enter the 6-digit code from the email.");
        if (!parsed.data.password) return fail("Enter the password you chose when you signed up.", 400, { code: "wrong_password" });
        const limit = rateLimit(`verify-email:${ip}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const result = await verifyEmailCode(parsed.data.email, parsed.data.code, parsed.data.password);
        return result.ok ? json({ ok: true }) : fail(result.error, 400, result.code ? { code: result.code } : undefined);
      }

      case "sign-out": {
        await authClient.auth.signOut({ scope: body.scope === "global" ? "global" : "local" });
        return json({ ok: true, state: await buildState(null) });
      }

      case "forgot": {
        const parsed = z.object({ email }).safeParse(body);
        if (!parsed.success) return fail("Enter a valid email address.");
        const limit = rateLimit(`forgot:${ip}`, 5, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        // Links point only at the configured https:// site address (never this request's Host header).
        const origin = resetOrigin();
        if (!origin) console.error("[reset] NEXT_PUBLIC_SITE_URL must be the site's https:// address (http:// only for localhost); no reset email sent");
        if (!emailReady() || !origin) return fail("Password reset emails can't be sent right now. Please try again later or contact support.", 503);
        // A few links per address per hour (the database also caps it per account); extra requests get the same answer.
        const perEmail = rateLimit(`forgot:${parsed.data.email.toLowerCase()}`, 3, 60 * 60_000);
        // The email goes out after the answer, so the answer looks and takes the same whether or not the account exists.
        if (perEmail.ok) after(() => startPasswordReset(parsed.data.email, origin).catch((e) => console.error("[reset] start", e)));
        return json({ ok: true, minutes: RESET_MINUTES });
      }

      case "reset-code": {
        const parsed = z.object({ email, code: z.string().max(40).transform(cleanCode) }).safeParse(body);
        if (!parsed.success || !isCodeShape(parsed.data.code)) return fail("Enter the 6-digit code from the email.");
        const limit = rateLimit(`reset-code:${ip}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const result = await exchangeResetCode(parsed.data.email, parsed.data.code);
        return result.ok ? json({ ok: true, token: result.token }) : fail(result.error);
      }

      case "reset-check": {
        const parsed = z.object({ token: resetToken }).safeParse(body);
        if (!parsed.success) {
          console.info("[reset] reset page opened with a broken link");
          return json({ ok: true, status: "invalid" });
        }
        const limit = rateLimit(`reset-check:${ip}`, 30, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const linkStatus = await checkResetToken(parsed.data.token);
        console.info(`[reset] reset page opened with a ${linkStatus} link`);
        return json({ ok: true, status: linkStatus });
      }

      case "reset": {
        const parsed = z.object({ token: resetToken, password }).safeParse(body);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          return fail(issue?.path[0] === "token" ? "This reset link isn't valid. Request a new one." : (issue?.message ?? "Use at least 10 characters."));
        }
        const limit = rateLimit(`reset:${ip}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const result = await finishPasswordReset(parsed.data.token, parsed.data.password);
        if (!result.ok) return json({ ok: false, error: result.error, code: result.status }, { status: result.status === "rejected" ? 400 : 410 });
        // This browser starts signed out too; the person signs in with the new password.
        await authClient.auth.signOut({ scope: "local" }).catch(() => {});
        after(() => sendPasswordChangedEmail(result.email, result.firstName).catch((e) => console.error("[reset] notice", e)));
        return json({ ok: true, state: await buildState(null) });
      }

      case "password": {
        // Change the password (the current one is checked), or give an account made with Google / Facebook /
        // Apple its first one. The check uses a separate sign-in, so this browser's session (which may have
        // passed two-step login) stays as it is; other browsers and devices are signed out afterwards.
        const parsed = z.object({ current: z.string().max(200).optional(), next: password }).safeParse(body);
        if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Use at least 10 characters.");
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        const signInEmail = session.authUser.email ?? "";
        if (!signInEmail || !session.authUser.email_confirmed_at) return fail("Add and confirm an email address first: you'll sign in with it and this password.");
        const limit = rateLimit(`password:${session.user.id}`, 6, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const had = await hasPassword(session.user.id, session.authUser);
        if (had) {
          if (!parsed.data.current) return fail("Enter your current password.");
          if (!(await passwordMatches(signInEmail, parsed.data.current))) return fail("Current password is incorrect.");
        }
        const { error } = await authClient.auth.updateUser({ password: parsed.data.next });
        if (error) {
          if (error.code === "same_password") return fail("Choose a password you haven't used before.");
          if (error.code === "weak_password") return fail("Choose a stronger password — longer is better.");
          if (error.code === "reauthentication_needed" || error.code === "insufficient_aal") return fail("For your safety, sign out and sign in again, then change your password.");
          console.error("[auth] password change failed", error.code, error.message);
          return fail("We couldn't change your password. Please try again.");
        }
        await authClient.auth.signOut({ scope: "others" }).catch(() => {});
        await auditDirect(session.user.id, had ? "security.password_changed" : "security.password_set", "user", session.user.id);
        after(() => sendPasswordChangedEmail(signInEmail, session.user.firstName, had ? "changed" : "set").catch((e) => console.error("[auth] password notice", e)));
        return json({ ok: true, set: !had });
      }

      case "change-email": {
        // A new sign-in email: the password is checked (when the account has one), then a code goes to the new address.
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        const parsed = z.object({ email, password: z.string().max(200).optional() }).safeParse(body);
        if (!parsed.success) return fail("Enter a valid email address.");
        if (!session.user.email) return fail("Add an email address first.");
        if (parsed.data.email === session.user.email.toLowerCase()) return fail("That's already your sign-in email.");
        const limit = rateLimit(`change-email:${session.user.id}`, 5, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        if (!emailReady()) return fail("Emails can't be sent right now. Please try again later.", 503);
        if (await hasPassword(session.user.id, session.authUser)) {
          if (!parsed.data.password) return fail("Enter your password.", 400, { code: "password_required" });
          if (!(await passwordMatches(session.authUser.email ?? session.user.email, parsed.data.password))) return fail("That password isn't right.", 400, { code: "wrong_password" });
        }
        const r = await startAddEmail(session.user.id, parsed.data.email, "change");
        return r.ok ? json({ ok: true, email: parsed.data.email }) : fail(r.error);
      }

      case "change-email-verify": {
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        if (!session.user.email) return fail("Add an email address first.");
        const parsed = z.object({ code: z.string().max(40).transform(cleanCode) }).safeParse(body);
        if (!parsed.success || !isCodeShape(parsed.data.code)) return fail("Enter the 6-digit code from the email.");
        const limit = rateLimit(`change-email-verify:${session.user.id}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const r = await finishAddEmail(session.user.id, parsed.data.code);
        if (!r.ok) return fail(r.error);
        // The old address could have been someone else's way in: every other device signs in again.
        await authClient.auth.signOut({ scope: "others" }).catch(() => {});
        await auditDirect(session.user.id, "security.email_changed", "user", session.user.id, { from: maskEmail(r.previous), to: maskEmail(r.email) });
        await notifyDirect(session.user.id, { title: "Your sign-in email was changed", body: `You now sign in with ${r.email}. If this wasn't you, reset your password straight away and contact us.`, href: securityHref(session.user.role) }, siteOrigin(request));
        if (r.previous && r.previous.toLowerCase() !== r.email) {
          const old = r.previous;
          after(() => sendEmailChangedNotice(old, r.email, session.user.firstName).catch((e) => console.error("[auth] email-changed notice", e)));
        }
        return json({ ok: true, email: r.email, state: await buildState(session.user.id) });
      }

      case "unlink": {
        // Disconnect Google / Facebook / Apple — only while another way to sign in remains.
        const parsed = z.object({ identityId: z.string().min(1).max(100) }).safeParse(body);
        if (!parsed.success) return fail("Choose a sign-in method.");
        const session = await currentSession();
        if (!session) return fail("Please sign in again.", 401);
        const limit = rateLimit(`unlink:${session.user.id}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const identity = (session.authUser.identities ?? []).find((i) => identityKey(i) === parsed.data.identityId && i.provider !== "email" && i.provider !== "phone");
        if (!identity) return fail("That sign-in method isn't connected to your account.", 404);
        const label = providerLabel(identity.provider);
        const last = `${label} is the last account connected to your sign-in, so it stays connected. You can still sign in with your email and password.`;
        const method = (await signInMethods(session.authUser, session.user.id)).social.find((m) => m.id === parsed.data.identityId);
        if (method?.locked === "only") return fail(`${label} is your only way to sign in. Set a password or connect another account first.`);
        if (method?.locked === "last") return fail(last);
        const { error } = await authClient.auth.unlinkIdentity(identity);
        if (error) {
          if (error.code === "single_identity_not_deletable") return fail(last);
          console.error("[auth] unlink failed", identity.provider, error.code, error.message);
          return fail("We couldn't disconnect it. Please try again.");
        }
        // (array_remove: every copy of that id leaves trusted_identities)
        await (await db()).updateOne("users", { id: session.user.id }, [
          { $set: { trusted_identities: { $filter: { input: { $ifNull: ["$trusted_identities", []] }, cond: { $ne: ["$$this", parsed.data.identityId] } } } } },
        ]);
        await auditDirect(session.user.id, "security.sign_in_unlinked", "user", session.user.id, { provider: identity.provider });
        await notifyDirect(session.user.id, { title: `${label} sign-in disconnected`, body: `You can no longer sign in with ${label}. If this wasn't you, change your password straight away and contact us.`, href: securityHref(session.user.role) }, siteOrigin(request));
        const { data: fresh } = await authClient.auth.getUser();
        return json({ ok: true, ...(await signInMethods(fresh.user ?? session.authUser, session.user.id)) });
      }

      case "resend": {
        const parsed = z.object({ email }).safeParse(body);
        if (!parsed.success) return fail("Enter a valid email address.");
        const limit = rateLimit(`resend:${ip}`, 4, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        if (emailReady()) {
          // A new 6-digit code (same answer whether or not the address needs one).
          after(() => sendVerificationCode(parsed.data.email).catch((e) => console.error("[verify] send", e)));
          return json({ ok: true });
        }
        // Without the site's own email, accounts are confirmed when they're made: nothing to send.
        return json({ ok: true });
      }

      case "complete-signup": {
        // A first-time Google / Facebook / Apple account chooses its role (once).
        const { session } = await authState();
        if (!session) return fail("Please sign in again.", 401);
        const parsed = z
          .object({
            role: z.enum(["student", "parent", "tutor"]),
            ageBand: z.enum(["18+", "13-17", "under13"]).optional(),
            parentEmail: z.string().trim().max(200).optional(),
            adult: z.boolean().optional(),
            country: z.string().max(2),
            zip: z.string().trim().max(12).optional(),
            // The same short questions as the email sign-up: a student's class, a tutor's years of experience.
            grade: z.string().refine((v) => GRADES.some((g) => g.value === v)).optional(),
            experienceYears: z.number().int().min(0).max(60).optional(),
            timezone: zone,
            terms: z.literal(true),
          })
          .safeParse(body);
        if (!parsed.success) return fail(parsed.error.issues[0]?.path[0] === "terms" ? "Please accept the Terms of Service and Privacy Policy." : "Check the form and try again.");
        const limit = rateLimit(`complete-signup:${session.user.id}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        if (parsed.data.role !== "student" && parsed.data.adult !== true) return fail("Please confirm that you're 18 or older.");
        const r = await completeSignup(session.user.id, parsed.data);
        if (!r.ok) {
          if (r.deleted) await authClient.auth.signOut({ scope: "local" }).catch(() => {});
          return fail(r.error, 400, r.deleted ? { deleted: true } : undefined);
        }
        await saveSignUpDetails(session.user.id, { role: r.role, grade: parsed.data.grade, experienceYears: parsed.data.experienceYears });
        let consent: { sent: boolean; error?: string } | undefined;
        if (r.teen) {
          const c = await sendConsentRequest(session.user.id, siteOrigin(request));
          consent = c.ok ? { sent: true } : { sent: false, error: c.error };
        }
        await auditDirect(session.user.id, "account.role_chosen", "user", session.user.id, { role: r.role });
        const who = session.user;
        after(() => newAccountAlert(who.id, who.firstName, who.lastName, r.role, "Google, Facebook or Apple"));
        const next = r.role === "tutor" ? "/onboarding/tutor" : r.role === "student" ? "/onboarding/student" : safePath(body.next, "/dashboard");
        return json({ ok: true, role: r.role, next, consent, state: await buildState(session.user.id) });
      }

      case "add-email": {
        // A social account whose provider gave no email adds one (confirmed with a code).
        const { session } = await authState();
        if (!session) return fail("Please sign in again.", 401);
        if (session.user.email) return fail("Your account already has an email address.");
        const parsed = z.object({ email }).safeParse(body);
        if (!parsed.success) return fail("Enter a valid email address.");
        const limit = rateLimit(`add-email:${session.user.id}`, 5, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        if (!emailReady()) return fail("Emails can't be sent right now. Please try again later.", 503);
        const r = await startAddEmail(session.user.id, parsed.data.email);
        return r.ok ? json({ ok: true }) : fail(r.error);
      }

      case "add-email-verify": {
        const { session } = await authState();
        if (!session) return fail("Please sign in again.", 401);
        const parsed = z.object({ code: z.string().max(40).transform(cleanCode) }).safeParse(body);
        if (!parsed.success || !isCodeShape(parsed.data.code)) return fail("Enter the 6-digit code from the email.");
        const limit = rateLimit(`add-email-verify:${session.user.id}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const r = await finishAddEmail(session.user.id, parsed.data.code);
        return r.ok ? json({ ok: true, state: await buildState(session.user.id) }) : fail(r.error);
      }

      case "link-verify":
      case "link-resend":
      case "link-cancel": {
        // A social sign-in attached to an existing account: confirm it with the emailed code, or remove it.
        const { linkPending } = await authState();
        const { data: au } = await authClient.auth.getUser();
        if (!au.user || !linkPending) return fail("There's nothing waiting to be confirmed. Please sign in again.", 401);
        const uid = au.user.id;
        if (op === "link-resend") {
          const limit = rateLimit(`link-resend:${uid}`, 3, 15 * 60_000);
          if (!limit.ok) return tooMany(limit.retryAfterSec);
          await resendLinkCode(uid);
          return json({ ok: true });
        }
        if (op === "link-cancel") {
          const r = await cancelLink(authClient, uid);
          if (!r.ok) return fail(r.error);
          await authClient.auth.signOut({ scope: "local" }).catch(() => {});
          return json({ ok: true, state: await buildState(null) });
        }
        const parsed = z.object({ code: z.string().max(40).transform(cleanCode) }).safeParse(body);
        if (!parsed.success || !isCodeShape(parsed.data.code)) return fail("Enter the 6-digit code from the email.");
        const limit = rateLimit(`link-verify:${uid}`, 10, 15 * 60_000);
        if (!limit.ok) return tooMany(limit.retryAfterSec);
        const r = await verifyLinkCode(uid, parsed.data.code);
        if (!r.ok) return fail(r.error);
        await auditDirect(uid, "security.sign_in_linked", "user", uid, { provider: r.provider });
        await notifyDirect(uid, { title: `${providerLabel(r.provider)} sign-in connected`, body: `You can now sign in with ${providerLabel(r.provider)} too. If this wasn't you, change your password and contact support.`, href: "/dashboard/settings" }, siteOrigin(request));
        await recordLogin(uid, true, request);
        const after2 = await authState();
        if (after2.mfaPending) return json({ ok: true, mfaRequired: true });
        const me = after2.session?.user;
        return json({ ok: true, user: me ? { firstName: me.firstName, role: me.role, needsRole: !!me.needsRole } : undefined, state: await buildState(me?.id ?? null) });
      }

      case "consent": {
        const session = await currentSession();
        if (!session) return fail("Please sign in to continue.", 401);
        const parsed = z.object({ parentEmail: z.string().trim().max(254).pipe(z.email()).optional() }).safeParse(body ?? {});
        if (!parsed.success) return fail("Enter a valid email address for your parent or guardian.");
        const r = await sendConsentRequest(session.user.id, siteOrigin(request), parsed.data.parentEmail);
        if (!r.ok) return fail(r.error);
        return json({ ok: true, ...(parsed.data.parentEmail ? { state: await buildState(session.user.id) } : {}) });
      }

      default:
        return fail("Not found.", 404);
    }
  } catch (e) {
    return serverError(e, `auth:${op}`);
  }
}

export async function GET(request: Request, ctx: Ctx) {
  const { op } = await ctx.params;
  const url = new URL(request.url);
  try {
    if (op === "providers") return json({ providers: await enabledProviders() });
    if (op === "methods") {
      const session = await currentSession();
      if (!session) return json({ ok: false, error: "Please sign in again." }, { status: 401 });
      const [methods, providers, codesLeft] = await Promise.all([signInMethods(session.authUser, session.user.id), enabledProviders(), recoveryCodesLeft(session.user.id)]);
      return json({ ok: true, email: session.user.email, emailVerified: !!session.authUser.email_confirmed_at, ...methods, providers, mfa: hasVerifiedFactor(session.authUser), recoveryCodesLeft: codesLeft });
    }
    if (op === "oauth" && url.searchParams.get("link") === "1") {
      // Connect Google / Facebook / Apple to the signed-in account (Settings → Security). The sign-in flow
      // remembers this account, and the callback trusts the new sign-in because this account started it.
      const origin = siteOrigin(request);
      const provider = url.searchParams.get("provider") ?? "";
      const back = (q: string) => NextResponse.redirect(new URL(`${SETTINGS_SECURITY}&${q}`, origin));
      const session = await currentSession();
      if (!session) return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(SETTINGS_SECURITY)}`, origin));
      if (request.headers.get("sec-fetch-site") === "cross-site") return back("linkError=failed");
      if (!(await enabledProviders()).includes(provider)) return back("linkError=provider");
      const limit = rateLimit(`oauth-link:${session.user.id}`, 10, 10 * 60_000);
      if (!limit.ok) return back("linkError=busy");
      const authClient = await authForRequest();
      const { data, error } = await authClient.auth.linkIdentity({
        provider: provider as Provider,
        options: { redirectTo: `${origin}/auth/callback?next=${encodeURIComponent(`${SETTINGS_SECURITY}&linked=${provider}`)}` },
      });
      if (error || !data.url) {
        console.error("[auth/oauth] couldn't start connecting", provider, ":", error?.code ?? error?.message ?? "no URL");
        return back("linkError=failed");
      }
      return NextResponse.redirect(data.url);
    }
    if (op === "oauth") {
      const provider = url.searchParams.get("provider") ?? "";
      const next = safePath(url.searchParams.get("next"));
      // Only pre-selects the choice on /welcome for a new account; the server saves the role chosen there.
      const roleHint = ["student", "parent", "tutor"].includes(url.searchParams.get("role") ?? "") ? `&role=${url.searchParams.get("role")}` : "";
      if (!(await enabledProviders()).includes(provider)) return NextResponse.redirect(new URL(`/login?error=provider`, siteOrigin(request)));
      const limit = rateLimit(`oauth:${clientIp(request)}`, 20, 10 * 60_000);
      if (!limit.ok) return NextResponse.redirect(new URL(`/login?error=busy`, siteOrigin(request)));
      // The sign-in is protected by PKCE and a one-time `state`, which also carries this return address to the callback.
      const authClient = await authForRequest();
      const { data, error } = await authClient.auth.signInWithOAuth({
        provider: provider as Provider,
        options: { redirectTo: `${siteOrigin(request)}/auth/callback?next=${encodeURIComponent(next)}${roleHint}` },
      });
      if (error || !data.url) {
        console.error("[auth/oauth] couldn't start", provider, "sign-in:", error?.message ?? "no URL");
        return NextResponse.redirect(new URL(`/login?error=provider`, siteOrigin(request)));
      }
      return NextResponse.redirect(data.url);
    }
    return json({ ok: false, error: "Not found." }, { status: 404 });
  } catch (e) {
    return serverError(e, `auth:${op}`);
  }
}
