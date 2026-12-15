import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { fail, ok, type Result } from "@/lib/domain/data";
import { SITE } from "@/lib/site";
import { ago, db, fromNow, nowIso } from "./db";
import { escapeHtml, sendEmail } from "./email";
import { runAction } from "./engine";
import { emailNotifications } from "./notify-email";

/*
 * Parental consent for students aged 13–17: the parent gets an emailed link with a random token
 * (only its SHA-256 is stored), valid for 14 days and usable once.
 */

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** `newEmail` corrects the parent's address (mistyped at sign-up) before sending; only while approval is still awaited. */
export async function sendConsentRequest(userId: string, origin: string, newEmail?: string): Promise<Result<{ emailed: boolean }>> {
  const d = await db();
  const u = await d.findOne("users", { id: userId }, { projection: { first_name: 1, last_name: 1, email: 1, parental_consent: 1 } });
  const consent = u?.parental_consent as { parentEmail?: string; status?: string } | null;
  if (!u || !consent?.parentEmail) return fail("This account doesn't need a parent's approval.");
  if (consent.status === "granted") return fail("Your parent has already approved your account.");
  const parentEmail = newEmail?.trim().toLowerCase() || consent.parentEmail;
  const changed = parentEmail !== consent.parentEmail.toLowerCase();
  if (changed && parentEmail === String(u.email ?? "").toLowerCase()) return fail("Enter your parent's or guardian's email, not your own.");
  // Sent to this address just now? A corrected address doesn't have to wait.
  const recent = await d.findOne("parental_consent_tokens", { user_id: userId, parent_email: changed ? parentEmail : consent.parentEmail, created_at: { $gt: ago(120) } }, { projection: { user_id: 1 } });
  if (recent) return fail("We just sent an approval email. Please wait a couple of minutes before sending another.");
  const today = await d.count("parental_consent_tokens", { user_id: userId, created_at: { $gt: ago(86_400) } });
  if (today >= 5) return fail("We've sent 5 approval emails today. Ask your parent to check their spam folder, or try again tomorrow.");
  if (changed) {
    if (!(await d.updateOne("users", { id: userId, "parental_consent.status": { $ne: "granted" } }, { $set: { "parental_consent.parentEmail": parentEmail } }))) return fail("Your parent has already approved your account.");
    // The link sent to the wrong address must not approve the account.
    await d.updateMany("parental_consent_tokens", { user_id: userId, used_at: null }, { $set: { used_at: nowIso() } });
  }
  const token = randomBytes(32).toString("base64url");
  await d.insertOne("parental_consent_tokens", { _id: hash(token), token_hash: hash(token), user_id: userId, parent_email: parentEmail, created_at: nowIso(), expires_at: fromNow(14 * 86400), used_at: null });
  const link = `${origin}/consent?token=${token}`;
  const name = `${u.first_name} ${String(u.last_name).charAt(0)}.`;
  const sent = await sendEmail({
    to: parentEmail,
    subject: `Approve ${u.first_name}'s ${SITE.name} account`,
    text: `${name} signed up for ${SITE.name} as a student and listed you as their parent or guardian.\n\nStudents under 18 need a parent's approval before they can message tutors or book lessons. To approve, open this link (valid for 14 days):\n${link}\n\nIf you don't recognize this request, ignore this email — the account stays restricted.`,
    html: `<p>${escapeHtml(name)} signed up for ${SITE.name} as a student and listed you as their parent or guardian.</p><p>Students under 18 need a parent's approval before they can message tutors or book lessons.</p><p><a href="${escapeHtml(link)}">Review and approve the account</a> (valid for 14 days)</p><p>If you don't recognize this request, ignore this email — the account stays restricted.</p>`,
  });
  if (!sent.ok) return fail(sent.error);
  return ok({ emailed: true });
}

export async function lookupConsent(token: string): Promise<{ firstName: string; lastInitial: string; status: "pending" | "granted" } | null> {
  if (!token || token.length > 200) return null;
  const d = await db();
  const t = await d.findOne("parental_consent_tokens", { token_hash: hash(token) });
  const u = t ? await d.findOne("users", { id: t.user_id }, { projection: { first_name: 1, last_name: 1, parental_consent: 1 } }) : null;
  if (!t || !u) return null;
  const status = (u.parental_consent as { status?: string } | null)?.status === "granted" ? "granted" : "pending";
  if (status === "pending" && (t.used_at || String(t.expires_at) < nowIso())) return null;
  return { firstName: String(u.first_name), lastInitial: String(u.last_name).charAt(0), status };
}

export async function confirmConsent(token: string, parentEmail: string, origin?: string): Promise<Result> {
  const row = await (await db()).findOne("parental_consent_tokens", { token_hash: hash(token) });
  if (!row || row.used_at || String(row.expires_at) < nowIso()) return fail("This approval link isn't valid. Ask your student to send a new request from their account.");
  let emails: Promise<number> = Promise.resolve(0);
  const r = await runAction("confirmParentalConsent", [String(row.user_id), parentEmail], { userId: null }, (created) => (emails = emailNotifications(created, origin)));
  if (!r.ok) return r;
  await emails;
  await (await db()).updateOne("parental_consent_tokens", { token_hash: hash(token) }, { $set: { used_at: nowIso() } });
  return ok(undefined);
}
