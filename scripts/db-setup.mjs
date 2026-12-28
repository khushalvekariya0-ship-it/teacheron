#!/usr/bin/env node
/*
 * Prepares the MongoDB database in MONGODB_URI / MONGODB_DB (read from .env.local): creates every
 * collection and its indexes (the unique ones keep the rules the old Postgres schema enforced) and adds
 * the starting content from scripts/seed.json (subjects, FAQs, blog posts, feature flags). Safe to run
 * again: existing documents are left as they are, and indexes that already exist are kept.
 *
 *   npm run db:migrate            create collections and indexes, add starting content
 *   npm run db:migrate -- --check show what exists, change nothing
 *   node scripts/db-setup.mjs --indexes  only collections and indexes: for a live site, where starting
 *                                        content deleted in the admin must not come back
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, ".env.local"))) process.loadEnvFile(join(root, ".env.local"));

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || "teacheron";
if (!uri) {
  console.error("MONGODB_URI is not set. Add it to .env.local, e.g. MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0");
  process.exit(1);
}
const checkOnly = process.argv.includes("--check");
const indexesOnly = process.argv.includes("--indexes");

const TRIAL_COUNTS = ["pending", "confirmed", "in_progress", "completed", "no_show_student", "no_show_tutor", "payment_failed", "disputed", "refunded"];
const APPLICATION_ACTIVE = ["applied", "viewed", "shortlisted", "contacted", "trial_requested", "hired", "rejected", "closed"];
const DISPUTE_OPEN = ["open", "under_review", "awaiting_information", "escalated"];
const str = { $type: "string" };

/** collection → [keys, options][] */
const INDEXES = {
  users: [
    [{ email: 1 }, { name: "users_email_key", unique: true, partialFilterExpression: { email: { $gt: "" } } }],
    [{ tutor_id: 1 }, { name: "users_tutor_id_key", unique: true, partialFilterExpression: { tutor_id: str } }],
    [{ role: 1, status: 1 }, { name: "users_role" }],
  ],
  auth_accounts: [
    [{ user_id: 1 }, { name: "auth_accounts_user", unique: true }],
    [{ email: 1 }, { name: "auth_accounts_email_key", unique: true, partialFilterExpression: { email: { $gt: "" } } }],
  ],
  auth_flows: [[{ expires_at_date: 1 }, { name: "auth_flows_expire", expireAfterSeconds: 0 }]],
  auth_identities: [
    [{ provider: 1, provider_user_id: 1 }, { name: "auth_identities_provider_key", unique: true }],
    [{ user_id: 1 }, { name: "auth_identities_user" }],
  ],
  auth_sessions: [
    [{ token_hash: 1 }, { name: "auth_sessions_token", unique: true }],
    [{ user_id: 1 }, { name: "auth_sessions_user" }],
    [{ expires_at_date: 1 }, { name: "auth_sessions_expire", expireAfterSeconds: 0 }],
  ],
  mfa_factors: [[{ user_id: 1 }, { name: "mfa_factors_user" }]],
  rate_limits: [[{ expires_at_date: 1 }, { name: "rate_limits_expire", expireAfterSeconds: 0 }]],
  login_events: [[{ user_id: 1, at: -1 }, { name: "login_events_user_at" }], [{ at: -1 }, { name: "login_events_at" }]],
  parental_consent_tokens: [[{ user_id: 1 }, { name: "parental_consent_tokens_user" }], [{ token_hash: 1 }, { name: "parental_consent_tokens_hash" }]],
  children: [[{ parent_id: 1 }, { name: "children_parent" }]],
  subject_categories: [[{ name_lower: 1 }, { name: "subject_categories_name_key", unique: true, partialFilterExpression: { name_lower: str } }]],
  subjects: [
    [{ name_lower: 1 }, { name: "subjects_name_key", unique: true, partialFilterExpression: { name_lower: str } }],
    [{ category: 1, position: 1 }, { name: "subjects_category" }],
  ],
  tutors: [[{ subjects: 1 }, { name: "tutors_subjects" }], [{ slug: 1 }, { name: "tutors_slug" }]],
  lead_transactions: [[{ tutor_id: 1, created_at: -1 }, { name: "lead_transactions_tutor" }]],
  verification_requests: [[{ tutor_id: 1 }, { name: "verification_requests_tutor" }], [{ status: 1, submitted_at: 1 }, { name: "verification_requests_open" }]],
  payouts: [[{ tutor_id: 1, created_at: -1 }, { name: "payouts_tutor" }]],
  favorites: [[{ user_id: 1, position: 1 }, { name: "favorites_user" }]],
  saved_searches: [[{ user_id: 1 }, { name: "saved_searches_user" }], [{ kind: 1, frequency: 1 }, { name: "saved_searches_job_alerts" }]],
  search_alerts: [[{ search_id: 1 }, { name: "search_alerts_search" }]],
  requirements: [[{ owner_id: 1 }, { name: "requirements_owner" }], [{ status: 1, published_at: -1 }, { name: "requirements_published" }]],
  saved_jobs: [[{ user_id: 1, position: 1 }, { name: "saved_jobs_user" }]],
  applications: [
    [{ requirement_id: 1 }, { name: "applications_requirement" }],
    [{ tutor_id: 1 }, { name: "applications_tutor" }],
    [{ requirement_id: 1, tutor_id: 1 }, { name: "applications_one_active_per_tutor", unique: true, partialFilterExpression: { status: { $in: APPLICATION_ACTIVE } } }],
  ],
  bookings: [
    [{ idempotency_key: 1 }, { name: "bookings_idempotency_key", unique: true }],
    [{ tutor_id: 1, start_utc: 1 }, { name: "bookings_tutor_start" }],
    [{ booker_id: 1, start_utc: -1 }, { name: "bookings_booker" }],
    [{ status: 1, start_utc: 1 }, { name: "bookings_due" }],
    [{ tutor_id: 1, learner_key: 1 }, { name: "bookings_one_trial_per_learner", unique: true, partialFilterExpression: { type: "trial", status: { $in: TRIAL_COUNTS } } }],
  ],
  reviews: [
    [{ booking_id: 1 }, { name: "reviews_booking_id_key", unique: true }],
    [{ tutor_id: 1, created_at: -1 }, { name: "reviews_tutor" }],
    [{ status: 1, tutor_id: 1 }, { name: "reviews_status_tutor" }],
  ],
  disputes: [
    [{ booking_id: 1 }, { name: "disputes_booking" }],
    [{ booking_id: 1, status: 1 }, { name: "disputes_one_open_per_booking", unique: true, partialFilterExpression: { status: { $in: DISPUTE_OPEN } } }],
  ],
  conversations: [
    [{ tutor_id: 1, user_id: 1, child_key: 1 }, { name: "conversations_one_per_pair", unique: true }],
    [{ user_id: 1 }, { name: "conversations_user" }],
  ],
  messages: [[{ conversation_id: 1, created_at: 1 }, { name: "messages_conversation" }]],
  notifications: [[{ user_id: 1, created_at: -1 }, { name: "notifications_user" }], [{ type: 1, read: 1, href: 1 }, { name: "notifications_staff" }]],
  learning_goals: [[{ learner_id: 1 }, { name: "learning_goals_learner" }], [{ tutor_id: 1 }, { name: "learning_goals_tutor" }]],
  progress_notes: [[{ learner_id: 1 }, { name: "progress_notes_learner" }], [{ tutor_id: 1 }, { name: "progress_notes_tutor" }]],
  homework: [[{ learner_id: 1 }, { name: "homework_learner" }], [{ tutor_id: 1 }, { name: "homework_tutor" }]],
  payments: [
    [{ user_id: 1, created_at: -1 }, { name: "payments_user" }],
    [{ booking_id: 1 }, { name: "payments_booking" }],
    [{ provider_payment_id: 1 }, { name: "payments_provider_charge", unique: true, partialFilterExpression: { provider_payment_id: str, amount_cents: { $gt: 0 } } }],
    [{ provider_refund_id: 1 }, { name: "payments_provider_refund", unique: true, partialFilterExpression: { provider_refund_id: str } }],
    [{ provider: 1, provider_refund_id: 1, created_at: 1 }, { name: "payments_refund_retry" }],
  ],
  payment_orders: [
    [{ user_id: 1, created_at: -1 }, { name: "payment_orders_user" }],
    [{ payment_id: 1 }, { name: "payment_orders_payment", unique: true, partialFilterExpression: { payment_id: str } }],
  ],
  provider_ops: [[{ status: 1, next_try_at: 1 }, { name: "provider_ops_due" }]],
  wallet_transactions: [[{ user_id: 1, created_at: -1 }, { name: "wallet_transactions_user" }]],
  coupons: [[{ code: 1 }, { name: "coupons_code_key", unique: true }]],
  reports: [[{ status: 1, created_at: -1 }, { name: "reports_open" }], [{ reporter_id: 1 }, { name: "reports_reporter" }]],
  audit_logs: [[{ created_at: -1 }, { name: "audit_logs_created" }]],
  contact_messages: [
    [{ status: 1, created_at: -1 }, { name: "contact_messages_status" }],
    [{ created_at: -1 }, { name: "contact_messages_created" }],
    [{ email: 1, created_at: -1 }, { name: "contact_messages_email" }],
    [{ user_id: 1 }, { name: "contact_messages_user" }],
  ],
  contact_flags: [
    [{ user_id: 1, created_at: -1 }, { name: "contact_flags_user" }],
    [{ status: 1, created_at: -1 }, { name: "contact_flags_open" }],
    [{ context_id: 1, user_id: 1 }, { name: "contact_flags_lesson" }],
    [{ file_hash: 1 }, { name: "contact_flags_file_hash", partialFilterExpression: { file_hash: str } }],
  ],
  password_resets: [[{ token_hash: 1 }, { name: "password_resets_token_hash_key", unique: true }], [{ user_id: 1, created_at: -1 }, { name: "password_resets_user" }]],
  email_codes: [[{ user_id: 1, purpose: 1, created_at: -1 }, { name: "email_codes_lookup" }]],
  class_guests: [[{ claim_hash: 1 }, { name: "class_guests_claim_hash_key", unique: true }], [{ booking_id: 1, status: 1, created_at: 1 }, { name: "class_guests_booking" }]],
  class_boards: [[{ booking_id: 1, created_at: -1 }, { name: "class_boards_booking" }]],
  board_push_codes: [[{ booking_id: 1, owner_id: 1, expires_at: -1 }, { name: "board_push_codes_owner" }]],
  board_pushes: [[{ code: 1, consumed: 1, created_at: 1 }, { name: "board_pushes_code" }]],
  mfa_recovery_codes: [[{ user_id: 1 }, { name: "mfa_recovery_codes_user" }]],
  class_restrictions: [[{ booking_id: 1, user_id: 1 }, { name: "class_restrictions_active" }], [{ user_id: 1, created_at: -1 }, { name: "class_restrictions_user" }]],
  safety_appeals: [[{ status: 1, created_at: -1 }, { name: "safety_appeals_open" }], [{ user_id: 1, created_at: -1 }, { name: "safety_appeals_user" }]],
  class_attendance: [[{ user_id: 1 }, { name: "class_attendance_user" }]],
};

