import { NextResponse } from "next/server";
import { auditDirect, ensureAccount, notifyDirect, recordLogin, safePath, siteOrigin } from "@/server/auth";
import { hasVerifiedFactor } from "@/server/session";
import { checkSocialSignIn, providerLabel } from "@/server/social";
import { authForRequest } from "@/server/auth-client";
import { db } from "@/server/db";

/*
 * GET /auth/callback?code=…&state=…   (Google, Facebook)
 * POST /auth/callback  form: code, state, user   (Apple answers with a form post)
 * Where Google / Apple / Facebook send people back after signing in. The one-time code is exchanged for
 * a session cookie (./local-auth.ts): `state` names the sign-in this site started (10 minutes, used once),
 * and with it the PKCE verifier, where to go next (`next`, and the `role` hint for a new account) and,
 * for "Connect" from Settings, the account that started it. Then:
 *   - a social sign-in attached to an existing account waits for an email code (/login);
 *   - a brand-new social account chooses Student, Parent or Tutor (/welcome);
 *   - an account with two-step login enters its app's code (/login);
 *   - everyone else continues to where they were going.
 * A sign-in connected from Settings is trusted straight away, because the signed-in owner started it.
 * Provider tokens are never logged or passed on.
 */
export const dynamic = "force-dynamic";

const SETTINGS_SECURITY = "/dashboard/settings?tab=security";

interface Returned {
  code: string | null;
  state: string | null;
  error: string | null;
  errorDescription: string;
  appleUser: string | null;
}

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  return finish(request, { code: q.get("code"), state: q.get("state"), error: q.get("error"), errorDescription: q.get("error_description") ?? "", appleUser: null }, 307);
}

export async function POST(request: Request) {
  let form: FormData | null = null;
  try {
    form = await request.formData();
  } catch {
    /* not a form */
  }
  const field = (k: string) => {
    const v = form?.get(k);
    return typeof v === "string" && v ? v : null;
  };
  // 303: the browser follows with a GET (it must not post the form again).
  return finish(request, { code: field("code"), state: field("state"), error: field("error"), errorDescription: field("error_description") ?? "", appleUser: field("user") }, 303);
}

async function finish(request: Request, r: Returned, status: 303 | 307) {
  const origin = siteOrigin(request);
  // The sign-in this site started (read only; the exchange below uses it up): which provider, where it was
  // going, and whether it connects a sign-in from Settings. Unknown when `state` is missing or expired.
  const flow = r.state && r.state.length <= 200 ? await (await db()).findOne<{ provider?: string; redirect_to?: string; link_user_id?: string | null }>("auth_flows", { _id: r.state }).catch(() => null) : null;
  let back = new URL(flow?.redirect_to ?? "/", origin).searchParams;
  let next = safePath(back.get("next"));
  const linking = !!flow?.link_user_id;
  const provider = flow?.provider ?? null;
  const go = (path: string) => NextResponse.redirect(new URL(path, origin), status);
  const failed = (reason: string) =>
    linking ? go(`${SETTINGS_SECURITY}&linkError=${reason}`) : go(`/login?error=${reason}${next !== "/dashboard" ? `&next=${encodeURIComponent(next)}` : ""}`);

  if (r.error) {
    const desc = r.errorDescription.toLowerCase();
    console.info("[auth/callback] sign-in came back with", r.error, provider ? `(${provider}${linking ? ", connecting" : ""})` : "");
    if ((r.error === "access_denied" || r.error === "user_cancelled_authorize") && provider) return failed("cancelled");
    if (linking) return failed("failed");
    if (/email/.test(desc) && /(no email|missing|not provided|provide an email)/.test(desc)) return failed("no_email");
    return failed(provider ? "provider" : "link");
  }
  if (!r.code) return failed(provider ? (linking ? "failed" : "provider") : "link");
  try {
    const auth = (await authForRequest()).auth;
    const { data, error: exchangeError } = await auth.exchangeCodeForSession(r.code, r.state, r.appleUser);
    if (exchangeError || !data.user) {
      console.info("[auth/callback] code exchange refused:", exchangeError?.code ?? exchangeError?.message ?? "no user");
      if (linking) return failed(exchangeError?.code === "identity_already_exists" ? "taken" : "failed");
      return failed(provider ? "expired" : "link");
    }
    // `next` and the role hint were put on the return address when the sign-in started (/api/auth/oauth).
    back = new URL(data.redirectTo ?? "/", origin).searchParams;
    next = safePath(back.get("next"));
    const user = await ensureAccount(data.user);
    if (!user || user.status === "suspended") {
      await auth.signOut();
      return go("/login?error=suspended");
    }
    const connectedBy = data.linkedTo && data.linkedTo === data.user.id ? data.linkedTo : null;
    // A social sign-in attached to an existing account: the owner confirms it with an emailed code first.
    if ((await checkSocialSignIn(data.user, data.provider, connectedBy)) === "pending") return go(`/login?link=1${next !== "/dashboard" ? `&next=${encodeURIComponent(next)}` : ""}`);
    if (connectedBy && data.provider) {
      const label = providerLabel(data.provider);
      await auditDirect(user.id, "security.sign_in_linked", "user", user.id, { provider: data.provider, from: "settings" });
      await notifyDirect(user.id, { title: `${label} sign-in connected`, body: `You can now sign in with ${label} too. If this wasn't you, change your password and contact us.`, href: SETTINGS_SECURITY }, origin);
    }
    await recordLogin(user.id, true, request);
    // Two-step login: the app's code comes next (the sign-in page asks for it, then continues to `next`).
    if (hasVerifiedFactor(data.user)) return go(`/login${next !== "/dashboard" ? `?next=${encodeURIComponent(next)}` : ""}`);
    if (user.needsRole) {
      const hint = back.get("role");
      const q = new URLSearchParams();
      if (hint && ["student", "parent", "tutor"].includes(hint)) q.set("role", hint);
      if (next !== "/dashboard") q.set("next", next);
      return go(`/welcome${q.size ? `?${q}` : ""}`);
    }
    const staff = user.role === "admin" || user.role === "support";
    return go(staff && next.startsWith("/dashboard") ? "/admin" : next);
  } catch (e) {
    console.error("[auth/callback]", (e as Error)?.message ?? e);
    return failed(provider ? (linking ? "failed" : "provider") : "link");
  }
}
