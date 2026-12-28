/*
 * Errors in people's browsers, sent to POST /api/errors (Admin → Site errors). Used by the error pages and by
 * src/instrumentation-client.ts. Never throws, and sends at most 5 different errors per page load.
 */

export interface SiteError {
  id: string;
  source: "server" | "browser";
  /** The API route, page or job it happened in. */
  where: string;
  name: string;
  message: string;
  stack?: string;
  /** Next.js's reference, shown to people on the error page. */
  digest?: string;
  count: number;
  firstAt: string;
  lastAt: string;
  status: "open" | "fixed";
}

/** Not the site's fault: lost connections, browser extensions, cancelled requests, and harmless browser notices. */
const NOISE = /ResizeObserver loop|^Script error\.?$|Failed to fetch|Load failed|NetworkError|network error|aborted|AbortError|NotAllowedError|chrome-extension:|moz-extension:|safari-web-extension:/i;
export const isNoise = (name: string, message: string, stack = "") => NOISE.test(`${name}: ${message}`) || NOISE.test(message) || /(chrome|moz|safari-web)-extension:/.test(stack);

const sent = new Set<string>();

export function reportBrowserError(e: unknown): void {
  try {
    const err = e as { name?: unknown; message?: unknown; stack?: unknown; digest?: unknown } | null;
    const name = String(err?.name ?? "Error");
    const message = String(err?.message ?? e ?? "").slice(0, 500);
    const stack = typeof err?.stack === "string" ? err.stack.slice(0, 3000) : undefined;
    if (!message || isNoise(name, message, stack) || sent.has(message) || sent.size >= 5) return;
    sent.add(message);
    const digest = typeof err?.digest === "string" ? err.digest.slice(0, 100) : undefined;
    void fetch("/api/errors", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, message, stack, digest, path: location.pathname }), keepalive: true, credentials: "same-origin" }).catch(() => {});
  } catch {
    /* reporting an error must never cause one */
  }
}
