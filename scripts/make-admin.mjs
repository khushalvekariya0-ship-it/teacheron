#!/usr/bin/env node
/*
 * Gives an existing account staff access. Sign up on the site first (any role), confirm the email,
 * then run:
 *
 *   npm run db:make-admin -- you@example.com              administrator, every permission
 *   npm run db:make-admin -- helper@example.com --support support staff (users, bookings, reports, disputes, payments read-only)
 *   npm run db:make-admin -- someone@example.com --revoke back to a student account, no permissions
 *   npm run db:make-admin -- you@example.com --reset-mfa  remove two-step login (lost phone, no other admin to help)
 *
 * Staff roles can't be chosen at sign-up (only student, parent and tutor can), so this script — run with
 * MONGODB_URI / MONGODB_DB from .env.local — is how the first administrator is made.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, ".env.local"))) process.loadEnvFile(join(root, ".env.local"));

// Keep in sync with ALL_PERMISSIONS / SUPPORT_PERMISSIONS in src/lib/data/users.ts.
const ALL = ["users.read", "users.write", "tutors.verify", "bookings.manage", "payments.read", "payments.refund", "disputes.manage", "reports.moderate", "conversations.read_flagged", "content.manage", "settings.manage", "flags.manage", "audit.read"];
const SUPPORT = ["users.read", "bookings.manage", "reports.moderate", "disputes.manage", "payments.read"];

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith("--"))?.trim().toLowerCase();
const mode = args.includes("--reset-mfa") ? "reset-mfa" : args.includes("--revoke") ? "revoke" : args.includes("--support") ? "support" : "admin";
if (!email) {
  console.error("Usage: npm run db:make-admin -- you@example.com [--support | --revoke | --reset-mfa]");
  process.exit(1);
}
const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || "teacheron";
if (!uri) {
  console.error("MONGODB_URI is not set. Add your MongoDB connection string to .env.local (see docs/MONGODB_SETUP.md).");
  process.exit(1);
}

const auditId = () => `aud_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: "tutorlink-make-admin" });
try {
  await client.connect();
  const db = client.db(dbName);
  const user = await db.collection("users").findOne({ email }, { projection: { id: 1, role: 1, first_name: 1, last_name: 1, tutor_id: 1 } });
  if (!user) {
    console.error(`No account with the email ${email}. Sign up on the site first, then run this again.`);
    process.exitCode = 1;
  } else if (mode === "reset-mfa") {
    // Authenticator apps live in mfa_factors; removing them (and the recovery codes) turns two-step login off,
    // and signed-in browsers go back to the password-only level.
    let factors = 0;
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const removed = await db.collection("mfa_factors").deleteMany({ user_id: user.id }, { session });
        await db.collection("mfa_recovery_codes").deleteMany({ user_id: user.id }, { session });
        await db.collection("users").updateOne({ id: user.id }, { $set: { mfa_enabled: false } }, { session });
        await db.collection("auth_sessions").updateMany({ user_id: user.id }, { $set: { aal: "aal1" } }, { session });
        const id = auditId();
        await db.collection("audit_logs").insertOne(
          { _id: id, id, actor_id: "system", action: "user.mfa_reset", target_type: "user", target_id: user.id, meta: { via: "make-admin script", factors: removed.deletedCount }, created_at: new Date().toISOString() },
          { session },
        );
        factors = removed.deletedCount;
      }),
    );
    console.log(factors ? `Two-step login removed for ${email}. Sign in with your password, then set it up again in Admin → Security.` : `${email} didn't have two-step login set up.`);
  } else if (user.tutor_id && mode !== "revoke") {
    console.error(`${email} has a tutor profile. Use a separate email for your staff account.`);
    process.exitCode = 1;
  } else {
    const role = mode === "revoke" ? "student" : mode;
    const permissions = mode === "admin" ? ALL : mode === "support" ? SUPPORT : [];
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await db.collection("users").updateOne({ id: user.id }, { $set: { role, permissions, status: "active" } }, { session });
        const id = auditId();
        await db.collection("audit_logs").insertOne(
          { _id: id, id, actor_id: "system", action: `user.role.${role}`, target_type: "user", target_id: user.id, meta: { via: "make-admin script", permissions: permissions.length }, created_at: new Date().toISOString() },
          { session },
        );
      }),
    );
    console.log(`${user.first_name} ${user.last_name} <${email}> is now ${role === "admin" ? "an administrator" : role === "support" ? "support staff" : "a student account"} (${permissions.length} permissions).`);
    if (role !== "student") console.log("Sign out and back in, then open /admin.");
  }
} catch (e) {
  console.error(`Failed: ${e.message}`);
  if (/Transaction numbers are only allowed|replica set/i.test(e.message ?? "")) console.error("MongoDB must run as a replica set (see docs/MONGODB_SETUP.md).");
  process.exitCode = 1;
} finally {
  await client.close();
}
