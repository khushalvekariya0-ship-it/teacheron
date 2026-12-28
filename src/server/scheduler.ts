import "server-only";
import { closeFinishedClassrooms, forgetOldSafetyRecords, liftExpiredRestrictions } from "./classroom";
import { checkCatalogCopy } from "./catalog-cache";
import { placeJob, placeTutor } from "./geocode";
import type { AppNotification } from "@/lib/types";
import { ago, db, fromNow, nowIso } from "./db";
import { runAction } from "./engine";
import { dueBookings } from "./plan";
import { env } from "./env";
import { forgetOldErrors, noteError } from "./error-log";
import { emailNotifications } from "./notify-email";
import { checkOpenOrders, finishStuckOrders } from "./checkout";
import { retryHoldOps, retryPendingRefunds } from "./payment-ops";
import { checkSearchAlerts } from "./search-alerts";
import { refreshTutorStats } from "./tutor-stats";
import { removeUnattachedFiles } from "./file-cleanup";

/*
 * Lifecycle jobs (expire unanswered booking requests, auto-complete finished lessons). They run every
 * 10 minutes from a timer inside the server process (src/instrumentation.ts, on a long-running Node server)
 * or from the cron endpoint (/api/cron, e.g. a Vercel Cron), and at most once every 5 minutes after a page
 * load or a call to /api/cron/tick (GitHub's schedule, every 10 minutes) — whichever server instance claims
 * the slot first runs them.
 */

/** A job that failed: logged and listed under Admin → Site errors, while the other jobs carry on. */
function problem(job: string, ...detail: unknown[]) {
  console.error(`[scheduler] ${job}`, ...detail);
  noteError(`scheduler: ${job.replace(/:$/, "")}`, detail.at(-1));
}

/**
 * Expires unanswered requests, finishes lessons and sends reminders: all due lessons in one go, and if that
 * fails, one at a time, so a single lesson with a problem can't hold up everyone else's.
 */
async function runLessonJobs(): Promise<number> {
  const run = async (args: unknown[]) => {
    const emails: Promise<number>[] = [];
    const r = await runAction("runScheduledJobs", args, { userId: null }, (created) => void emails.push(emailNotifications(created)));
    await Promise.all(emails);
    if (!r.ok) throw new Error(r.error);
    return r.data as number;
  };
  try {
    return await run([]);
  } catch (e) {
    problem("lessons, all together:", e);
  }
  let done = 0;
  const due = await (await db()).find("bookings", dueBookings(), { limit: 500, projection: { id: 1 } });
  for (const b of due) {
    try {
      done += await run([b.id]);
    } catch (e) {
      problem("lesson", b.id, e);
    }
  }
  return done;
}

/** Checks past their date (two years after approval) lose their badge, and the tutor is asked to renew. */
async function expireVerifications(): Promise<number> {
  const d = await db();
  const due = await d.find("verification_requests", { status: "verified", expires_at: { $ne: null, $lt: nowIso() } }, { limit: 200, projection: { id: 1 } });
  const emails: Promise<number>[] = [];
  for (const v of due) await runAction("expireVerification", [v.id], { userId: null }, (created) => void emails.push(emailNotifications(created)));
  await Promise.all(emails);
  return due.length;
}

async function finishPayments(): Promise<number> {
  const emails: Promise<number>[] = [];
  const onNotified = (created: AppNotification[]) => void emails.push(emailNotifications(created));
  const { tried, failedCaptures } = await retryHoldOps();
  for (const f of failedCaptures) await runAction("markPaymentFailed", [f.bookingId, f.reason], { userId: null }, onNotified);
  const orders = (await finishStuckOrders(onNotified)) + (await checkOpenOrders(onNotified));
  await Promise.all(emails);
  return tried + orders;
}

/** The free plan's credits, once every 30 days (paid plans add theirs with each payment). Looked at once a day. */
async function addMonthlyCredits(): Promise<number> {
  const d = await db();
  const key = "monthly_credits";
  await d.updateOne("platform_settings", { _id: key }, { $setOnInsert: { key, value: { lastRunAt: "1970-01-01T00:00:00.000Z" }, updated_at: nowIso() } }, { upsert: true });
  if (!(await d.updateOne("platform_settings", { _id: key, "value.lastRunAt": { $lt: ago(24 * 3600) } }, { $set: { value: { lastRunAt: nowIso() }, updated_at: nowIso() } }))) return 0;
  const due = await d.aggregate<{ _id: string }>("lead_transactions", [
    { $match: { reason: /monthly credits$/ } },
    { $group: { _id: "$tutor_id", last: { $max: "$created_at" } } },
    { $match: { last: { $lt: ago(30 * 24 * 3600) } } },
  ]);
  // The action looks again at the plan, the account and the last time.
  for (const t of due) await runAction("grantMonthlyCredits", [t._id], { userId: null }).catch((e) => problem("monthly credits", t._id, e));
  return due.length;
}

/**
 * Accounts that are suspended (also the ones the class protection paused on its own): their lessons starting
 * within a day are cancelled and refunded, and their open jobs paused, so nobody waits for them. A suspension by
 * staff does this for all their lessons at once (setUserStatus).
 */
