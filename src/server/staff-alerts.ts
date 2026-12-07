import "server-only";
import type { Permission } from "@/lib/types";
import { db, nowIso } from "./db";

/*
 * In-app alerts to staff for things that happen outside the action engine (sign-ups, the live class).
 * They count on the admin sidebar item their link opens (src/lib/nav-sections.ts) and are never emailed.
 * Actions use notifyStaff in src/lib/domain/actions.ts, with the same rules.
 */

const rid = () => `ntf_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

/**
 * Tells active staff with `perm`. One unread alert per link: a repeat (the same person again) refreshes
 * it instead of adding another. Never throws: an alert must not break what the person was doing.
 */
export async function alertStaff(perm: Permission, n: { title: string; body: string; href: string }, except?: string): Promise<void> {
  try {
    const d = await db();
    const staff = await d.find("users", { status: "active", role: { $in: ["admin", "support"] }, permissions: perm, id: { $ne: except ?? "" } }, { projection: { id: 1 } });
    for (const s of staff) {
      const hit = await d.updateMany("notifications", { user_id: s.id, type: "staff", read: false, href: n.href }, { $set: { title: n.title, body: n.body, created_at: nowIso() } });
      if (!hit) {
        const id = rid();
        await d.insertOne("notifications", { _id: id, id, user_id: s.id, type: "staff", title: n.title, body: n.body, href: n.href, created_at: nowIso(), read: false });
      }
    }
  } catch (e) {
    console.error("[staff-alert]", (e as Error)?.message);
  }
}

/** "Riley S." */
export const shortName = (first: unknown, last: unknown) => `${String(first ?? "").trim()} ${String(last ?? "").trim().charAt(0)}${String(last ?? "").trim() ? "." : ""}`.trim() || "Someone";
