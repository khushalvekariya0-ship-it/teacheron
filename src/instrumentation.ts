import type { Instrumentation } from "next";

/*
 * Runs once when a Next.js server starts. On a long-running Node server (`next start` on a VPS) it starts
 * the scheduled jobs that GET /api/cron runs (lesson reminders, finishing past lessons, expiring requests,
 * closing classrooms, refund retries…): every 10 minutes, the first about a minute after start. A run
 * never starts while the previous one is still going, and errors are logged, never thrown.
 *
 * Not started on Vercel (Vercel Cron calls /api/cron instead, see vercel.json), in the Edge runtime, while
 * building, or when SCHEDULER=off (e.g. when several server processes share one database and another one
 * runs the jobs, or an external cron calls /api/cron).
 */

const EVERY_MS = 10 * 60_000;
const FIRST_AFTER_MS = 60_000;

const state = globalThis as unknown as { __tutorlinkSchedulerTimer?: boolean };

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.VERCEL || process.env.SCHEDULER === "off") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  // Once per process, even if register runs again (development reloads).
  if (state.__tutorlinkSchedulerTimer) return;
  state.__tutorlinkSchedulerTimer = true;

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const started = Date.now();
    try {
      // Imported here, not at the top: server-only code (the database, the action engine) loads only in
      // the Node.js runtime, and only when the first run is due.
      const { runScheduler } = await import("./server/scheduler");
      const processed = await runScheduler();
      if (processed) console.info(`[scheduler] ${processed} change(s) in ${Date.now() - started} ms`);
    } catch (e) {
      console.error("[scheduler] run failed", e);
      await import("./server/error-log").then((m) => m.reportError("scheduler", e)).catch(() => {});
    } finally {
      running = false;
    }
  };

  setTimeout(() => {
    void tick();
    setInterval(() => void tick(), EVERY_MS).unref();
  }, FIRST_AFTER_MS).unref();
}

/** Errors while showing a page or in a route that doesn't catch its own (Admin → Site errors). */
export const onRequestError: Instrumentation.onRequestError = async (e, _request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { reportError } = await import("./server/error-log");
  await reportError(context.routePath, e);
};
