import { json, serverError } from "@/server/http";
import { maybeRunScheduler } from "@/server/scheduler";

/*
 * GET /api/cron/tick — asks the scheduler to run if it hasn't in the last 5 minutes. It needs no secret:
 * it does what any page load already does (see /api/state) and says nothing about the result. The
 * GitHub workflow in .github/workflows/scheduler.yml calls it every 10 minutes, so reminders go out on
 * time even when nobody is on the site.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    await maybeRunScheduler();
    return json({ ok: true });
  } catch (e) {
    return serverError(e, "cron:tick");
  }
}
