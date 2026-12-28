import "server-only";
import { createHash } from "node:crypto";
import { after } from "next/server";
import { SITE } from "@/lib/site";
import type { SiteError } from "@/lib/site-errors";
import { ago, db, nowIso } from "./db";
import { escapeHtml, sendEmail } from "./email";
import { env, NotConfiguredError } from "./env";
import { alertStaff } from "./staff-alerts";

/*
 * Error monitoring: unexpected errors on the server and in people's browsers are kept in `error_logs`, one document
 * per kind of error with how often it happened (Admin → Site errors, settings.manage). A new kind, or one that
 * comes back after it was marked fixed, alerts staff in the app; a server one is also emailed, at most 5 an hour.
 *
 * Nothing personal is kept: emails, numbers, tokens and everything after "?" are taken out of the text first.
 * Errors not seen for 30 days are removed by the scheduler (forgetOldErrors).
 */

const KEEP_DAYS = 30;
const EMAILS_PER_HOUR = 5;
/** Anyone can report a browser error, so new kinds are limited; known ones are still counted. */
const NEW_BROWSER_ERRORS_PER_HOUR = 30;

export function scrub(s: string): string {
  return s
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, "[login]@")
    .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+\.[a-z]{2,}/gi, "[email]")
    .replace(/(\/[^\s?"'()]*)\?[^\s"')]*/g, "$1")
    .replace(/\b(?=[\w-]*\d)[\w-]{20,}\b/g, "[id]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]");
}

type Report = { source: SiteError["source"]; where: string; name: string; message: string; stack?: string; digest?: string };

/** The same error with other numbers or ids in it is the same kind. */
export const fingerprint = (r: Pick<Report, "source" | "where" | "name" | "message">) =>
  createHash("sha1").update([r.source, r.where, r.name, r.message.replace(/\[(?:id|number|email)\]|\d+/g, "#")].join("|")).digest("hex").slice(0, 16);

const store = globalThis as unknown as { __tutorlinkErrors?: { minute: number; saved: number; downMailedAt: number } };
const state = (store.__tutorlinkErrors ??= { minute: 0, saved: 0, downMailedAt: 0 });

async function email(title: string, lines: string[], href: string) {
  const link = env.siteUrl ? `${env.siteUrl}${href}` : "";
  return sendEmail({
    to: SITE.supportEmail,
    subject: `[${SITE.name}] ${title}`,
    text: `${lines.join("\n")}${link ? `\n\n${link}` : ""}`,
    html: `${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}${link ? `<p><a href="${escapeHtml(link)}">Open Site errors</a></p>` : ""}`,
  });
}

export async function saveError(input: Report): Promise<void> {
  // A storm of errors must not become a storm of database writes.
  const minute = Math.floor(Date.now() / 60_000);
  if (state.minute !== minute) Object.assign(state, { minute, saved: 0 });
  if (++state.saved > 60) return;

  const r: Report = { ...input, where: scrub(input.where).slice(0, 200), name: scrub(input.name).slice(0, 80), message: scrub(input.message).slice(0, 500), stack: input.stack ? scrub(input.stack).slice(0, 3000) : undefined };
  const id = `err_${fingerprint(r)}`;
  try {
    const d = await db();
    const known = await d.findOne("error_logs", { id }, { projection: { status: 1 } });
    if (!known && r.source === "browser" && (await d.count("error_logs", { source: "browser", first_at: { $gt: ago(3600) } })) >= NEW_BROWSER_ERRORS_PER_HOUR) return;
    const before = await d.findOneAndUpdate(
      "error_logs",
      { _id: id },
      {
        $set: { id, source: r.source, where: r.where, name: r.name, message: r.message, stack: r.stack ?? null, digest: r.digest ?? null, last_at: nowIso(), status: "open" },
        $setOnInsert: { first_at: nowIso() },
        $inc: { count: 1 },
      },
      { upsert: true, returnBefore: true },
    );
    if (before && before.status !== "fixed") return;
    const title = before ? "An error marked fixed came back" : r.source === "server" ? "New error on the site" : "New error in someone's browser";
    const href = `/admin/errors?id=${id}`;
    await alertStaff("settings.manage", { title, body: `${r.where}: ${r.message}`.slice(0, 200), href });
    if (r.source === "server" && (await d.count("error_logs", { emailed_at: { $gt: ago(3600) } })) < EMAILS_PER_HOUR) {
      await d.updateOne("error_logs", { id }, { $set: { emailed_at: nowIso() } });
      await email(title, [`Where: ${r.where}`, `${r.name}: ${r.message}`], href);
    }
  } catch (e) {
    console.error("[error-log] couldn't save an error:", (e as Error)?.message);
    // The database itself is down: nothing can be saved, so say so by email, once an hour per server.
    if (r.source === "server" && Date.now() - state.downMailedAt > 3_600_000) {
      state.downMailedAt = Date.now();
      await email("The site can't reach its database", ["Pages and saving may not be working.", `Last error: ${r.where}: ${r.message}`], "/api/health").catch(() => {});
    }
  }
}

/** Records an unexpected server error. Never throws; awaiting it is optional (see noteError). */
export async function reportError(where: string, e: unknown, digest?: string): Promise<void> {
  if (e instanceof NotConfiguredError) return;
  const err = e instanceof Error ? e : new Error(typeof e === "string" ? e : JSON.stringify(e) ?? "Unknown error");
  const code = digest ?? (err as { digest?: string }).digest;
  // Next.js uses errors for redirects, "not found" and leaving static rendering: nothing is wrong.
  if (typeof code === "string" && /^(NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_)/.test(code)) return;
  await saveError({ source: "server", where, name: err.name, message: err.message || "(no message)", stack: err.stack, digest: code }).catch(() => {});
}

/** The same, from code that answers a request: runs after the answer, so nobody waits for it. */
export function noteError(where: string, e: unknown): void {
  try {
    after(() => reportError(where, e));
  } catch {
    // Not inside a request (the scheduler's own timer).
    void reportError(where, e);
  }
}

export async function listErrors(): Promise<SiteError[]> {
  const rows = await (await db()).find("error_logs", {}, { sort: { last_at: -1 }, limit: 300 });
  return rows.map((r) => ({
    id: String(r.id), source: r.source === "browser" ? "browser" : "server", where: String(r.where), name: String(r.name), message: String(r.message), stack: (r.stack as string) ?? undefined,
    digest: (r.digest as string) ?? undefined, count: Number(r.count), firstAt: String(r.first_at), lastAt: String(r.last_at), status: r.status === "fixed" ? "fixed" : "open",
  }));
}

export const setErrorStatus = async (id: string, status: SiteError["status"]): Promise<boolean> => (await (await db()).updateOne("error_logs", { id }, { $set: { status } })) > 0;

export const forgetOldErrors = async (): Promise<number> => (await db()).deleteMany("error_logs", { last_at: { $lt: ago(KEEP_DAYS * 86_400) } });
