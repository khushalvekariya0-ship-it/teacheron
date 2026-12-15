import "server-only";
import { closeFinishedClassrooms, forgetOldSafetyRecords, liftExpiredRestrictions } from "./classroom";
import { checkCatalogCopy } from "./catalog-cache";
import { placeTutor } from "./geocode";
import { ago, db, nowIso } from "./db";
import { runAction } from "./engine";
import { env } from "./env";
import { emailNotifications } from "./notify-email";
import { retryPendingRefunds } from "./payment-ops";
import { checkSearchAlerts } from "./search-alerts";
import { refreshTutorStats } from "./tutor-stats";

/*
 * Lifecycle jobs (expire unanswered booking requests, auto-complete finished lessons). They run every
 * 10 minutes from a timer inside the server process (src/instrumentation.ts, on a long-running Node server)
 * or from the cron endpoint (/api/cron, e.g. a Vercel Cron), and, as a fallback, at most once every
 * 5 minutes after a page load — whichever server instance claims the slot first runs them.
 */

export async function runScheduler(): Promise<number> {
  let emails: Promise<number> = Promise.resolve(0);
  const r = await runAction("runScheduledJobs", [], { userId: null }, (created) => (emails = emailNotifications(created)));
  await emails;
  // Live classrooms of finished lessons are closed, so a room can't be kept open after the lesson.
  const closed = await closeFinishedClassrooms().catch((e) => (console.error("[scheduler] classrooms", e), 0));
  // Tutors outside the US whose city couldn't be placed on the map when they saved it (a few per run).
  const unplaced = await db()
    .then((d) => d.find("tutors", { country: { $nin: [null, "US"] }, lat: 0, lng: 0, city: { $nin: [null, ""] } }, { limit: 5, projection: { id: 1 } }))
    .catch(() => []);
  for (const t of unplaced) await placeTutor(t.id as string);
  // Card / UPI refunds that couldn't be sent to Stripe / Razorpay when they were made (each is sent once, never twice).
  const refunds = env.stripeSecretKey || (env.razorpayKeyId && env.razorpayKeySecret) || env.paymentProvider === "demo" ? await retryPendingRefunds().catch((e) => (console.error("[scheduler] refunds", e), 0)) : 0;
  // Class audio pauses whose time is up (the person's own page normally ends them first), and protection
  // records older than the retention period (Admin → Chat safety → Settings).
  const lifted = await liftExpiredRestrictions().catch((e) => (console.error("[scheduler] restrictions", e), 0));
  const forgotten = await forgetOldSafetyRecords().catch((e) => (console.error("[scheduler] retention", e), 0));
  // Lessons completed and response time on tutor profiles (and the Top tutor badge).
  const stats = await refreshTutorStats().catch((e) => (console.error("[scheduler] tutor stats", e), 0));
  // New tutors and jobs for people's saved searches (at once, daily or weekly, as each person chose).
  const alerts = await checkSearchAlerts().catch((e) => (console.error("[scheduler] search alerts", e), 0));
  // The quick copy of the subject catalog, made again once a day.
  await db().then(checkCatalogCopy).catch((e) => console.error("[scheduler] catalog copy", e));
  return (r.ok ? (r.data as number) : 0) + closed + refunds + lifted + forgotten + stats + alerts;
}

export async function maybeRunScheduler(): Promise<void> {
  try {
    const d = await db();
    await d.updateOne("platform_settings", { _id: "scheduler" }, { $setOnInsert: { key: "scheduler", value: { lastRunAt: "1970-01-01T00:00:00.000Z" }, updated_at: nowIso() } }, { upsert: true });
    // Only one instance moves lastRunAt forward (the old time is part of the filter), and only that one runs the jobs.
    const claimed = await d.updateOne("platform_settings", { _id: "scheduler", "value.lastRunAt": { $lt: ago(5 * 60) } }, { $set: { value: { lastRunAt: nowIso() }, updated_at: nowIso() } });
    if (claimed) await runScheduler();
  } catch (e) {
    console.error("[scheduler]", e);
  }
}