async function closeSuspendedAccounts(): Promise<number> {
  const d = await db();
  const suspended = await d.find("users", { status: "suspended" }, { projection: { id: 1, tutor_id: 1 } });
  if (!suspended.length) return 0;
  const ids = suspended.map((u) => u.id as string);
  const tutorIds = suspended.map((u) => u.tutor_id as string | null).filter((t): t is string => !!t);
  const [lessons, jobs] = await Promise.all([
    d.find("bookings", { status: { $in: ["pending", "confirmed"] }, start_utc: { $gt: nowIso(), $lte: fromNow(24 * 3600) }, $or: [{ booker_id: { $in: ids } }, { tutor_id: { $in: tutorIds } }] }, { projection: { booker_id: 1, tutor_id: 1 } }),
    d.find("requirements", { status: "published", owner_id: { $in: ids } }, { projection: { owner_id: 1 } }),
  ]);
  const due = suspended.filter((u) => lessons.some((b) => b.booker_id === u.id || (!!u.tutor_id && b.tutor_id === u.tutor_id)) || jobs.some((r) => r.owner_id === u.id));
  const emails: Promise<number>[] = [];
  for (const u of due) {
    await runAction("closeSuspendedAccount", [u.id], { userId: null }, (created) => void emails.push(emailNotifications(created))).catch((e) => problem("suspended account", u.id, e));
  }
  await Promise.all(emails);
  return due.length;
}

export async function runScheduler(): Promise<number> {
  const closedAccounts = await closeSuspendedAccounts().catch((e) => (problem("suspended accounts", e), 0));
  const lessons = await runLessonJobs();
  // Live classrooms of finished lessons are closed, so a room can't be kept open after the lesson.
  const closed = await closeFinishedClassrooms().catch((e) => (problem("classrooms", e), 0));
  // Tutors outside the US whose city couldn't be placed on the map when they saved it (a few per run).
  const unplaced = await db()
    .then((d) => d.find("tutors", { country: { $nin: [null, "US"] }, lat: 0, lng: 0, city: { $nin: [null, ""] } }, { limit: 5, projection: { id: 1 } }))
    .catch(() => []);
  for (const t of unplaced) await placeTutor(t.id as string);
  // The same for open jobs (the newest first; a place that can't be found isn't tried for ever).
  const jobs = await db()
    .then((d) => d.find("requirements", { status: "published", country: { $nin: [null, "US"] }, lat: null, city: { $nin: [null, ""] }, published_at: { $gt: ago(60 * 24 * 3600) } }, { sort: { published_at: -1 }, limit: 5, projection: { id: 1 } }))
    .catch(() => []);
  for (const r of jobs) await placeJob(r.id as string);
  // Card / UPI refunds that couldn't be sent to Stripe / Razorpay when they were made (each is sent once, never twice).
  const canPay = env.stripeSecretKey || (env.razorpayKeyId && env.razorpayKeySecret) || env.paymentProvider === "demo";
  const refunds = canPay ? await retryPendingRefunds().catch((e) => (problem("refunds", e), 0)) : 0;
  // Payments that stopped half way: held cards still to take or let go, and orders that were never finished.
  const payments = canPay ? await finishPayments().catch((e) => (problem("payments", e), 0)) : 0;
  const expired = await expireVerifications().catch((e) => (problem("verification dates", e), 0));
  // Class audio pauses whose time is up (the person's own page normally ends them first), and protection
  // records older than the retention period (Admin → Chat safety → Settings).
  const lifted = await liftExpiredRestrictions().catch((e) => (problem("restrictions", e), 0));
  const forgotten = await forgetOldSafetyRecords().catch((e) => (problem("retention", e), 0));
  // New tutors and jobs for people's saved searches (at once, daily or weekly, as each person chose).
  const alerts = await checkSearchAlerts().catch((e) => (problem("search alerts", e), 0));
  const credits = await addMonthlyCredits().catch((e) => (problem("monthly credits", e), 0));
  // Lessons completed and response time on tutor profiles (and the Top tutor badge). After everything people wait for: it reads a lot.
  const stats = await refreshTutorStats().catch((e) => (problem("tutor stats", e), 0));
  // Once a day: uploads that were never attached to a message, homework, job or profile.
  await removeUnattachedFiles().catch((e) => problem("files", e));
  await forgetOldErrors().catch((e) => problem("old errors", e));
  // The quick copy of the subject catalog, made again once a day.
  await db().then(checkCatalogCopy).catch((e) => problem("catalog copy", e));
  return closedAccounts + lessons + closed + refunds + payments + lifted + forgotten + stats + alerts + expired + credits;
}

export async function maybeRunScheduler(): Promise<void> {
  try {
    const d = await db();
    await d.updateOne("platform_settings", { _id: "scheduler" }, { $setOnInsert: { key: "scheduler", value: { lastRunAt: "1970-01-01T00:00:00.000Z" }, updated_at: nowIso() } }, { upsert: true });
    // Only one instance moves lastRunAt forward (the old time is part of the filter), and only that one runs the jobs.
    const claimed = await d.updateOne("platform_settings", { _id: "scheduler", "value.lastRunAt": { $lt: ago(5 * 60) } }, { $set: { value: { lastRunAt: nowIso() }, updated_at: nowIso() } });
    if (claimed) await runScheduler();
  } catch (e) {
    problem("run", e);
  }
}
