import "server-only";

/** TEMPORARY: how long reads took in the latest request, for the Server-Timing header of /api/state. */
export const readTimings: string[] = [];

/** Adds one entry, keeping at most the 50 newest (actions and the scheduler add entries but never empty the list). */
export function noteTiming(entry: string): void {
  if (readTimings.push(entry) > 50) readTimings.splice(0, readTimings.length - 50);
}
