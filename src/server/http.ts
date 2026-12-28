import "server-only";
import { NotConfiguredError } from "./env";
import { noteError } from "./error-log";

/** JSON response that is never cached (it carries per-account data). */
export function json(body: unknown, init?: ResponseInit) {
  return Response.json(body, { ...init, headers: { "Cache-Control": "private, no-store", ...init?.headers } });
}

/**
 * The visitor's IP address, for rate limits and the login history. Only what the site's own proxy wrote is
 * trusted: the LAST entry of X-Forwarded-For, which the proxy adds (nginx appends the connecting address,
 * Caddy and Vercel replace the header with it). Earlier entries are whatever the browser sent, so they could
 * be made up to get round the limits. X-Real-IP is only a fallback. See docs/MONGODB_SETUP.md for nginx.
 */
export function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
  return forwarded?.at(-1) || request.headers.get("x-real-ip")?.trim() || "unknown";
}

/**
 * Requests that change data must come from this site. Auth cookies are SameSite=Lax already; this is
 * a second check against cross-site form posts.
 */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.headers.get("sec-fetch-site") !== "cross-site";
  try {
    return new URL(origin).host === (request.headers.get("x-forwarded-host") ?? request.headers.get("host"));
  } catch {
    return false;
  }
}

/* In-memory sliding-window limiter, per server instance. */
const store = globalThis as unknown as { __tutorlinkRate?: Map<string, number[]> };
const hits = (store.__tutorlinkRate ??= new Map<string, number[]>());

export function rateLimit(key: string, max: number, windowMs: number): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000)) };
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) for (const [k, times] of hits) if (times.every((t) => now - t >= windowMs)) hits.delete(k);
  return { ok: true };
}

export function tooMany(retryAfterSec: number) {
  return json({ ok: false, error: "Too many attempts. Please wait a moment and try again." }, { status: 429, headers: { "Retry-After": String(retryAfterSec) } });
}

export async function readJson<T = unknown>(request: Request, maxBytes = 3_000_000): Promise<T | null> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > maxBytes) return null;
  try {
    const text = await request.text();
    if (text.length > maxBytes) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** Turns unexpected errors into a safe response; details go to the server log and Admin → Site errors only. */
export function serverError(e: unknown, where: string) {
  if (e instanceof NotConfiguredError) return json({ ok: false, error: e.message, notConfigured: true }, { status: 503 });
  console.error(`[${where}]`, e);
  noteError(where, e);
  if (databaseBusy(e)) return json({ ok: false, error: "The site is very busy for a moment. Please try again in a few seconds.", busy: true }, { status: 503, headers: { "retry-after": "5" } });
  return json({ ok: false, error: "Something went wrong on our side. Please try again." }, { status: 500 });
}

/** The database couldn't give this request a connection (pooler full, too many connections, timed out connecting). */
function databaseBusy(e: unknown) {
  const { code, message } = (e ?? {}) as { code?: string; message?: string };
  return code === "EMAXCONNSESSION" || code === "53300" || code === "CONNECT_TIMEOUT" || /max clients reached|too many (clients|connections)/i.test(message ?? "");
}