/** Collections whose key is an `id` field. */
const ID_COLLECTIONS = [
  "users", "tutors", "children", "requirements", "applications", "bookings", "reviews", "disputes", "conversations", "messages", "notifications",
  "learning_goals", "progress_notes", "homework", "payments", "payment_orders", "provider_ops", "payouts", "lead_transactions", "wallet_transactions", "reports",
  "contact_messages", "contact_flags", "class_restrictions", "safety_appeals", "verification_requests", "audit_logs", "coupons", "saved_searches", "faqs", "testimonials",
  "login_events", "password_resets", "email_codes", "mfa_recovery_codes", "class_guests", "class_boards", "board_pushes", "parental_consent_tokens",
  "auth_identities", "auth_sessions", "mfa_factors", "chargebacks", "error_logs",
];

const OTHER = [
  "student_profiles", "notification_prefs", "onboarding_drafts", "subscriptions", "payout_accounts", "feature_flags", "platform_settings", "catalog_copy",
  "blog_posts", "faqs", "testimonials", "class_sessions", "locks", "schema_info", "chargebacks", "error_logs",
];

/** The key each seeded collection's _id is made from (as in src/server/tables.ts). */
const SEED_KEYS = { subject_categories: "slug", subjects: "slug", faqs: "id", blog_posts: "slug", feature_flags: "key" };

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
try {
  await client.connect();
  const admin = client.db("admin");
  const hello = await admin.command({ hello: 1 });
  if (!hello.setName) {
    console.warn(
      "WARNING: this MongoDB is not a replica set, so transactions (bookings, payments) won't work.\n" +
        "Add `replication:\\n  replSetName: rs0` to mongod.cfg, restart MongoDB, run rs.initiate() once, and add ?replicaSet=rs0 to MONGODB_URI.",
    );
    process.exitCode = 2;
  } else console.log(`Replica set: ${hello.setName}`);

  const db = client.db(dbName);
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const all = [...new Set([...Object.keys(INDEXES), ...OTHER])].sort();
  for (const name of all) console.log(`${existing.has(name) ? "exists " : "missing"}  ${name}`);
  if (checkOnly) process.exit(process.exitCode ?? 0);

  for (const name of all) if (!existing.has(name)) await db.createCollection(name);
  for (const [name, list] of Object.entries(INDEXES)) {
    for (const [keys, options] of list) await db.collection(name).createIndex(keys, options);
  }
  // Most queries look rows up by their `id` field (which equals `_id`): index it wherever it exists.
  for (const name of ID_COLLECTIONS) await db.collection(name).createIndex({ id: 1 }, { name: `${name}_id`, unique: true, partialFilterExpression: { id: str } });
  console.log(`Indexes ready on ${Object.keys(INDEXES).length} collections.`);

  if (indexesOnly) {
    console.log("Only indexes were asked for: no content was added or changed.");
    process.exit(process.exitCode ?? 0);
  }

  const seed = JSON.parse(readFileSync(join(root, "scripts", "seed.json"), "utf8"));
  for (const [table, rows] of Object.entries(seed)) {
    const key = SEED_KEYS[table];
    const ops = rows.map((r) => {
      const doc = { ...r, ...(table === "subjects" || table === "subject_categories" ? { name_lower: r.name.toLowerCase() } : {}) };
      return { updateOne: { filter: { _id: String(r[key]) }, update: { $setOnInsert: doc }, upsert: true } };
    });
    const res = await db.collection(table).bulkWrite(ops, { ordered: false });
    console.log(`${table}: ${res.upsertedCount} added, ${rows.length - res.upsertedCount} already there`);
  }
  // Texts that promised things the site doesn't do. Only the original wording is replaced, never an edited one.
  const faq = await db.collection("faqs").updateOne(
    { answer: "We review identity, education and teaching certifications, and offer a background screening workflow where applicable. Badges appear on your profile only after each check is actually completed." },
    { $set: { answer: "You upload a photo ID and, if you list them, your degrees and teaching certificates. Our team reviews each one, and its badge appears on your profile only after it is approved." } },
  );
  const pricing = await db.collection("platform_settings").findOne({ key: "pricing" });
  const RETIRED = ["Instant job alerts", "Priority support", "Eligible for featured placement", "Advanced earnings reports"];
  const plans = pricing?.value?.plans;
  let cleaned = 0;
  if (Array.isArray(plans) && plans.some((p) => p.features?.some((f) => RETIRED.includes(f)))) {
    const next = plans.map((p) => ({ ...p, features: (p.features ?? []).filter((f) => !RETIRED.includes(f)) }));
    cleaned = (await db.collection("platform_settings").updateOne({ _id: pricing._id }, { $set: { "value.plans": next } })).modifiedCount;
  }
  console.log(`Old texts corrected: ${faq.modifiedCount + cleaned}`);
  // Subjects may have been added: the site's compressed copy of the catalog (src/server/catalog-cache.ts) is made again.
  await db.collection("catalog_copy").updateOne({ _id: "rev" }, { $inc: { n: 1 }, $set: { key: "rev" } }, { upsert: true });
  await db.collection("schema_info").updateOne({ _id: "setup" }, { $set: { at: new Date().toISOString(), version: 1 } }, { upsert: true });
  console.log("Database ready.");
} catch (e) {
  console.error(`\nSetup failed: ${e.message}`);
  process.exitCode = 1;
} finally {
  await client.close();
}
