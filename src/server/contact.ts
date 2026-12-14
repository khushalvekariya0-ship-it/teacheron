import "server-only";
import { CONTACT_ROLES, CONTACT_TOPICS, type ContactInput, type ContactMessage, type ContactStatus } from "@/components/content/contact-schema";
import { SITE } from "@/lib/site";
import { resetLinkOrigin } from "@/lib/site-url";
import { auditDirect } from "./auth";
import { ago, db, nowIso } from "./db";
import { emailReady, escapeHtml, sendEmail } from "./email";
import { env } from "./env";
import { alertStaff } from "./staff-alerts";

/*
 * Messages from the public contact form. Each one is saved in `contact_messages` (Admin → Messages) and
 * emailed to the support address, with the sender as the reply address.
 *
 * Anyone can type any email address into the form, so the confirmation sent to that address never repeats
 * what was typed (the form would become a way to send messages to strangers) and is limited per address.
 * The mailbox also sends sign-up codes: past HOURLY_EMAILS messages an hour, new ones are only saved.
 */

const HOURLY_EMAILS = 30;
const CONFIRMATIONS_PER_ADDRESS = 3;

type Incoming = Omit<ContactInput, "website"> & { userId?: string };

const label = (list: readonly { value: string; label: string }[], value: string) => list.find((o) => o.value === value)?.label ?? value;
/** One line, for subjects. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function newTicket(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `TL-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

/** The copy for the support mailbox. Reply goes to the sender. */
function supportEmail(m: Incoming, id: string | null, ticket: string) {
  const topic = label(CONTACT_TOPICS, m.topic);
  const origin = resetLinkOrigin(env.siteUrl);
  const link = id && origin ? `${origin}/admin/messages?id=${id}` : "";
  const facts: [string, string][] = [
    ["From", `${oneLine(m.name)} <${m.email}>`],
    ["They are", label(CONTACT_ROLES, m.role)],
    ["Topic", topic],
    ["Reference", ticket],
  ];
  return {
    to: SITE.supportEmail,
    replyTo: m.email,
    subject: `${m.topic === "safety" ? "[SAFETY] " : ""}${topic}: ${oneLine(m.name)} (${ticket})`,
    text: `${facts.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${m.message}\n\n—\nPress Reply to answer them.${link ? ` Then mark it answered: ${link}` : ""}`,
    html: `<p>${facts.map(([k, v]) => `<b>${k}:</b> ${escapeHtml(v)}`).join("<br>")}</p><p style="white-space:pre-wrap;border-left:3px solid #ccc;padding-left:12px">${escapeHtml(m.message)}</p><hr><p style="color:#666;font-size:12px">Press Reply to answer them.${link ? ` Then <a href="${escapeHtml(link)}">mark it answered</a>.` : ""}</p>`,
  };
}

function confirmationEmail(to: string, ticket: string) {
  const lines = [
    `We got your message to ${SITE.name}. Your reference is ${ticket}.`,
    "Our team will read it and reply to this address. To add something, reply to this email and keep the reference in the subject.",
  ];
  const footer = "Didn't write to us? Someone may have typed your address by mistake, and you can ignore this email.";
  return {
    to,
    replyTo: SITE.supportEmail,
    subject: `We got your message (${ticket})`,
    text: `Hello,\n\n${lines.join("\n\n")}\n\n—\n${footer}`,
    html: `<p>Hello,</p>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}<hr><p style="color:#666;font-size:12px">${escapeHtml(footer)}</p>`,
  };
}

export type Received = {
  ticketId: string;
  /** Whether the sender gets a confirmation by email. */
  confirmation: boolean;
  /** Alerts and emails, to run after the answer. */
  deliver: () => Promise<void>;
};

