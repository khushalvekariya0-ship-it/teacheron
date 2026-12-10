import "server-only";

/** TEMPORARY: how long reads took in the latest request, for the Server-Timing header of /api/state. */
export const readTimings: string[] = [];
