import "server-only";
import { DEFAULT_NOTIFICATION_PREFS } from "@/lib/domain/data";
import type { AppNotification, NotificationPrefs, NotificationType } from "@/lib/types";
import { SITE } from "@/lib/site";
import { ago, db } from "./db";
import { emailReady, escapeHtml, sendEmails } from "./email";
import { env } from "./env";

/*
 * Email copies of in-app notifications. Sent after the change that created them is saved, only to
 * accounts with a confirmed email that are active, and only for the groups the person left switched on
 * in Notifications → Email (account and security notices always go out).
 */

const GROUP: Record<NotificationType, keyof NotificationPrefs | "account" | "in_app_only"> = {
  message: "messages",
  application: "jobs",
  application_status: "jobs",
  job_match: "jobs",
  tutor_match: "jobs",
  booking_request: "bookings",
  booking_confirmed: "bookings",
  booking_cancelled: "bookings",
  booking_rescheduled: "bookings",
  reminder: "reminders",
  payment: "payments",
  refund: "payments",
  payout: "payments",
  homework: "progress",
  progress: "progress",
  review_request: "progress",
  announcement: "marketing",
  verification: "account",
  security: "account",
  // Staff see these in the admin sidebar and bell; an email for every new booking or blocked message would be noise.
  staff: "in_app_only",
};

type Recipient = { id: string; email: string; firstName: string; prefs: NotificationPrefs };

async function recipients(userIds: string[]): Promise<Map<string, Recipient>> {
  const d = await db();
  const [rows, prefs] = await Promise.all([
    d.find("users", { id: { $in: userIds }, email_verified: true, status: "active", email: { $gt: "" } }, { projection: { id: 1, email: 1, first_name: 1 } }),
    d.find("notification_prefs", { user_id: { $in: userIds } }, { projection: { user_id: 1, prefs: 1 } }),
  ]);
  const prefsOf = new Map(prefs.map((p) => [String(p.user_id), p.prefs as Partial<NotificationPrefs> | null]));
  return new Map(
    rows.map((r) => [String(r.id), { id: String(r.id), email: String(r.email), firstName: String(r.first_name), prefs: { ...DEFAULT_NOTIFICATION_PREFS, ...(prefsOf.get(String(r.id)) ?? {}) } }]),
  );
}

/** One email per chat thread burst: skip when an earlier message notice is still unread from the last 30 minutes. */
async function recentlyEmailedMessages(list: AppNotification[]): Promise<Set<string>> {
  const ids = list.filter((n) => n.type === "message").map((n) => n.id);
  if (!ids.length) return new Set();
  const d = await db();
  const saved = await d.find("notifications", { id: { $in: ids } }, { projection: { id: 1, user_id: 1 } });
  if (!saved.length) return new Set();
  const earlier = await d.distinct("notifications", "user_id", {
    user_id: { $in: [...new Set(saved.map((n) => n.user_id))] }, type: "message", read: false, id: { $nin: ids }, created_at: { $gt: ago(30 * 60) },
  });
  const waiting = new Set(earlier.map(String));
  return new Set(saved.filter((n) => waiting.has(String(n.user_id))).map((n) => String(n.id)));
}

export async function emailNotifications(list: AppNotification[], origin = env.siteUrl): Promise<number> {
  if (!list.length || !emailReady()) return 0;
  try {
    const people = await recipients([...new Set(list.map((n) => n.userId))]);
    const skip = await recentlyEmailedMessages(list);
    const settings = origin ? `${origin}/dashboard/notifications` : "";
    const messages = list.flatMap((n) => {
      const to = people.get(n.userId);
      const group = GROUP[n.type] ?? "account";
      if (!to || skip.has(n.id) || group === "in_app_only" || (group !== "account" && !to.prefs[group]?.email)) return [];
      const link = n.href && origin ? `${origin}${n.href}` : "";
      const footer = group === "account" ? `You're getting this because it's about your ${SITE.name} account.` : `Change which emails you get: ${settings || "Notifications in your dashboard"}`;
      return [
        {
          to: to.email,
          subject: n.title,
          text: `Hi ${to.firstName},\n\n${n.body}${link ? `\n\nOpen in ${SITE.name}: ${link}` : ""}\n\n—\n${footer}`,
          html: `<p>Hi ${escapeHtml(to.firstName)},</p><p>${escapeHtml(n.body)}</p>${link ? `<p><a href="${escapeHtml(link)}">Open in ${SITE.name}</a></p>` : ""}<hr><p style="color:#666;font-size:12px">${
            group === "account" ? escapeHtml(footer) : settings ? `<a href="${escapeHtml(settings)}">Change which emails you get</a>` : "Change which emails you get under Notifications in your dashboard."
          }</p>`,
        },
      ];
    });
    return await sendEmails(messages);
  } catch (e) {
    console.error("[email] notifications", e);
    return 0;
  }
}