/** Saves a message (or, when the database can't, emails it straight away). Null when neither worked. */
export async function receiveContactMessage(input: Incoming): Promise<Received | null> {
  const m = { ...input, email: input.email.toLowerCase() };
  const ticket = newTicket();
  const id = `cm_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

  let lastHour = 0;
  let sameAddress = 0;
  try {
    const d = await db();
    const since = ago(3600);
    [lastHour, sameAddress] = await Promise.all([
      d.count("contact_messages", { created_at: { $gt: since } }),
      d.count("contact_messages", { email: m.email, created_at: { $gt: since } }),
    ]);
    await d.insertOne("contact_messages", {
      _id: id, id, ticket, name: m.name, email: m.email, role: m.role, topic: m.topic, message: m.message,
      user_id: m.userId ?? null, status: "open", emailed: false, handled_by: null, handled_at: null, created_at: nowIso(),
    });
  } catch (e) {
    console.error(`[contact] ${ticket} couldn't be saved:`, (e as Error)?.message);
    const sent = await sendEmail(supportEmail(m, null, ticket));
    return sent.ok ? { ticketId: ticket, confirmation: false, deliver: async () => {} } : null;
  }

  const quiet = lastHour >= HOURLY_EMAILS;
  const confirmation = emailReady() && !quiet && sameAddress < CONFIRMATIONS_PER_ADDRESS;
  return {
    ticketId: ticket,
    confirmation,
    deliver: async () => {
      // In a flood, one alert for the page instead of one for each message.
      await alertStaff("reports.moderate", {
        title: `New message: ${label(CONTACT_TOPICS, m.topic)}`,
        body: `${oneLine(m.name)} wrote through the contact form (${ticket}).`,
        href: quiet ? "/admin/messages" : `/admin/messages?id=${id}`,
      });
      if (quiet || !emailReady()) return;
      const sent = await sendEmail(supportEmail(m, id, ticket));
      if (sent.ok) {
        try {
          await (await db()).updateOne("contact_messages", { id }, { $set: { emailed: true } });
        } catch (e) {
          console.error("[contact]", (e as Error)?.message);
        }
      }
      if (confirmation) await sendEmail(confirmationEmail(m.email, ticket));
    },
  };
}

/* ─── Admin → Messages ─── */

const OPEN_SHOWN = 2000;
const ANSWERED_SHOWN = 500;

/** Every message still waiting, and the latest answered ones. */
export async function contactMessages(): Promise<ContactMessage[]> {
  const d = await db();
  const [open, answered] = await Promise.all([
    d.find("contact_messages", { status: "open" }, { sort: { created_at: -1 }, limit: OPEN_SHOWN }),
    d.find("contact_messages", { status: "answered" }, { sort: { created_at: -1 }, limit: ANSWERED_SHOWN }),
  ]);
  const rows = [...open, ...answered];
  const staffIds = [...new Set(rows.map((r) => r.handled_by).filter(Boolean))];
  const staff = staffIds.length ? await d.find("users", { id: { $in: staffIds } }, { projection: { id: 1, first_name: 1, last_name: 1 } }) : [];
  const nameOf = new Map(staff.map((u) => [String(u.id), `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim()]));
  return rows.map((r) => ({
    id: String(r.id),
    ticket: String(r.ticket),
    name: String(r.name),
    email: String(r.email),
    role: r.role,
    topic: r.topic,
    message: String(r.message),
    status: r.status,
    emailed: !!r.emailed,
    createdAt: String(r.created_at),
    ...(r.user_id ? { userId: String(r.user_id) } : {}),
    ...(r.handled_at ? { handledAt: String(r.handled_at), handledBy: nameOf.get(String(r.handled_by)) || "Staff" } : {}),
  }));
}

/** Marks a message answered, or waiting again. False when there is no such message. */
export async function setContactStatus(staffId: string, id: string, status: ContactStatus): Promise<boolean> {
  const d = await db();
  const row = await d.findOneAndUpdate(
    "contact_messages",
    { id, status: { $ne: status } },
    { $set: status === "answered" ? { status, handled_by: staffId, handled_at: nowIso() } : { status, handled_by: null, handled_at: null } },
  );
  // Already so: nothing changed, nothing to record.
  if (!row) return (await d.count("contact_messages", { id })) > 0;
  await auditDirect(staffId, "contact_message.status", "contact_message", id, { status, reference: String(row.ticket) });
  return true;
}
