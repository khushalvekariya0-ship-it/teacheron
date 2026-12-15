import "server-only";
import type { User } from "@/lib/types";
import { db } from "./db";
import { env } from "./env";
import { loadAuthUser, requestSession, type AuthUser } from "./local-auth";
import { fromRowWith } from "./tables";
import { SPECS } from "./tables";

/*
 * Who is making this request. The session cookie is looked up on every call (a signed-out or expired
 * session is rejected at once), then mapped to the account row in `users`.
 *
 * Two-step login: an account with a verified authenticator app counts as signed in only once the
 * session has been upgraded with a code (assurance level aal2). Until then it gets no data and can
 * run no actions — only the code check in /api/auth/mfa-verify.
 */

export interface Session {
  authUser: AuthUser;
  user: User;
}

const USER_COLS = SPECS.find((s) => s.table === "users")!.cols;

export async function accountById(id: string): Promise<User | null> {
  const row = await (await db()).findOne("users", { id });
  return row ? fromRowWith<User>(USER_COLS, row) : null;
}

export const hasVerifiedFactor = (u: AuthUser) => (u.factors ?? []).some((f) => f.status === "verified");

/** A Google / Facebook / Apple sign-in attached to this account, waiting for the email code. */
export interface LinkPending {
  provider: string;
  email: string;
}

export interface AuthState {
  session: Session | null;
  mfaPending: boolean;
  linkPending: LinkPending | null;
}

/**
 * The request's sign-in, including whether it still owes a two-step code or the code that confirms a
 * newly attached social sign-in. Either way the account counts as signed out until then.
 */
export async function authState(): Promise<AuthState> {
  const out: AuthState = { session: null, mfaPending: false, linkPending: null };
  if (!env.mongoUri) return out;
  const signedIn = await requestSession();
  if (!signedIn) return out;
  // The sign-in and the account, side by side: every page load and save waits for this.
  const [authUser, row] = await Promise.all([loadAuthUser(signedIn.user_id), (await db()).findOne("users", { id: signedIn.user_id })]);
  if (!authUser) return out;
  // A suspended account counts as signed out everywhere, from the moment it is suspended.
  if (row?.status === "suspended") return out;
  const pending = row?.pending_link as { provider?: string } | null;
  if (pending) return { ...out, linkPending: { provider: String(pending.provider ?? ""), email: String(row?.email ?? "").replace(/^(.{1,2})[^@]*@/, "$1***@") } };
  if (hasVerifiedFactor(authUser) && signedIn.aal !== "aal2") return { ...out, mfaPending: true };
  return { ...out, session: row ? { authUser, user: fromRowWith<User>(USER_COLS, row) } : null };
}

/**
 * The signed-in account, or null when signed out, still owing a code, not configured — or a first-time
 * social account that hasn't chosen its role yet (it can only finish signing up).
 */
export async function currentSession(): Promise<Session | null> {
  const { session } = await authState();
  return session && !session.user.needsRole ? session : null;
}
