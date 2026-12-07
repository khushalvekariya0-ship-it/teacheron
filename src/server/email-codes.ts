import "server-only";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { ago, fromNow, nowIso, type Tx } from "./db";

/*
 * One-time 6-digit email codes, kept apart by purpose (collection email_codes):
 *   "verify_email"   – the first-time check of a new account's email address (src/server/email-verification.ts);
 *   "password_reset" – typed on the Forgot password page, unlocks one reset link (src/server/password-reset.ts).
 * The purpose is part of the stored fingerprint and of every lookup, so a code made for one purpose can
 * never be used for the other. A newer code cancels older ones of the same purpose; five wrong tries
 * cancel a code; a code works once.
 */

/**
 * "link_account" confirms a Google / Facebook / Apple sign-in that was attached to an existing account;
 * "add_email" confirms the email a social account without one adds (`target_email`).
 */
export type CodePurpose = "verify_email" | "password_reset" | "link_account" | "add_email";

export const CODE_MINUTES = 15;
export const MAX_CODE_TRIES = 5;

const fingerprint = (purpose: CodePurpose, id: string, code: string) => createHash("sha256").update(`${purpose}:${id}:${code}`).digest("hex");
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/** Spaces and dashes typed between the digits are ignored. */
export const cleanCode = (raw: string) => raw.replace(/[\s-]/g, "");
export const isCodeShape = (code: string) => /^\d{6}$/.test(code);

/** Makes a new code for the account (cancelling its older codes of the same purpose) and returns it. */
export async function issueCode(tx: Tx, userId: string, purpose: CodePurpose, resetId?: string, targetEmail?: string): Promise<string> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const id = `otp_${randomBytes(9).toString("hex")}`;
  await tx.updateMany("email_codes", { user_id: userId, purpose, used_at: null }, { $set: { used_at: nowIso() } });
  await tx.insertOne("email_codes", {
    _id: id, id, user_id: userId, purpose, code_hash: fingerprint(purpose, id, code), tries: 0, reset_id: resetId ?? null, target_email: targetEmail ?? null,
    expires_at: fromNow(CODE_MINUTES * 60), used_at: null, created_at: nowIso(),
  });
  return code;
}

interface CodeRow {
  id: string;
  user_id: string;
  code_hash: string;
  tries: number;
  reset_id: string | null;
  target_email: string | null;
}

/** The newest open code of this purpose for the account. */
const openCode = (tx: Tx, userId: string, purpose: CodePurpose) =>
  tx.findOne<CodeRow>("email_codes", { user_id: userId, purpose, used_at: null, expires_at: { $gt: nowIso() } }, { sort: { created_at: -1 } });

/**
 * Checks a typed code against an open code row and uses it up when it matches; a wrong code counts a try,
 * and the fifth wrong try cancels the code. Every write is conditional on the code still being open, so two
 * tries at the same moment can't both use it (and inside a transaction they conflict and one is retried).
 */
async function tryCode(tx: Tx, row: CodeRow, purpose: CodePurpose, code: string): Promise<"ok" | "no_code" | "wrong" | "too_many"> {
  if (!isCodeShape(code) || !sameHex(fingerprint(purpose, row.id, code), row.code_hash)) {
    const counted = await tx.findOneAndUpdate<CodeRow>("email_codes", { id: row.id, used_at: null }, { $inc: { tries: 1 } });
    if (!counted) return "no_code";
    const tries = Number(counted.tries);
    if (tries >= MAX_CODE_TRIES) await tx.updateOne("email_codes", { id: row.id, used_at: null }, { $set: { used_at: nowIso() } });
    return tries >= MAX_CODE_TRIES ? "too_many" : "wrong";
  }
  const used = await tx.updateOne("email_codes", { id: row.id, used_at: null, tries: { $lt: MAX_CODE_TRIES } }, { $set: { used_at: nowIso() } });
  return used ? "ok" : "no_code";
}

/**
 * Like consumeCode, for a code that belongs to the signed-in account (linking a sign-in, adding an email):
 * looked up by account id, not by email. Returns the address an "add_email" code was sent to.
 */
export async function consumeCodeForUser(tx: Tx, userId: string, purpose: CodePurpose, code: string): Promise<{ ok: true; targetEmail: string | null } | { ok: false; reason: "no_code" | "wrong" | "too_many" }> {
  const row = await openCode(tx, userId, purpose);
  if (!row) return { ok: false, reason: "no_code" };
  const r = await tryCode(tx, row, purpose, code);
  if (r !== "ok") return { ok: false, reason: r };
  return { ok: true, targetEmail: row.target_email ? String(row.target_email) : null };
}

/** How many codes of this purpose the account got in the last hour. */
export async function codesThisHour(tx: Tx, userId: string, purpose: CodePurpose): Promise<number> {
  return tx.count("email_codes", { user_id: userId, purpose, created_at: { $gt: ago(3600) } });
}

export type CodeCheck =
  | { ok: true; userId: string; resetId: string | null }
  | { ok: false; reason: "no_code" | "wrong" | "too_many"; userId?: string; resetId?: string | null };

/**
 * Checks a typed code against the newest open code of that purpose for the account with this email, and
 * uses it up when it matches. Call inside a transaction (see tryCode: two tries can't race).
 */
export async function consumeCode(tx: Tx, email: string, purpose: CodePurpose, code: string): Promise<CodeCheck> {
  const user = await tx.findOne("users", { email: email.trim().toLowerCase() }, { projection: { id: 1 } });
  const row = user ? await openCode(tx, String(user.id), purpose) : null;
  if (!row) return { ok: false, reason: "no_code" };
  const userId = String(row.user_id);
  const resetId = row.reset_id ? String(row.reset_id) : null;
  const r = await tryCode(tx, row, purpose, code);
  if (r !== "ok") return r === "no_code" ? { ok: false, reason: r } : { ok: false, reason: r, userId, resetId };
  return { ok: true, userId, resetId };
}

/** Cancels every open code of this purpose for the account (e.g. once its password was reset by link). */
export async function cancelCodes(tx: Tx, userId: string, purpose: CodePurpose): Promise<void> {
  await tx.updateMany("email_codes", { user_id: userId, purpose, used_at: null }, { $set: { used_at: nowIso() } });
}
