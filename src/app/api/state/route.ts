import { after } from "next/server";
import { backendStatus } from "@/server/env";
import { serverError } from "@/server/http";
import { clientConfig } from "@/server/offline";
import { maybeRunScheduler } from "@/server/scheduler";
import { authState } from "@/server/session";
import { buildState } from "@/server/snapshot";
import { compressFor, offlineAnswer, stateBody, visitorState, type StateBody } from "@/server/state-cache";
import { readTimings } from "@/server/timings";

/*
 * GET /api/state — everything the signed-in viewer (or a visitor) may see, in the shape the
 * browser store uses. Called on page load, after sign-in/out and when a tab regains focus.
 * Visitors all get the same answer, which each server instance keeps for a short while (src/server/state-cache.ts).
 * The answer carries an ETag of its body: when the browser's copy is current (If-None-Match), it is a
 * 304 with no body, so a refresh that finds nothing new costs the page nothing. Answers go out compressed
 * (`next start` compresses pages, not route handlers' answers): the visitors' shared answer once per build,
 * a signed-in viewer's own answer for its request, both off the request thread.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    if (!backendStatus().database) return await send(request, await offlineAnswer(), "offline");
    const { session, mfaPending, linkPending } = await authState();
    after(maybeRunScheduler);
    const t0 = Date.now();
    if (!session && !mfaPending && !linkPending) {
      const { body, cached } = await visitorState();
      return await send(request, body, `visitor;desc="${cached ? "kept" : "built"}";dur=${Date.now() - t0}`);
    }
    readTimings.length = 0;
    const state = await buildState(session?.user.id ?? null);
    const built = Date.now() - t0;
    const t1 = Date.now();
    const body = stateBody(JSON.stringify({ state, config: clientConfig(), mfaRequired: mfaPending, linkRequired: linkPending }));
    return await send(request, body, [`build;dur=${built}`, `json;dur=${Date.now() - t1}`, ...readTimings.slice(0, 30)].join(", "));
  } catch (e) {
    return serverError(e, "state");
  }
}

async function send(request: Request, body: StateBody, timing: string): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "private, no-store", ETag: body.etag, "Server-Timing": timing, Vary: "Accept-Encoding" };
  if (request.headers.get("if-none-match") === body.etag) return new Response(null, { status: 304, headers });
  const accepts = request.headers.get("accept-encoding") ?? "";
  const ready = body.br || body.gz ? body : await compressFor(body, accepts);
  if (ready.br && /\bbr\b/.test(accepts)) return new Response(ready.br, { headers: { ...headers, "Content-Encoding": "br" } });
  if (ready.gz && /\bgzip\b/.test(accepts)) return new Response(ready.gz, { headers: { ...headers, "Content-Encoding": "gzip" } });
  return new Response(ready.json, { headers });
}
