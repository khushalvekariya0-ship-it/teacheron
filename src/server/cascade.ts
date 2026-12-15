import "server-only";
import type { Q, Tx } from "./db";

/*
 * The foreign keys of the old Postgres schema, kept by hand: deleting a row also deletes the rows that
 * belonged to it ("cascade") or clears the field that pointed at it ("set null"). Every delete of a
 * parent row goes through deleteCascade.
 */

type Rule = { table: string; column: string; key?: string; action: "cascade" | "null" };

/** parent table → [the parent's key field, the rows that point at it]. */
const RULES: Record<string, { key: string; children: Rule[] }> = {
  users: {
    key: "id",
    children: [
      { table: "login_events", column: "user_id", action: "cascade" },
      { table: "parental_consent_tokens", column: "user_id", action: "cascade" },
      { table: "children", column: "parent_id", action: "cascade" },
      { table: "student_profiles", column: "user_id", action: "cascade" },
      { table: "notification_prefs", column: "user_id", action: "cascade" },
      { table: "onboarding_drafts", column: "user_id", action: "cascade" },
      { table: "favorites", column: "user_id", action: "cascade" },
      { table: "saved_searches", column: "user_id", action: "cascade" },
      { table: "requirements", column: "owner_id", action: "cascade" },
      { table: "saved_jobs", column: "user_id", action: "cascade" },
      { table: "notifications", column: "user_id", action: "cascade" },
      { table: "contact_flags", column: "user_id", action: "cascade" },
      { table: "password_resets", column: "user_id", action: "cascade" },
      { table: "email_codes", column: "user_id", action: "cascade" },
      { table: "mfa_recovery_codes", column: "user_id", action: "cascade" },
      { table: "payment_orders", column: "user_id", action: "cascade" },
      { table: "class_restrictions", column: "user_id", action: "cascade" },
      { table: "safety_appeals", column: "user_id", action: "cascade" },
      { table: "auth_accounts", column: "user_id", action: "cascade" },
      { table: "auth_identities", column: "user_id", action: "cascade" },
      { table: "auth_sessions", column: "user_id", action: "cascade" },
      { table: "mfa_factors", column: "user_id", action: "cascade" },
      { table: "contact_messages", column: "user_id", action: "null" },
      { table: "payouts", column: "recorded_by", action: "null" },
      { table: "class_attendance", column: "user_id", action: "null" },
    ],
  },
  tutors: {
    key: "id",
    children: [
      { table: "subscriptions", column: "tutor_id", action: "cascade" },
      { table: "lead_transactions", column: "tutor_id", action: "cascade" },
      { table: "verification_requests", column: "tutor_id", action: "cascade" },
      { table: "payouts", column: "tutor_id", action: "cascade" },
      { table: "payout_accounts", column: "tutor_id", action: "cascade" },
      { table: "favorites", column: "tutor_id", action: "cascade" },
      { table: "applications", column: "tutor_id", action: "cascade" },
      { table: "reviews", column: "tutor_id", action: "cascade" },
      { table: "learning_goals", column: "tutor_id", action: "cascade" },
      { table: "progress_notes", column: "tutor_id", action: "cascade" },
      { table: "homework", column: "tutor_id", action: "cascade" },
      { table: "users", column: "tutor_id", action: "null" },
    ],
  },
  requirements: {
    key: "id",
    children: [
      { table: "saved_jobs", column: "requirement_id", action: "cascade" },
      { table: "applications", column: "requirement_id", action: "cascade" },
    ],
  },
  saved_searches: { key: "id", children: [{ table: "search_alerts", column: "search_id", action: "cascade" }] },
  bookings: {
    key: "id",
    children: [
      { table: "class_sessions", column: "booking_id", action: "cascade" },
      { table: "class_guests", column: "booking_id", action: "cascade" },
      { table: "class_boards", column: "booking_id", action: "cascade" },
      { table: "board_push_codes", column: "booking_id", action: "cascade" },
      { table: "class_restrictions", column: "booking_id", action: "cascade" },
      { table: "class_attendance", column: "booking_id", action: "cascade" },
    ],
  },
  conversations: { key: "id", children: [{ table: "messages", column: "conversation_id", action: "cascade" }] },
  board_push_codes: { key: "code", children: [{ table: "board_pushes", column: "code", action: "cascade" }] },
  password_resets: { key: "id", children: [{ table: "email_codes", column: "reset_id", action: "cascade" }] },
  contact_flags: { key: "id", children: [{ table: "safety_appeals", column: "flag_id", action: "null" }] },
  class_restrictions: { key: "id", children: [{ table: "safety_appeals", column: "restriction_id", action: "null" }] },
};

/** What has to happen to other rows when these rows of `table` go (they are not deleted here). */
export async function cascadeFrom(tx: Tx, table: string, keys: string[]): Promise<void> {
  const rule = RULES[table];
  if (!rule || !keys.length) return;
  for (const child of rule.children) {
    if (child.action === "null") await tx.updateMany(child.table, { [child.column]: { $in: keys } }, { $set: { [child.column]: null } });
    else await deleteCascade(tx, child.table, { [child.column]: { $in: keys } });
  }
}

/** Deletes the matching rows of `table` and everything that belonged to them. Returns how many rows of `table` went. */
export async function deleteCascade(tx: Tx, table: string, filter: Q): Promise<number> {
  const rule = RULES[table];
  if (!rule) return tx.deleteMany(table, filter);
  const keys = (await tx.find(table, filter, { projection: { [rule.key]: 1 } })).map((r) => String(r[rule.key]));
  if (!keys.length) return 0;
  await cascadeFrom(tx, table, keys);
  return tx.deleteMany(table, { [rule.key]: { $in: keys } });
}
