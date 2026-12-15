import { after } from "next/server";
import { backendStatus } from "@/server/env";
import { json, serverError } from "@/server/http";
import { clientConfig, offlineState } from "@/server/offline";
import { maybeRunScheduler } from "@/server/scheduler";
import { authState } from "@/server/session";
import { hasSessionCookie } from "@/server/local-auth";
import { buildState, startPublicPart, visitorState } from "@/server/snapshot";

/*
 * GET /api/state — everything the signed-in viewer (or a visitor) may see, in the shape the
 * browser store uses. Called on page load, after sign-in/out and when a tab regains focus.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  if (!backendStatus().database) return json({ state: offlineState(), config: clientConfig() });
  try {
    // Someone with a sign-in cookie: what everyone sees is read while the sign-in is being checked.
    const started = (await hasSessionCookie()) ? startPublicPart() : undefined;
    const { session, mfaPending, linkPending } = await authState();
    const { state, stale } = session ? { state: await buildState(session.user.id, started), stale: undefined } : await visitorState((work) => after(work));
    after(maybeRunScheduler);
    return json({ state, stale, config: clientConfig(), mfaRequired: mfaPending, linkRequired: linkPending });
  } catch (e) {
    return serverError(e, "state");
  }
}
