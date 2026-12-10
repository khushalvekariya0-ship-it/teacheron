import { after } from "next/server";
import { backendStatus } from "@/server/env";
import { json, serverError } from "@/server/http";
import { clientConfig, offlineState } from "@/server/offline";
import { maybeRunScheduler } from "@/server/scheduler";
import { authState } from "@/server/session";
import { buildState } from "@/server/snapshot";
import { readTimings } from "@/server/timings";

/*
 * GET /api/state — everything the signed-in viewer (or a visitor) may see, in the shape the
 * browser store uses. Called on page load, after sign-in/out and when a tab regains focus.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  if (!backendStatus().database) return json({ state: offlineState(), config: clientConfig() });
  try {
    const { session, mfaPending, linkPending } = await authState();
    readTimings.length = 0;
    const t0 = Date.now();
    const state = await buildState(session?.user.id ?? null);
    const built = Date.now() - t0;
    after(maybeRunScheduler);
    const t1 = Date.now();
    const body = JSON.stringify({ state, config: clientConfig(), mfaRequired: mfaPending, linkRequired: linkPending });
    const timing = [`build;dur=${built}`, `json;dur=${Date.now() - t1}`, ...readTimings.slice(0, 30)].join(", ");
    return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store", "Server-Timing": timing } });
  } catch (e) {
    return serverError(e, "state");
  }
}
