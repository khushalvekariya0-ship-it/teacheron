import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { after } from "next/server";
import { classWindow, LIVE_REMOVAL_DAYS, roomFor, TOPIC, type ClassWindow, type JoinTicket, type ParticipantMeta, type SafetyMessage } from "@/lib/classroom";
import { blockedMessage, maskMatches, NAME_RULE, scanContact, speechContact, type ContactKind } from "@/lib/domain/contact";
import { hasPermission, isStaff } from "@/lib/permissions";
import { SITE } from "@/lib/site";
import type { Booking, User } from "@/lib/types";
import { auditDirect, notifyDirect } from "./auth";
import { ago, db, duplicateIndex, nowIso } from "./db";
import { deleteCascade } from "./cascade";
import { accountById } from "./session";
import { endAllSessions } from "./local-auth";
import { env, liveVideoReady } from "./env";
import { broadcastToRoom, closeRoom, mintToken, removeFromRoom, setPublishAllowed } from "./livekit";
import { contactSafety } from "./safety-settings";
import { PRIVATE_BUCKET, fileStamp, pathOfSignedDownload, removeFile, signedDownload, storePrivateBytes } from "./media";
import { checkImageBytes, checkScreenFrame, type FrameRest } from "./scan";
import { qrKinds } from "@/lib/domain/qr";
import { readTextWithAI } from "./ai-read";
import { emailReady, escapeHtml, sendEmail } from "./email";
import { alertStaff, shortName } from "./staff-alerts";

/*
 * The live classroom's server rules (see src/lib/classroom.ts for the time window and
 * src/server/livekit.ts for the media server). Every check happens here, before a token or file
 * leaves the server:
 *   - who may join a lesson's room: its tutor (host), the person who booked it, staff with
 *     bookings.manage (host, audited), and guests the host admitted from the guest link;
 *   - when: from 15 minutes before the start until 30 minutes after the end, unless the host ended it;
 *   - images put on the whiteboard and boards shared out of the class are read for contact details
 *     (the same check as message attachments) and refused if they carry any;
 *   - transcripts are stored with contact details masked.
 */

export class ClassError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface Lesson {
  booking: Pick<Booking, "id" | "tutorId" | "bookerId" | "childId" | "subject" | "status" | "startUtc" | "durationMin" | "mode">;
  tutorUserId: string | null;
  tutorName: string;
  bookerName: string;
  bookerRole: "student" | "parent";
  session: { startedAt: string | null; endedAt: string | null; guestCode: string | null } | null;
}

export type Role = "tutor" | "booker" | "staff";

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const GUEST_HOURS = 6;
const MAX_PUSHES_PER_CODE = 400;

/** A value in an update pipeline, taken as it is (a string starting with "$" would otherwise be read as a field). */
const lit = (v: unknown) => ({ $literal: v });
/** In an update pipeline: the field is null or missing. */
const isNull = (field: string) => ({ $eq: [{ $ifNull: [field, null] }, null] });
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Creates the lesson's class_sessions row if it has none yet, then sets `fields` (update-pipeline expressions:
 * "$field" is the stored value, see `lit`). One statement, so two requests at once can't both create it.
 */
async function upsertSession(bookingId: string, fields: Record<string, unknown>) {
  const defaults: Record<string, unknown> = {
    booking_id: lit(bookingId), started_at: null, started_by: null, ended_at: null, ended_by: null, guest_code: null,
    transcript: null, summary: null, summary_at: null, snapshots: [],
  };
  await (await db()).updateOne(
    "class_sessions",
    { _id: bookingId },
    [{ $set: Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, { $ifNull: [`$${k}`, v] }])) }, { $set: { ...fields, updated_at: lit(nowIso()) } }],
    { upsert: true },
  );
}

/** A contact_flags row (the columns' old defaults filled in). */
async function insertFlag(f: { user_id: string; source: string; context_id: string; recipient_id: string | null; kinds: string[]; excerpt: string; file_name?: string; detector?: string }) {
  const id = `cfl_${randomBytes(6).toString("hex")}`;
  await (await db()).insertOne("contact_flags", {
    _id: id, id, channel: "lesson", file_name: null, detector: null, file_hash: null, status: "open", reviewed_by: null, reviewed_at: null, created_at: nowIso(), ...f,
  });
}

/** A reports row about a user. */
async function insertReport(reporterId: string, targetId: string, reason: string, details: string) {
  const id = `rep_${randomBytes(6).toString("hex")}`;
  await (await db()).insertOne("reports", { _id: id, id, reporter_id: reporterId, target_type: "user", target_id: targetId, reason, details, status: "open", created_at: nowIso() });
}

export async function loadLesson(bookingId: string): Promise<Lesson | null> {
  if (!/^[\w-]{3,80}$/.test(bookingId)) return null;
  const d = await db();
  const b = await d.findOne("bookings", { _id: bookingId }, { projection: { id: 1, tutor_id: 1, booker_id: 1, child_id: 1, subject: 1, status: 1, start_utc: 1, duration_min: 1, mode: 1 } });
  if (!b) return null;
  const [tutor, booker, child, cs] = await Promise.all([
    d.findOne("users", { tutor_id: b.tutor_id }, { projection: { id: 1, first_name: 1, last_name: 1 } }),
    d.findOne("users", { _id: b.booker_id }, { projection: { first_name: 1, last_name: 1, role: 1 } }),
    b.child_id ? d.findOne("children", { _id: b.child_id }, { projection: { first_name: 1 } }) : Promise.resolve(null),
    d.findOne("class_sessions", { _id: bookingId }, { projection: { started_at: 1, ended_at: 1, guest_code: 1 } }),
  ]);
  const bookerName = booker ? `${booker.first_name} ${String(booker.last_name ?? "").charAt(0)}.`.trim() : "Student";
  return {
    booking: {
      id: b.id, tutorId: b.tutor_id, bookerId: b.booker_id, childId: b.child_id ?? undefined, subject: b.subject, status: b.status,
      startUtc: iso(b.start_utc)!, durationMin: Number(b.duration_min), mode: b.mode,
    },
    tutorUserId: tutor?.id ?? null,
    tutorName: tutor ? `${tutor.first_name} ${tutor.last_name}`.trim() : "Tutor",
    bookerName: child?.first_name ? `${child.first_name} (with ${bookerName})` : bookerName,
    bookerRole: booker?.role === "parent" ? "parent" : "student",
    session: cs ? { startedAt: iso(cs.started_at), endedAt: iso(cs.ended_at), guestCode: cs.guest_code ?? null } : null,
  };
}

export function roleOf(user: User, lesson: Lesson): Role | null {
  if (user.tutorId && user.tutorId === lesson.booking.tutorId) return "tutor";
  if (user.id === lesson.booking.bookerId) return "booker";
  if (hasPermission(user, "bookings.manage")) return "staff";
  return null;
}

export const isHostRole = (r: Role | null) => r === "tutor" || r === "staff";
export const windowOf = (lesson: Lesson, now = Date.now()): ClassWindow => classWindow(lesson.booking, lesson.session?.endedAt, now);

function requireRole(user: User, lesson: Lesson, host = false): Role {
  const role = roleOf(user, lesson);
  if (!role) throw new ClassError("This lesson belongs to a different account.", 403);
  if (host && !isHostRole(role)) throw new ClassError("Only the tutor can do this.", 403);
  return role;
}

function notReady(): never {
  throw new ClassError("Live video for lessons isn't set up yet. Add the LiveKit settings (see docs/MONGODB_SETUP.md, step 9).", 503);
}

function windowError(w: ClassWindow): never {
  if (w.state === "upcoming") throw new ClassError(`The classroom isn't open yet. ${w.label}.`, 403);
  if (w.state === "ended") throw new ClassError("This lesson has ended.", 403);
  throw new ClassError("This lesson isn't taking place, so its classroom is closed.", 403);
}

function metaFor(user: User, lesson: Lesson, role: Role): ParticipantMeta {
  if (role === "tutor") return { name: lesson.tutorName, role: "Tutor", isHost: true };
  if (role === "staff") return { name: `${user.firstName} (TutorLink staff)`, role: "Staff", isHost: true };
  return { name: lesson.bookerName, role: lesson.bookerRole === "parent" ? "Parent" : "Student", isHost: false };
}

/* ─── Joining ──────────────────────────────────────────────────────────────── */

export async function joinTicket(user: User, lesson: Lesson): Promise<JoinTicket> {
  if (!liveVideoReady()) notReady();
  const role = requireRole(user, lesson);
  const w = windowOf(lesson);
  if (!w.canJoin) windowError(w);
  const safety = await contactSafety();
  if (role !== "staff" && safety.removeAt > 0 && (await liveStrikes(user.id, lesson.booking.id)) >= safety.removeAt) {
    throw new ClassError("You were removed from this class because contact details were shared in it. Our team will review it.", 403);
  }
  // A paused person (or one whose microphone is off after a catch) who rejoins gets a pass without the
  // microphone, so leaving doesn't undo it.
  const paused = role !== "staff" ? await audioOffUntil(user.id, lesson.booking.id) : null;
  // Same for a camera turned off after contact details were shown on it.
  const cameraOff = role !== "staff" ? await cameraBlockedUntil(user.id, lesson.booking.id) : null;
  const meta = metaFor(user, lesson, role);
  const room = roomFor(lesson.booking.id);
  if (meta.isHost) {
    // A host arriving is the class starting (first time only).
    await upsertSession(lesson.booking.id, { started_at: { $ifNull: ["$started_at", lit(nowIso())] }, started_by: { $ifNull: ["$started_by", lit(user.id)] } });
  }
  if (role === "staff") await auditDirect(user.id, "classroom.staff_join", "booking", lesson.booking.id);
  const ttl = Math.ceil((w.closesAt - Date.now()) / 1000) + 600;
  const identity = `u-${user.id}`;
  return {
    token: await mintToken({ room, identity, meta, ttlSeconds: ttl, noMicrophone: !!paused, noCamera: !!cameraOff }), wsUrl: env.livekitWsUrl, room, identity, me: meta, startMuted: false, closesAt: w.closesAt,
    ...(paused ? { audioPausedUntil: Date.parse(paused) } : {}),
    ...(cameraOff ? { cameraOffUntil: Date.parse(cameraOff) } : {}),
  };
}

/** The host pressed "End class": nobody can join again, and everyone is disconnected. */
export async function endClass(user: User, lesson: Lesson): Promise<{ disconnected: boolean }> {
  requireRole(user, lesson, true);
  await upsertSession(lesson.booking.id, { ended_at: { $ifNull: ["$ended_at", lit(nowIso())] }, ended_by: { $ifNull: ["$ended_by", lit(user.id)] } });
  await auditDirect(user.id, "classroom.end", "booking", lesson.booking.id);
  return { disconnected: await closeRoom(roomFor(lesson.booking.id)) };
}

/** "End class" pressed by mistake: the host opens the class again, while the lesson's time isn't over. */
export async function reopenClass(user: User, lesson: Lesson): Promise<void> {
  requireRole(user, lesson, true);
  const w = classWindow(lesson.booking, null, Date.now());
  if (!w.canJoin) throw new ClassError("This lesson's time is over, so its class can't be opened again.", 409);
  await upsertSession(lesson.booking.id, { ended_at: null, ended_by: null });
  await auditDirect(user.id, "classroom.reopen", "booking", lesson.booking.id);
}

/** Rooms of lessons whose window is over are closed (people can't keep a free room open after the lesson). */
export async function closeFinishedClassrooms(): Promise<number> {
  const d = await db();
  const open = await d.find("class_sessions", { started_at: { $ne: null }, ended_at: null }, { projection: { booking_id: 1 } });
  if (!open.length) return 0;
  const bookings = await d.find("bookings", { _id: { $in: open.map((r) => String(r.booking_id)) } }, { projection: { id: 1, start_utc: 1, duration_min: 1 } });
  const over = bookings.filter((b) => new Date(b.start_utc as string).getTime() + (Number(b.duration_min) + 30) * 60_000 < Date.now()).map((b) => String(b.id));
  let closed = 0;
  for (const id of over) {
    const now = nowIso();
    // Only if it's still open (the host may have ended it meanwhile).
    if (!(await d.updateOne("class_sessions", { _id: id, ended_at: null }, { $set: { ended_at: now, ended_by: "system", updated_at: now } }))) continue;
    await closeRoom(roomFor(id));
    closed++;
    // The tutor closed the page instead of leaving the class: the recap is written from what was saved.
    const row = env.geminiKey ? await d.findOne("class_sessions", { _id: id }, { projection: { transcript: 1, summary: 1 } }) : null;
    const lesson = row?.transcript && !row.summary ? await loadLesson(id) : null;
    if (lesson) await summarise(lesson);
  }
  return closed;
}

/* ─── What the classroom and lesson pages show ─────────────────────────────── */

export async function classInfo(user: User, lesson: Lesson, origin: string) {
  // Staff who only handle disputes see who was there, not the class itself.
  if (!roleOf(user, lesson) && hasPermission(user, "disputes.manage")) return { attendance: await attendanceOf(lesson) };
  const role = requireRole(user, lesson);
  const host = isHostRole(role);
  const w = windowOf(lesson);
  const d = await db();
  const [cs, boards] = await Promise.all([
    d.findOne("class_sessions", { _id: lesson.booking.id }, { projection: { transcript: 1, summary: 1, snapshots: 1 } }),
    d.count("class_boards", { booking_id: lesson.booking.id }),
  ]);
  const recap = { has: !!cs && (cs.transcript != null || cs.summary != null || (Array.isArray(cs.snapshots) && cs.snapshots.length > 0)) };
  const code = lesson.session?.guestCode ?? null;
  return {
    attendance: await attendanceOf(lesson),
    ready: liveVideoReady(),
    role,
    isHost: host,
    window: w,
    startedAt: lesson.session?.startedAt ?? null,
    endedAt: lesson.session?.endedAt ?? null,
    guestLink: host ? (code ? `${origin}/classroom/${lesson.booking.id}?g=${code}` : null) : undefined,
    hasRecap: !!recap?.has,
    boards,
  };
}

/* ─── Attendance ───────────────────────────────────────────────────────────────
 * Each person's class page says "still here" once a minute (and once more when they leave); the lesson page
 * shows who was in the class, from when, until when and for how long (table class_attendance).
 */

/** A gap longer than this between two signs isn't counted as time in the class (the person was away). */
const ATTEND_GAP_SECONDS = 150;

/** "Still here" from a person's class page. */
export async function markAttendance(who: { user: User; guest?: undefined } | { guest: ClassGuest; user?: undefined }, lesson: Lesson) {
  if (!windowOf(lesson).canJoin) return;
  let identity: string, userId: string | null, name: string, role: ParticipantMeta["role"];
  if (who.user) {
    const meta = metaFor(who.user, lesson, requireRole(who.user, lesson));
    identity = `u-${who.user.id}`;
    userId = who.user.id;
    name = meta.name;
    role = meta.role;
  } else {
    identity = who.guest.identity;
    userId = null;
    name = `${who.guest.name} (guest)`;
    role = "Guest";
  }
  // One statement (an upsert with an update pipeline), so two signs at once can't count the same time twice.
  // `_gap`: seconds since the last sign (null for a new row).
  const now = new Date();
  const fresh = isNull("$_gap");
  await (await db()).updateOne(
    "class_attendance",
    { _id: `${lesson.booking.id}\u0000${identity}` },
    [
      { $set: { _gap: { $divide: [{ $subtract: [now, { $dateFromString: { dateString: "$last_seen" } }] }, 1000] } } },
      {
        $set: {
          booking_id: lit(lesson.booking.id),
          who: lit(identity),
          user_id: { $cond: [fresh, lit(userId), "$user_id"] },
          role: { $cond: [fresh, lit(role), "$role"] },
          first_seen: { $ifNull: ["$first_seen", lit(now.toISOString())] },
          seconds: { $cond: [fresh, 0, { $add: ["$seconds", { $cond: [{ $lte: ["$_gap", ATTEND_GAP_SECONDS] }, { $max: [0, { $toInt: { $round: ["$_gap", 0] } }] }, 0] }] }] },
          joins: { $cond: [fresh, 1, { $add: ["$joins", { $cond: [{ $gt: ["$_gap", ATTEND_GAP_SECONDS] }, 1, 0] }] }] },
          last_seen: lit(now.toISOString()),
          name: lit(name.slice(0, 80)),
        },
      },
      { $unset: "_gap" },
    ],
    { upsert: true },
  );
  if (who.guest) await guestWithoutHost(who.guest, lesson);
}

export interface AttendanceRow {
  name: string;
  role: ParticipantMeta["role"];
  firstSeen: string;
  lastSeen: string;
  minutes: number;
  joins: number;
}

/** Who was in this lesson's class (the lesson page; empty until anyone joined). */
async function attendanceOf(lesson: Lesson): Promise<AttendanceRow[]> {
  const rows = await (await db()).find("class_attendance", { booking_id: lesson.booking.id }, { sort: { first_seen: 1 }, projection: { name: 1, role: 1, first_seen: 1, last_seen: 1, seconds: 1, joins: 1 } });
  return rows.map((r) => ({ name: String(r.name), role: r.role as ParticipantMeta["role"], firstSeen: iso(r.first_seen)!, lastSeen: iso(r.last_seen)!, minutes: Math.round(Number(r.seconds) / 60), joins: Number(r.joins) }));
}

/* ─── Guests and the waiting room ──────────────────────────────────────────── */

export async function setGuestLink(user: User, lesson: Lesson, enabled: boolean, rotate: boolean): Promise<string | null> {
  requireRole(user, lesson, true);
  const current = lesson.session?.guestCode ?? null;
  const code = enabled ? (current && !rotate ? current : randomBytes(5).toString("hex")) : null;
  await upsertSession(lesson.booking.id, { guest_code: lit(code) });
  if (!enabled) await (await db()).updateMany("class_guests", { booking_id: lesson.booking.id, status: "pending" }, { $set: { status: "denied", decided_by: user.id, decided_at: nowIso() } });
  await auditDirect(user.id, enabled ? (rotate ? "classroom.guest_link_new" : "classroom.guest_link_on") : "classroom.guest_link_off", "booking", lesson.booking.id);
  return code;
}

const claimHash = (claimId: string) => createHash("sha256").update(`class-guest:${claimId}`).digest("hex");

/** A guest knocks. They get a claim secret to poll with, never a token, until the host admits them. */
export async function knock(lesson: Lesson, code: string, rawName: string): Promise<string> {
  if (!liveVideoReady()) notReady();
  const name = rawName.trim().replace(/\s+/g, " ").slice(0, 60);
  if (!name) throw new ClassError("Please enter your name.");
  if (scanContact(name, "chat").found) throw new ClassError(NAME_RULE);
  const guestCode = lesson.session?.guestCode;
  if (!guestCode) throw new ClassError("Guest access is turned off for this lesson. Ask the tutor for a new link.", 403);
  if (guestCode !== code) throw new ClassError("This guest link has expired: the tutor made a newer one. Ask them for the current link.", 403);
  const w = windowOf(lesson);
  if (!w.canJoin) windowError(w);
  const d = await db();
  const n = await d.count("class_guests", { booking_id: lesson.booking.id, status: "pending", created_at: { $gt: ago(GUEST_HOURS * 3600) } });
  if (n >= 20) throw new ClassError("Too many people are waiting to join. Please try again in a few minutes.", 429);
  const claimId = randomBytes(18).toString("hex");
  const id = globalThis.crypto.randomUUID();
  await d.insertOne("class_guests", { _id: id, id, booking_id: lesson.booking.id, name, claim_hash: claimHash(claimId), status: "pending", decided_by: null, decided_at: null, created_at: nowIso() });
  return claimId;
}

export type GuestPoll = { status: "pending" | "denied" | "expired" } | { status: "approved"; ticket: JoinTicket };

export async function pollGuest(claimId: string): Promise<GuestPoll> {
  if (!/^[a-f0-9]{36}$/.test(claimId)) return { status: "expired" };
  const g = await (await db()).findOne("class_guests", { claim_hash: claimHash(claimId), created_at: { $gt: ago(GUEST_HOURS * 3600) } }, { projection: { id: 1, booking_id: 1, name: 1, status: 1, decided_by: 1 } });
  if (!g) return { status: "expired" };
  if (g.status !== "approved") return { status: g.status };
  const lesson = await loadLesson(g.booking_id);
  if (!lesson || !lesson.session?.guestCode) return { status: "expired" };
  const w = windowOf(lesson);
  if (!w.canJoin) return { status: "expired" };
  if (!liveVideoReady()) notReady();
  const room = roomFor(lesson.booking.id);
  const identity = guestIdentity(String(g.id));
  const me: ParticipantMeta = { name: `${g.name} (guest)`, role: "Guest", isHost: false };
  const ttl = Math.ceil((w.closesAt - Date.now()) / 1000) + 600;
  // Caught once (see guestCaught): the microphone or camera stays off for the rest of the class, rejoining too.
  const caught = guestCatchOf(g.decided_by);
  const noMicrophone = caught === "speech", noCamera = caught === "camera";
  return {
    status: "approved",
    ticket: {
      token: await mintToken({ room, identity, meta: me, ttlSeconds: ttl, noMicrophone, noCamera }), wsUrl: env.livekitWsUrl, room, identity, me, startMuted: false, closesAt: w.closesAt,
      ...(noMicrophone ? { audioPausedUntil: w.closesAt } : {}), ...(noCamera ? { cameraOffUntil: w.closesAt } : {}),
    },
  };
}

const guestIdentity = (guestId: string) => `guest-${guestId.replace(/-/g, "").slice(0, 12)}`;

export async function waitingGuests(user: User, lesson: Lesson) {
  requireRole(user, lesson, true);
  const rows = await (await db()).find("class_guests", { booking_id: lesson.booking.id, status: "pending", created_at: { $gt: ago(GUEST_HOURS * 3600) } }, { sort: { created_at: 1 }, limit: 50, projection: { id: 1, name: 1, created_at: 1 } });
  return rows.map((r) => ({ id: r.id as string, name: r.name as string, since: iso(r.created_at)! }));
}

export async function decideGuest(user: User, lesson: Lesson, guestId: string, admit: boolean) {
  requireRole(user, lesson, true);
  if (!/^[0-9a-f-]{36}$/.test(guestId)) throw new ClassError("That request has expired.", 404);
  const row = await (await db()).findOneAndUpdate("class_guests", { _id: guestId, booking_id: lesson.booking.id, status: "pending" }, { $set: { status: admit ? "approved" : "denied", decided_by: user.id, decided_at: nowIso() } });
  if (!row) throw new ClassError("That request has expired.", 404);
  await auditDirect(user.id, admit ? "classroom.guest_admit" : "classroom.guest_deny", "booking", lesson.booking.id, { guest: row.name });
}

/** The host takes a guest out of the class. To come back they have to knock and be let in again. */
export async function removeGuest(user: User, lesson: Lesson, identity: string) {
  requireRole(user, lesson, true);
  const guest = await guestByIdentity(lesson, identity.replace(/^guest-/, ""));
  if (!guest) throw new ClassError("That guest isn't in this class.", 404);
  await (await db()).updateOne("class_guests", { _id: guest.id }, { $set: { status: "denied", decided_by: user.id, decided_at: nowIso() } });
  await auditDirect(user.id, "classroom.guest_remove", "booking", lesson.booking.id, { guest: guest.name });
  await removeFromRoom(roomFor(lesson.booking.id), guest.identity);
}

/** How long a guest may stay after the last sign of the tutor (or staff) in the class, in seconds. */
const GUEST_ALONE_SECONDS = 180;

/** A guest can't stay without the tutor: with no host in the class for a few minutes, they go back to the waiting room. */
async function guestWithoutHost(guest: ClassGuest, lesson: Lesson) {
  const d = await db();
  const host = await d.findOne("class_attendance", { booking_id: lesson.booking.id, role: { $in: ["Tutor", "Staff"] } }, { sort: { last_seen: -1 }, projection: { last_seen: 1 } });
  if (!host || String(host.last_seen) > ago(GUEST_ALONE_SECONDS)) return;
  await d.updateOne("class_guests", { _id: guest.id, status: "approved" }, { $set: { status: "pending" } });
  await removeFromRoom(roomFor(lesson.booking.id), guest.identity);
}

/* ─── Whiteboard images, shared boards and the snipping helper ─────────────── */

function decodeImage(dataUrl: string, maxBytes: number): { bytes: Buffer; type: string; ext: string } {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new ClassError("That isn't an image.");
  const bytes = Buffer.from(m[2], "base64");
  if (!bytes.length) throw new ClassError("That image is empty.");
  if (bytes.length > maxBytes) throw new ClassError("That image is too large. Try a smaller area.", 413);
  return { bytes, type: m[1], ext: m[1] === "image/jpeg" ? "jpg" : m[1].slice(6) };
}

async function flagLesson(userId: string, lesson: Lesson, kinds: ContactKind[], what: string) {
  const recipient = userId === lesson.booking.bookerId ? lesson.tutorUserId : lesson.booking.bookerId;
  await insertFlag({ user_id: userId, source: "file", context_id: lesson.booking.id, recipient_id: recipient, kinds, excerpt: `[${what} in the live classroom]`, file_name: what }).catch((e) =>
    console.error("[classroom] couldn't record a contact flag", (e as Error)?.message),
  );
  const u = await db().then((d) => d.findOne("users", { _id: userId }, { projection: { first_name: 1, last_name: 1 } })).catch(() => null);
  await alertStaff("reports.moderate", { title: `Contact details blocked: ${shortName(u?.first_name, u?.last_name)}`, body: `A picture put on the class whiteboard (${what}).`, href: `/admin/chat-safety?user=${userId}` });
}

/** Reads an image for contact details (OCR) and refuses it if it has any. */
async function checkImage(userId: string | null, lesson: Lesson, bytes: Buffer, what: string) {
  const check = await checkImageBytes(bytes);
  if (check.ok) return;
  if (check.reason === "contact") {
    if (userId) await flagLesson(userId, lesson, check.kinds, what);
    throw new ClassError(blockedMessage(check.kinds, "file"), 422);
  }
  throw new ClassError(check.error, 422);
}

/* ─── Keeping contact details out of the live class ───────────────────────────
 * Each person's own browser checks what they say (speech recognition, while their microphone is on),
 * what they draw on the whiteboard and what they share on screen (pictures read here with OCR). When
 * contact details are found, it's recorded like a blocked message (Admin → Chat safety), everyone in
 * the room is told, and the ladder in caughtInClass applies (warning, stronger warning, audio pause; removal
 * and pausing the account only when switched on in Admin → Chat safety → Settings).
 */

type LiveSource = "speech" | "board" | "screen" | "camera";
const LIVE_SOURCES: LiveSource[] = ["speech", "board", "screen", "camera"];
/** This person's catches in this lesson's class that still count (dismissed ones don't). */
const lessonFlags = (userId: string, bookingId: string) => ({ channel: "lesson", context_id: bookingId, user_id: userId, status: { $ne: "dismissed" } });
/** When their latest catch of this kind in this lesson was recorded. */
/** A catch on the camera, a shared screen or the whiteboard this soon after the last one there is the same moment (one strike). */
const SAME_MOMENT_MS = 2 * 60_000;

async function lastFlagAt(userId: string, bookingId: string, source: LiveSource): Promise<string | null> {
  const r = await (await db()).findOne("contact_flags", { ...lessonFlags(userId, bookingId), source }, { sort: { created_at: -1 }, projection: { created_at: 1 } });
  return (r?.created_at as string | undefined) ?? null;
}
const LIVE_WHERE: Record<LiveSource, string> = { speech: "Said out loud in class", board: "Written on the class whiteboard", screen: "Shown on a shared screen in class", camera: "Shown on camera in class" };

/** How many times this person's contact details were caught in this lesson's class (dismissed ones don't count). */
export async function liveStrikes(userId: string, bookingId: string): Promise<number> {
  return (await db()).count("contact_flags", { ...lessonFlags(userId, bookingId), source: { $in: LIVE_SOURCES } });
}

/**
 * Until when this person can't share their screen / draw on the whiteboard in this lesson: from the
 * shareBlockAt-th catch there, for shareBlockMinutes after the last one (Admin → Chat safety → Settings).
 * Worked out from the catches, so dismissing a wrong catch in Chat safety lifts it.
 */
export async function sharingBlockedUntil(userId: string, bookingId: string, source: "screen" | "board"): Promise<string | null> {
  const s = await contactSafety();
  if (!s.shareBlockAt) return null;
  const [n, last] = await Promise.all([(await db()).count("contact_flags", { ...lessonFlags(userId, bookingId), source }), lastFlagAt(userId, bookingId, source)]);
  if (n < s.shareBlockAt || !last) return null;
  const until = new Date(new Date(last).getTime() + s.shareBlockMinutes * 60_000);
  return until.getTime() > Date.now() ? until.toISOString() : null;
}

/**
 * Until when this person's camera stays off in this lesson: cameraBlockMinutes after their last catch on
 * camera (Admin → Chat safety → Settings). Worked out from the catches, so dismissing a wrong one lifts it.
 */
export async function cameraBlockedUntil(userId: string, bookingId: string): Promise<string | null> {
  const s = await contactSafety();
  if (!s.cameraBlockMinutes) return null;
  const last = await lastFlagAt(userId, bookingId, "camera");
  if (!last) return null;
  const until = new Date(new Date(last).getTime() + s.cameraBlockMinutes * 60_000);
  return until.getTime() > Date.now() ? until.toISOString() : null;
}

/**
 * Until when this person's microphone stays off in this lesson: micBlockMinutes after their last catch in what
 * they said (Admin → Chat safety → Settings). Worked out from the catches, so dismissing a wrong one (or
 * accepting a review of it) lifts it.
 */
export async function micBlockedUntil(userId: string, bookingId: string): Promise<string | null> {
  const s = await contactSafety();
  if (!s.micBlockMinutes) return null;
  const last = await lastFlagAt(userId, bookingId, "speech");
  if (!last) return null;
  const until = new Date(new Date(last).getTime() + s.micBlockMinutes * 60_000);
  return until.getTime() > Date.now() ? until.toISOString() : null;
}

/** Until when this person's audio doesn't reach the others: an audio pause, or the microphone off after a catch in speech. */
export async function audioOffUntil(userId: string, bookingId: string): Promise<string | null> {
  const [paused, mic] = await Promise.all([activeRestriction(userId, bookingId), micBlockedUntil(userId, bookingId)]);
  const ends = [paused?.endsAt, mic].filter((x): x is string => !!x).sort();
  return ends.at(-1) ?? null;
}

/** How a catch the other person's device reported is marked in its (masked) note. */
const HEARD_MARK = "(heard by ";

/**
 * A catch in what this person said in the last few seconds: the same words reported by their own device and by
 * the other person's count once. `heardOnly`: only a catch the other person's device reported.
 */
async function recentSpeechCatch(userId: string, bookingId: string, heardOnly = false, seconds = 20): Promise<boolean> {
  const r = await (await db()).findOne(
    "contact_flags",
    { ...lessonFlags(userId, bookingId), source: "speech", created_at: { $gt: ago(seconds) }, ...(heardOnly ? { excerpt: { $regex: escapeRegex(HEARD_MARK) } } : {}) },
    { projection: { id: 1 } },
  );
  return !!r;
}

/** Tells LiveKit what this person may send now: no microphone while their audio is off, no camera while it's off. */
async function syncPublishRights(userId: string, bookingId: string): Promise<boolean> {
  const [audioOff, cameraOff] = await Promise.all([audioOffUntil(userId, bookingId), cameraBlockedUntil(userId, bookingId)]);
  return setPublishAllowed(roomFor(bookingId), `u-${userId}`, { microphone: !audioOff, camera: !cameraOff });
}

/**
 * How long until `iso`, by this server's clock. The person's page waits this long before asking again: its
 * own clock can be seconds off, and waiting for "until" by that clock would ask too early (or too late).
 */
const msUntil = (iso: string) => Math.max(0, new Date(iso).getTime() - Date.now());

/** The person's own page when their camera's time off is over: the camera may be turned on again. */
export async function cameraBack(user: User, lesson: Lesson) {
  requireRole(user, lesson);
  const until = await cameraBlockedUntil(user.id, lesson.booking.id);
  if (until) return { blocked: true as const, until, inMs: msUntil(until) };
  // Done before answering: the page turns the camera on as soon as it hears back, and LiveKit must allow it by then.
  await syncPublishRights(user.id, lesson.booking.id);
  return { blocked: false as const };
}

/** This person's current audio pause in this lesson, if any. */
export async function activeRestriction(userId: string, bookingId: string): Promise<{ id: string; endsAt: string } | null> {
  const r = await (await db()).findOne("class_restrictions", { booking_id: bookingId, user_id: userId, lifted_at: null, ends_at: { $gt: nowIso() } }, { sort: { ends_at: -1 }, projection: { id: 1, ends_at: 1 } });
  return r ? { id: String(r.id), endsAt: new Date(r.ends_at as string).toISOString() } : null;
}

/** In-app and email alert to everyone who moderates chat safety. */
async function alertModerators(n: { title: string; body: string; href: string }, origin: string) {
  const mods = await (await db()).find("users", { status: "active", role: { $in: ["admin", "support"] }, permissions: "reports.moderate" }, { projection: { id: 1 } });
  for (const m of mods) await notifyDirect(String(m.id), n, origin).catch(() => {});
}

const clockUtc = (iso: string) => new Date(iso).toISOString().slice(11, 16) + " UTC";

/**
 * Contact details caught in class. The ladder (Admin → Chat safety → Settings): a warning; from
 * strongWarningAt a stronger one and moderators are told; from muteAt the person's audio doesn't reach the
 * others for muteMinutes (LiveKit enforces it, and a rejoin gets a pass without the microphone); removal
 * (removeAt) and pausing the account (pauseAccountAfterRemovals) only when switched on.
 */
async function caughtInClass(user: User, lesson: Lesson, source: LiveSource, kinds: ContactKind[], excerpt: string, origin: string, detector: "speech" | "ocr" | "qr" | "ai", heard = false) {
  const s = await contactSafety();
  const recipient = user.id === lesson.booking.bookerId ? lesson.tutorUserId : lesson.booking.bookerId;
  // The same thing seen again in the same place soon after (the camera's two checks, a shared screen whose reading
  // flickers, a drawing checked twice) is the same moment: it's still hidden, but counts once, not as a new strike.
  // Shown again after that, it counts again.
  const last = source === "speech" ? null : await lastFlagAt(user.id, lesson.booking.id, source);
  const sameMoment = !!last && Date.now() - new Date(last).getTime() < SAME_MOMENT_MS;
  if (!sameMoment) await insertFlag({ user_id: user.id, source, context_id: lesson.booking.id, recipient_id: recipient, kinds, excerpt: excerpt.slice(0, 300), detector });
  const strikes = await liveStrikes(user.id, lesson.booking.id);
  const level: SafetyMessage["level"] =
    s.removeAt > 0 && strikes >= s.removeAt ? "removed" : s.muteAt > 0 && strikes >= s.muteAt ? "muted" : strikes >= s.strongWarningAt ? "strong" : "warning";
  // The same moment again: hidden as before, nothing more happens (no new strike, the pause isn't made longer,
  // no new alerts). Its answer still says where the ladder is.
  if (sameMoment) {
    const current = await activeRestriction(user.id, lesson.booking.id);
    return { strikes, level, removed: false, suspended: false, mutedUntil: current?.endsAt };
  }
  const removed = level === "removed";
  // For the server log (no names or words): which check caught what, and where the ladder is.
  console.info(`[class-safety] ${source} caught ${kinds.join("+")} · ${roleOf(user, lesson) ?? "?"} · ${strikes} (${level}) · ${lesson.booking.id}`);
  const role = roleOf(user, lesson);
  const name = role ? metaFor(user, lesson, role).name : user.firstName;
  const identity = `u-${user.id}`;
  const room = roomFor(lesson.booking.id);
  let mutedUntil: string | undefined;
  if (level === "muted") {
    const until = new Date(Date.now() + s.muteMinutes * 60_000);
    const current = await activeRestriction(user.id, lesson.booking.id);
    if (current && new Date(current.endsAt) >= until) mutedUntil = current.endsAt;
    else if (current) {
      await (await db()).updateOne("class_restrictions", { _id: current.id }, { $set: { ends_at: until.toISOString() } });
      mutedUntil = until.toISOString();
    } else {
      const id = `crs_${randomBytes(6).toString("hex")}`;
      const now = nowIso();
      await (await db()).insertOne("class_restrictions", {
        _id: id, id, booking_id: lesson.booking.id, user_id: user.id, kind: "audio", reason: `Contact details caught ${strikes} times (${LIVE_WHERE[source].toLowerCase()})`,
        starts_at: now, ends_at: until.toISOString(), lifted_at: null, lifted_by: null, created_at: now,
      });
      mutedUntil = until.toISOString();
    }
  }
  // Said out loud: the microphone is off for micBlockMinutes (the person's own page turned it off at once).
  const micOffUntil = source === "speech" ? await micBlockedUntil(user.id, lesson.booking.id) : null;
  const message: SafetyMessage = {
    type: TOPIC.safety, name, identity, source, kinds, strikes, removed, level, mutedUntil, muteAt: s.muteAt, muteMinutes: s.muteMinutes,
    ...(micOffUntil ? { micOffUntil } : {}), ...(heard ? { heard: true } : {}),
  };
  // LiveKit Cloud can take several seconds for a room people are in, so the room is told (and the audio
  // paused, or the person removed) after this answer goes back; the person's own page shows the warning
  // from the answer and tells the others itself straight away.
  after(async () => {
    await broadcastToRoom(room, message);
    // An audio pause, a microphone or camera turned off after a catch: LiveKit enforces them.
    if (level === "muted" || micOffUntil || (source === "camera" && s.cameraBlockMinutes > 0)) await syncPublishRights(user.id, lesson.booking.id);
    if (!removed) return;
    // Their own page leaves by itself 1.5 s after the answer and shows why; this is for a page that doesn't.
    await new Promise((done) => setTimeout(done, 3000));
    await removeFromRoom(room, identity);
  });
  const who = shortName(user.firstName, user.lastName);
  await alertStaff("reports.moderate", {
    title: removed ? `Removed from a lesson: ${who}` : level === "muted" ? `Audio paused in a lesson: ${who}` : `Contact details blocked: ${who}`,
    body: `${LIVE_WHERE[source]}${heard ? " (heard by the other person's device)" : ""} (${kinds.join(", ")}). ${strikes} in this lesson${mutedUntil ? `; audio paused until ${clockUtc(mutedUntil)}` : micOffUntil ? `; microphone off until ${clockUtc(micOffUntil)}` : ""}.`,
    href: `/admin/chat-safety?user=${user.id}`,
  });
  if (level === "strong" && strikes === s.strongWarningAt) {
    await alertModerators({ title: "Contact details shared again in a lesson", body: `${name} tried to share contact details ${strikes} times in a lesson (${LIVE_WHERE[source].toLowerCase()}). Review it in Chat safety.`, href: `/admin/chat-safety?user=${user.id}` }, origin);
  }
  if (level === "muted") {
    await notifyDirect(
      user.id,
      { title: "Your audio was paused in a lesson", body: `Contact details were caught ${strikes} times, so the others can't hear you until ${clockUtc(mutedUntil!)}. If this was a mistake, use "Ask for a review" in the class.`, href: `/dashboard/bookings/${lesson.booking.id}` },
      origin,
    );
    await alertModerators({ title: "Audio paused in a lesson", body: `${name}'s audio was paused for ${s.muteMinutes} minutes after contact details were caught ${strikes} times (${LIVE_WHERE[source].toLowerCase()}). You can lift it in Chat safety.`, href: `/admin/chat-safety?user=${user.id}` }, origin);
  }
  if (removed) {
    const until = new Date(Date.now() + 24 * 3_600_000).toISOString();
    await (await db()).updateOne("users", { _id: user.id }, [
      { $set: { chat_moderation: { $mergeObjects: [{ $ifNull: ["$chat_moderation", {}] }, lit({ restrictedUntil: until, restrictionReason: "Shared contact details in a lesson", restrictedBy: "system" })] } } },
    ]);
    await notifyDirect(
      user.id,
      { title: "Removed from a lesson", body: `Contact details were caught ${strikes} times in your lesson, so you were removed from the class and your messaging is paused for 24 hours. Keep lessons, contact and payments on TutorLink.`, href: "/dashboard/messages" },
      origin,
    );
    await alertModerators({ title: "Contact details shared in a lesson", body: `${name} was removed from a lesson after contact details were caught ${strikes} times (${LIVE_WHERE[source].toLowerCase()}). Review it in Chat safety.`, href: "/admin/chat-safety" }, origin);
  }
  const suspended = removed && s.pauseAccountAfterRemovals > 0 && !isStaff(user) ? await pauseRepeatOffender(user, name, origin, s.pauseAccountAfterRemovals, s.removeAt) : false;
  return { strikes, level, removed, suspended, mutedUntil, ...(micOffUntil ? { micOffUntil } : {}) };
}

/**
 * Removed from `limit` lessons within LIVE_REMOVAL_DAYS (only when switched on in the settings): the account
 * is paused (suspended) until staff review it in Admin → Users. The person is emailed first.
 */
async function pauseRepeatOffender(user: User, name: string, origin: string, limit: number, removeAt: number): Promise<boolean> {
  const [removals] = await (await db()).aggregate<{ n: number }>("contact_flags", [
    { $match: { user_id: user.id, channel: "lesson", source: { $in: LIVE_SOURCES }, status: { $ne: "dismissed" }, created_at: { $gt: ago(LIVE_REMOVAL_DAYS * 86400) } } },
    { $group: { _id: "$context_id", n: { $sum: 1 } } },
    { $match: { n: { $gte: removeAt } } },
    { $count: "n" },
  ]);
  const lessons = Number(removals?.n ?? 0);
  if (lessons < limit) return false;
  if (emailReady() && user.email) {
    const text = `Hi ${user.firstName},\n\nYou were removed from ${lessons} lessons for sharing contact details, so your ${SITE.name} account is paused until our team reviews it. We'll email you when it's done. Phone numbers, emails, social media and payments outside ${SITE.name} aren't allowed in lessons or messages.\n\n— ${SITE.name}`;
    await sendEmail({ to: user.email, subject: `Your ${SITE.name} account is paused for review`, text, html: text.split("\n\n").map((p) => `<p>${escapeHtml(p)}</p>`).join("") }).catch(() => {});
  }
  await (await db()).updateOne("users", { _id: user.id, status: "active" }, { $set: { status: "suspended" } });
  await endAllSessions(user.id);
  await auditDirect(user.id, "user.suspend", "user", user.id, { reason: `Automatic: removed from ${lessons} lessons for sharing contact details` });
  await alertModerators({ title: "Account paused for review", body: `${name} was removed from ${lessons} lessons for sharing contact details, so their account was paused. Reactivate it or keep it suspended in Admin → Users. Until then their open jobs are paused, and each upcoming lesson is cancelled and refunded a day before it starts.`, href: `/admin/users?id=${user.id}` }, origin);
  return true;
}

/** The person's own browser heard contact details in what they said. Only the masked text is sent. */
export async function reportSpeech(user: User, lesson: Lesson, kinds: ContactKind[], excerpt: string, origin: string) {
  requireRole(user, lesson);
  if (!windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  if (!kinds.length) throw new ClassError("Nothing to record.");
  const s = await contactSafety();
  if (!s.voice) return { found: false as const };
  // While their audio is off nobody hears them, so nothing was shared.
  if (await audioOffUntil(user.id, lesson.booking.id)) return { found: false as const, paused: true };
  // The other person's device already reported these words: counted once.
  if (await recentSpeechCatch(user.id, lesson.booking.id, true)) return { found: false as const, repeat: true };
  const clean = (speechContact(excerpt)?.masked ?? excerpt).trim().slice(0, 200);
  return { found: true as const, kinds, ...(await caughtInClass(user, lesson, "speech", kinds, `${LIVE_WHERE.speech}: "${clean}"`, origin, "speech")) };
}

/**
 * The other person's device heard contact details in what someone said (its on-device speech reader checks
 * the voices it receives, so a speaker whose own device can't check is still covered). Only the masked words
 * are sent. The speaker gets the same as if their own device had caught it; the catch notes who heard it, so
 * moderators can dismiss a wrong one (which lifts the microphone time off).
 */
export async function reportHeard(listener: User, lesson: Lesson, speakerIdentity: string, kinds: ContactKind[], excerpt: string, origin: string) {
  requireRole(listener, lesson);
  if (!windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  if (!kinds.length) throw new ClassError("Nothing to record.");
  const s = await contactSafety();
  if (!s.voice || !s.deviceSpeech) return { found: false as const };
  // A guest the host let in: the guest rules (guestCaught).
  const guestHex = /^guest-([0-9a-f]{12})$/.exec(speakerIdentity)?.[1];
  if (guestHex) {
    const guest = await guestByIdentity(lesson, guestHex);
    if (!guest) throw new ClassError("That person isn't in this lesson.", 403);
    if (guest.caught === "speech") return { found: false as const, paused: true };
    return { found: true as const, kinds, ...(await guestCaught(guest, lesson, "speech", kinds, shortName(listener.firstName, listener.lastName))) };
  }
  const speakerId = /^u-([\w-]{3,80})$/.exec(speakerIdentity)?.[1];
  if (!speakerId || speakerId === listener.id) throw new ClassError("Who was heard?");
  // Only the lesson's own people (and guests, above) are checked this way.
  if (speakerId !== lesson.booking.bookerId && speakerId !== lesson.tutorUserId) throw new ClassError("That person isn't in this lesson.", 403);
  const speaker = await accountById(speakerId);
  if (!speaker) throw new ClassError("That person isn't in this lesson.", 403);
  if (await audioOffUntil(speakerId, lesson.booking.id)) return { found: false as const, paused: true };
  if (await recentSpeechCatch(speakerId, lesson.booking.id)) return { found: false as const, repeat: true };
  const clean = (speechContact(excerpt)?.masked ?? excerpt).trim().slice(0, 200);
  const caught = await caughtInClass(speaker, lesson, "speech", kinds, `${LIVE_WHERE.speech} ${HEARD_MARK}${shortName(listener.firstName, listener.lastName)}'s device): "${clean}"`, origin, "speech", true);
  return { found: true as const, kinds, ...caught };
}

/** The person's own page when their pause (or microphone time off) is over: their audio may reach the others again. */
export async function endOwnPause(user: User, lesson: Lesson) {
  requireRole(user, lesson);
  const d = await db();
  const r = await d.findOne("class_restrictions", { booking_id: lesson.booking.id, user_id: user.id, lifted_at: null }, { sort: { ends_at: -1 }, projection: { id: 1, ends_at: 1 } });
  if (r && new Date(r.ends_at as string).getTime() > Date.now()) {
    const until = new Date(r.ends_at as string).toISOString();
    return { paused: true as const, until, inMs: msUntil(until) };
  }
  const mic = await micBlockedUntil(user.id, lesson.booking.id);
  if (mic) return { paused: true as const, until: mic, inMs: msUntil(mic) };
  if (r) await d.updateOne("class_restrictions", { _id: r.id, lifted_at: null }, { $set: { lifted_at: nowIso(), lifted_by: "system" } });
  // Done before answering: the page turns the microphone back on as soon as it hears back.
  await syncPublishRights(user.id, lesson.booking.id);
  return { paused: false as const };
}

/** Staff end a pause early (Admin → Chat safety); an open appeal about it is answered. */
export async function liftRestriction(staff: User, restrictionId: string, note: string, origin: string) {
  if (!hasPermission(staff, "reports.moderate")) throw new ClassError("You don't have permission to lift class restrictions.", 403);
  const d = await db();
  const r = await d.findOneAndUpdate("class_restrictions", { _id: restrictionId, lifted_at: null }, { $set: { lifted_at: nowIso(), lifted_by: staff.id } });
  if (!r) throw new ClassError("That restriction has already ended.", 404);
  const bookingId = String(r.booking_id), userId = String(r.user_id);
  after(() => syncPublishRights(userId, bookingId));
  const clean = maskText(note.trim()).slice(0, 500);
  await d.updateMany("safety_appeals", { restriction_id: restrictionId, status: "open" }, { $set: { status: "accepted", decided_by: staff.id, decided_at: nowIso(), decision_note: clean || null } });
  await auditDirect(staff.id, "classroom.restriction_lift", "user", userId, { restrictionId, ...(clean ? { note: clean } : {}) });
  await notifyDirect(userId, { title: "Your audio is back in the lesson", body: "TutorLink's team reviewed it and lifted the pause.", href: `/dashboard/bookings/${bookingId}` }, origin);
}

/** Pauses whose time is up (the scheduler; the person's own page normally lifts its pause first). */
export async function liftExpiredRestrictions(): Promise<number> {
  const d = await db();
  const due = await d.find("class_restrictions", { lifted_at: null, ends_at: { $lte: nowIso() } }, { projection: { id: 1, booking_id: 1, user_id: 1 } });
  let lifted = 0;
  for (const r of due) {
    // Only if nobody lifted it meanwhile.
    if (!(await d.updateOne("class_restrictions", { _id: r.id, lifted_at: null }, { $set: { lifted_at: nowIso(), lifted_by: "system" } }))) continue;
    await syncPublishRights(String(r.user_id), String(r.booking_id));
    lifted++;
  }
  return lifted;
}

/** A safety_appeals row (the columns' old defaults filled in). */
const newAppeal = (id: string, userId: string, about: { flag_id: string } | { restriction_id: string }, note: string) => ({
  _id: id, id, user_id: userId, flag_id: null, restriction_id: null, ...about, note, status: "open", decided_by: null, decided_at: null, decision_note: null, created_at: nowIso(),
});

/** "Ask for a review" in the class: an appeal against this lesson's audio pause (moderators are told). */
export async function appealFromClass(user: User, lesson: Lesson, note: string, origin: string) {
  requireRole(user, lesson);
  const clean = maskText(note.trim()).slice(0, 1000);
  const appealId = `apl_${randomBytes(6).toString("hex")}`;
  const d = await db();
  // The microphone off after a catch in what they said (no pause): the review is about that catch, and
  // accepting it (Chat safety) lifts the time off.
  if (!(await activeRestriction(user.id, lesson.booking.id)) && (await micBlockedUntil(user.id, lesson.booking.id))) {
    const f = await d.findOne("contact_flags", { ...lessonFlags(user.id, lesson.booking.id), source: "speech" }, { sort: { created_at: -1 }, projection: { id: 1 } });
    if (f) {
      const open = await d.findOne("safety_appeals", { flag_id: f.id, status: "open" }, { projection: { id: 1 } });
      if (open) throw new ClassError("You've already asked for a review. Our team will look at it.");
      await d.insertOne("safety_appeals", newAppeal(appealId, user.id, { flag_id: f.id }, clean));
      await alertModerators({ title: "Review asked: microphone turned off in a lesson", body: `${shortName(user.firstName, user.lastName)} says it wasn't contact details${clean ? `: "${clean.slice(0, 160)}"` : "."} Review it in Chat safety.`, href: `/admin/chat-safety?user=${user.id}` }, origin);
      return;
    }
  }
  const r = await d.findOne("class_restrictions", { booking_id: lesson.booking.id, user_id: user.id }, { sort: { created_at: -1 }, projection: { id: 1 } });
  if (!r) throw new ClassError("There's nothing to review in this class.");
  const open = await d.findOne("safety_appeals", { restriction_id: r.id, status: "open" }, { projection: { id: 1 } });
  if (open) throw new ClassError("You've already asked for a review. Our team will look at it.");
  await d.insertOne("safety_appeals", newAppeal(appealId, user.id, { restriction_id: r.id }, clean));
  await alertModerators({ title: "Review asked: audio pause in a lesson", body: `${shortName(user.firstName, user.lastName)} says the pause was a mistake${clean ? `: "${clean.slice(0, 160)}"` : "."} Review it in Chat safety.`, href: `/admin/chat-safety?user=${user.id}` }, origin);
}

/** Deletes protection records older than the retention period (Admin → Chat safety → Settings). */
export async function forgetOldSafetyRecords(): Promise<number> {
  const s = await contactSafety();
  const days = s.retentionDays;
  const before = ago(days * 86400);
  const d = await db();
  // Appeals that pointed at a deleted restriction or catch keep their own record (the link is cleared).
  const appeals = await d.deleteMany("safety_appeals", { status: { $ne: "open" }, created_at: { $lt: before } });
  const restrictions = await deleteCascade(d, "class_restrictions", { lifted_at: { $ne: null }, created_at: { $lt: before } });
  const flags = await deleteCascade(d, "contact_flags", { status: { $ne: "open" }, created_at: { $lt: before } });
  return appeals + restrictions + flags;
}

/**
 * Contact details in a picture from the class: read by the built-in OCR and, when GEMINI_API_KEY is set,
 * by Gemini too (handwriting, Gujarati / Hindi digits); TutorLink's own rules decide on what was read.
 * An unreadable picture is let through: the check must never block the lesson itself.
 */
async function readClassPicture(bytes: Buffer, mimeType: string, aiReading: boolean, aiKey?: string, quick = false, qr = true): Promise<{ kinds: ContactKind[]; detector: "ocr" | "qr" | "ai" }> {
  // `quick` (the whiteboard, where the others wait for this answer before they see a drawing): the shared screen's
  // fast reader (English first, Gujarati and Hindi only where it's unsure) instead of the one for uploaded files.
  const read = async (): Promise<{ kinds: ContactKind[]; via: "ocr" | "qr" }> => {
    if (quick) {
      try {
        const frame = await checkScreenFrame(bytes, qr);
        const byCode = frame.codes.some((c) => qrKinds(c.text).length);
        return { kinds: frame.kinds, via: byCode ? "qr" : "ocr" };
      } catch (e) {
        // Couldn't be read in time: let through, like any unreadable picture (the person's own browser checked it too).
        console.warn("[class-safety] quick read failed:", (e as Error)?.message);
        return { kinds: [], via: "ocr" };
      }
    }
    const ocr = await checkImageBytes(bytes);
    return !ocr.ok && ocr.reason === "contact" ? { kinds: ocr.kinds, via: ocr.via === "qr" ? "qr" : "ocr" } : { kinds: [], via: "ocr" };
  };
  // Gemini gets 6 s: the whiteboard waits for this answer before others see a drawing.
  const [found, ai] = await Promise.all([read(), aiReading ? readTextWithAI(bytes, mimeType, { key: aiKey, timeoutMs: 6_000 }) : Promise.resolve(null)]);
  const kinds = new Set<ContactKind>(found.kinds);
  let detector: "ocr" | "qr" | "ai" = found.kinds.length && found.via === "qr" ? "qr" : "ocr";
  if (ai) {
    const fromAi = scanContact(ai, "file").kinds;
    if (fromAi.length && !kinds.size) detector = "ai";
    for (const k of fromAi) kinds.add(k);
  }
  return { kinds: [...kinds], detector };
}

/** What a class picture holds: read here, plus what the person's own browser read on it (TutorLink's rules decide on it all). */
async function readClassImage(
  s: Awaited<ReturnType<typeof contactSafety>>, lesson: Lesson, source: "board" | "screen" | "camera", dataUrl: string,
  handwriting: string, written: ("email" | "social" | "link")[], qrText: string, seenText: string,
): Promise<{ kinds: ContactKind[]; detector: "ocr" | "qr" | "ai" }> {
  const img = decodeImage(dataUrl, 3 * 1024 * 1024);
  const read = await readClassPicture(img.bytes, img.type, s.aiReading, `${lesson.booking.id}:${source}`, source === "board", s.qr);
  // Digits the person's own browser read in their handwriting (whiteboard, shared screen): TutorLink's rules decide on them too.
  const digits = handwriting.replace(/\?/g, "");
  for (const k of written) if (!read.kinds.includes(k)) read.kinds.push(k);
  // A QR code the person's own browser read on their camera (a WhatsApp, UPI or contact code): what it holds.
  if (qrText && s.qr) for (const k of qrKinds(qrText)) if (!read.kinds.includes(k)) read.kinds.push(k);
  // Printed text the person's own browser read on their camera (a phone screen, a printout): the site's rules.
  if (seenText) for (const k of scanContact(seenText, "file").kinds) if (!read.kinds.includes(k)) read.kinds.push(k);
  if (digits.length >= 10) {
    for (const k of scanContact(digits, "file").kinds) if (!read.kinds.includes(k)) read.kinds.push(k);
  }
  return read;
}

/** A picture of what the person drew on the whiteboard, a frame of their shared screen or of their camera. */
export async function checkClassImage(user: User, lesson: Lesson, source: "board" | "screen" | "camera", dataUrl: string, origin: string, handwriting = "", written: ("email" | "social" | "link")[] = [], qrText = "", seenText = "") {
  requireRole(user, lesson);
  if (!windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  const s = await contactSafety();
  if (source === "camera" ? !s.camera : !s.images) return { found: false as const };
  if (source === "board" && !s.whiteboard) return { found: false as const };
  // Drawing is blocked for now after repeated catches on the whiteboard: the drawing isn't shown.
  if (source === "board") {
    const blockedUntil = await sharingBlockedUntil(user.id, lesson.booking.id, "board");
    if (blockedUntil) return { found: false as const, blockedUntil };
  }
  const read = await readClassImage(s, lesson, source, dataUrl, handwriting, written, qrText, seenText);
  if (!read.kinds.length) return { found: false as const };
  const caught = await caughtInClass(user, lesson, source, read.kinds, `[${LIVE_WHERE[source]}]`, origin, read.detector);
  const blockedUntil = source === "board" ? await sharingBlockedUntil(user.id, lesson.booking.id, "board") : source === "camera" ? await cameraBlockedUntil(user.id, lesson.booking.id) : null;
  return { found: true as const, kinds: read.kinds, ...caught, ...(blockedUntil ? { blockedUntil } : {}) };
}

/**
 * One frame of a shared screen, checked BEFORE anyone else sees it: the sharer's page sends out only frames
 * this says are clean, or frames whose contact details it blacked out at `boxes` and had checked again.
 * Digits the sharer's own browser read in handwriting on the frame count too; they have no place to black
 * out, so the page pauses the share instead (`maskable` false). `record`: the first catch while sharing is
 * recorded like any other catch (warnings, the ladder); the frames after it aren't counted again.
 * `rest`: the picture holds only the parts that changed, with what was read on the rest of the screen before. Nothing
 * read from the frame is stored; it goes back to the person sharing, for their next change.
 */
async function readScreenFrame(s: Awaited<ReturnType<typeof contactSafety>>, dataUrl: string, handwriting: string, rest?: FrameRest, signal?: AbortSignal) {
  const img = decodeImage(dataUrl, 4 * 1024 * 1024);
  const frame = await checkScreenFrame(img.bytes, s.qr, rest, signal);
  const kinds = new Set<ContactKind>(frame.kinds);
  let maskable = frame.maskable;
  const digits = handwriting.replace(/\?/g, "");
  if (digits.length >= 10) {
    const written = scanContact(digits, "file").kinds;
    for (const k of written) kinds.add(k);
    if (written.length) maskable = false;
  }
  return { kinds, frame, maskable };
}

export async function checkSharedScreenFrame(user: User, lesson: Lesson, dataUrl: string, origin: string, record: boolean, handwriting = "", rest?: FrameRest, signal?: AbortSignal) {
  requireRole(user, lesson);
  if (!windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  const s = await contactSafety();
  if (!s.images || !s.screenShare) return { checked: false as const, found: false as const };
  // Sharing is blocked for now after repeated catches on this person's screen: the page stops the share.
  const blocked = await sharingBlockedUntil(user.id, lesson.booking.id, "screen");
  if (blocked) return { checked: true as const, found: false as const, blockedUntil: blocked };
  const { kinds, frame, maskable } = await readScreenFrame(s, dataUrl, handwriting, rest, signal);
  const read = { lines: frame.lines, codes: frame.codes };
  // Nothing found, though a long number may still need hiding while it's typed (not a catch).
  if (!kinds.size) return { checked: true as const, found: false as const, boxes: frame.boxes, maskable: true, ...read };
  const caught = record ? await caughtInClass(user, lesson, "screen", [...kinds], `[${LIVE_WHERE.screen}]`, origin, "ocr") : {};
  const blockedUntil = record ? await sharingBlockedUntil(user.id, lesson.booking.id, "screen") : null;
  return { checked: true as const, found: true as const, kinds: [...kinds], boxes: frame.boxes, maskable, ...read, ...caught, ...(blockedUntil ? { blockedUntil } : {}) };
}

/* ─── Guests: what they say, draw, show on camera or share is checked too ─────
 * A guest has no account, so nothing is recorded against one (Chat safety's catches belong to accounts). The
 * guest's own page sends its claim (the secret from knocking) with each check. One warning: the first catch
 * turns their microphone (said) or camera (shown) off for the rest of the class (LiveKit enforces it, and a
 * rejoin gets a pass without it); the second removes them from the class for good. Each catch is in the audit
 * log and staff are alerted. A guest's own device doesn't read the others (an outsider can't get the tutor cut).
 */

export interface ClassGuest {
  id: string;
  name: string;
  identity: string;
  /** Where they were caught once already (null: not yet). */
  caught: LiveSource | null;
}

const guestCatchOf = (decidedBy: unknown): LiveSource | null => {
  const m = /^safety:(speech|board|screen|camera)$/.exec(String(decidedBy ?? ""));
  return m ? (m[1] as LiveSource) : null;
};

const toGuest = (g: Record<string, unknown>): ClassGuest => ({ id: String(g.id), name: String(g.name), identity: guestIdentity(String(g.id)), caught: guestCatchOf(g.decided_by) });

/** The guest behind a claim, let into this lesson and not removed; otherwise the check is refused. */
export async function guestFromClaim(claimId: unknown, lesson: Lesson): Promise<ClassGuest> {
  if (typeof claimId !== "string" || !/^[a-f0-9]{36}$/.test(claimId)) throw new ClassError("Please sign in to continue.", 401);
  const g = await (await db()).findOne(
    "class_guests",
    { claim_hash: claimHash(claimId), booking_id: lesson.booking.id, created_at: { $gt: ago(GUEST_HOURS * 3600) } },
    { projection: { id: 1, name: 1, status: 1, decided_by: 1 } },
  );
  if (!g || g.status !== "approved") throw new ClassError("You're not in this class.", 403);
  if (!windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  return toGuest(g);
}

async function guestByIdentity(lesson: Lesson, hex: string): Promise<ClassGuest | null> {
  // The identity carries the first 12 hex digits of the guest's id: "xxxxxxxx-xxxx…".
  if (!/^[0-9a-f]{12}$/.test(hex)) return null;
  const g = await (await db()).findOne(
    "class_guests",
    { booking_id: lesson.booking.id, status: "approved", id: { $regex: `^${hex.slice(0, 8)}-${hex.slice(8, 12)}` } },
    { projection: { id: 1, name: 1, decided_by: 1 } },
  );
  return g ? toGuest(g) : null;
}

type GuestCatch = { strikes: number; level: SafetyMessage["level"]; removed: boolean; suspended: false; repeat?: true; micOffUntil?: string; blockedUntil?: string };

/** A guest's contact details were caught: one warning (microphone or camera off for the rest of the class), then removal. */
async function guestCaught(guest: ClassGuest, lesson: Lesson, source: LiveSource, kinds: ContactKind[], heardBy?: string): Promise<GuestCatch> {
  // One step at a time (in one update, so two checks at once can't both count as the first), and the same
  // words from the guest's own device and from the tutor's count once: within 20 seconds it isn't another try.
  const caughtBefore = { $regexMatch: { input: { $ifNull: ["$decided_by", ""] }, regex: "^safety:" } };
  const row = await (await db()).findOneAndUpdate(
    "class_guests",
    { _id: guest.id, status: "approved", $nor: [{ decided_by: { $regex: "^safety:" }, decided_at: { $gt: ago(20) } }] },
    [
      {
        $set: {
          status: { $cond: [caughtBefore, "denied", "$status"] },
          decided_by: { $cond: [caughtBefore, "safety:removed", lit(`safety:${source}`)] },
          decided_at: lit(nowIso()),
        },
      },
    ],
  );
  if (!row) return { strikes: 1, level: "warning", removed: false, suspended: false, repeat: true };
  const removed = row.status === "denied";
  const rest = new Date(windowOf(lesson).closesAt).toISOString();
  const micOff = !removed && source === "speech";
  const cameraOff = !removed && source === "camera";
  const room = roomFor(lesson.booking.id);
  const level: SafetyMessage["level"] = removed ? "removed" : "warning";
  const strikes = removed ? 2 : 1;
  console.info(`[class-safety] ${source} caught ${kinds.join("+")} · guest · ${strikes} (${level}) · ${lesson.booking.id}`);
  const message: SafetyMessage = {
    type: TOPIC.safety, name: `${guest.name} (guest)`, identity: guest.identity, source, kinds, strikes, removed, level, muteAt: 0,
    ...(micOff ? { micOffUntil: rest } : {}), ...(heardBy ? { heard: true } : {}),
  };
  after(async () => {
    await broadcastToRoom(room, message);
    if (micOff || cameraOff) await setPublishAllowed(room, guest.identity, { microphone: !micOff, camera: !cameraOff });
    if (!removed) return;
    // Their own page leaves by itself; this is for a page that doesn't.
    await new Promise((done) => setTimeout(done, 3000));
    await removeFromRoom(room, guest.identity);
  });
  await auditDirect("system", removed ? "classroom.guest_removed" : "classroom.guest_caught", "booking", lesson.booking.id, { guest: guest.name, source, kinds, ...(heardBy ? { heardBy } : {}) }).catch(() => {});
  await alertStaff("reports.moderate", {
    title: removed ? `Guest removed from a lesson: ${guest.name}` : `Contact details blocked: ${guest.name} (guest)`,
    body: `${LIVE_WHERE[source]}${heardBy ? ` (heard by ${heardBy}'s device)` : ""} (${kinds.join(", ")}). ${removed ? "Second time, so they were removed from the class." : micOff ? "Their microphone is off for the rest of the class." : cameraOff ? "Their camera is off for the rest of the class." : "First warning."}`,
    href: `/admin/bookings?id=${lesson.booking.id}`,
  });
  return { strikes, level, removed, suspended: false, ...(micOff ? { micOffUntil: rest } : {}), ...(cameraOff ? { blockedUntil: rest } : {}) };
}

/** A guest's own device heard contact details in what they said. */
export async function guestSpeech(guest: ClassGuest, lesson: Lesson, kinds: ContactKind[]) {
  if (!kinds.length) throw new ClassError("Nothing to record.");
  const s = await contactSafety();
  if (!s.voice) return { found: false as const };
  // Their microphone is already off for the rest of the class: nobody heard it.
  if (guest.caught === "speech") return { found: false as const, paused: true };
  return { found: true as const, kinds, ...(await guestCaught(guest, lesson, "speech", kinds)) };
}

/** A guest's whiteboard drawing or camera picture (as checkClassImage). */
export async function guestClassImage(guest: ClassGuest, lesson: Lesson, source: "board" | "screen" | "camera", dataUrl: string, handwriting = "", written: ("email" | "social" | "link")[] = [], qrText = "", seenText = "") {
  const s = await contactSafety();
  if (source === "camera" ? !s.camera : !s.images) return { found: false as const };
  if (source === "board" && !s.whiteboard) return { found: false as const };
  const read = await readClassImage(s, lesson, source, dataUrl, handwriting, written, qrText, seenText);
  if (!read.kinds.length) return { found: false as const };
  return { found: true as const, kinds: read.kinds, ...(await guestCaught(guest, lesson, source, read.kinds)) };
}

/** One frame of a guest's shared screen, checked before the others see it (as checkSharedScreenFrame). */
export async function guestScreenFrame(guest: ClassGuest, lesson: Lesson, dataUrl: string, record: boolean, handwriting = "", rest?: FrameRest, signal?: AbortSignal) {
  const s = await contactSafety();
  if (!s.images || !s.screenShare) return { checked: false as const, found: false as const };
  const { kinds, frame, maskable } = await readScreenFrame(s, dataUrl, handwriting, rest, signal);
  const read = { lines: frame.lines, codes: frame.codes };
  if (!kinds.size) return { checked: true as const, found: false as const, boxes: frame.boxes, maskable: true, ...read };
  const caught = record ? await guestCaught(guest, lesson, "screen", [...kinds]) : {};
  return { checked: true as const, found: true as const, kinds: [...kinds], boxes: frame.boxes, maskable, ...read, ...caught };
}

/**
 * Someone started or stopped recording the class on their own device (the class shows everyone who is
 * recording). Only the time goes into the audit log: the recording itself never reaches TutorLink.
 */
export async function noteRecording(user: User, lesson: Lesson, on: boolean) {
  requireRole(user, lesson);
  if (on && !windowOf(lesson).canJoin) throw new ClassError("This class isn't open.", 403);
  await auditDirect(user.id, on ? "classroom.recording_start" : "classroom.recording_stop", "booking", lesson.booking.id);
}

/**
 * A long handwritten number that might have been maths, shown on the whiteboard after the writer said it was:
 * a note in Admin → Reports with the number masked (first and last two digits), so moderators can look.
 */
export async function boardMaybeShown(user: User, lesson: Lesson, digits: string) {
  requireRole(user, lesson);
  const d = digits.slice(0, 20);
  const masked = d.length > 4 ? `${d.slice(0, 2)}${"•".repeat(d.length - 4)}${d.slice(-2)}` : "••••";
  const who = shortName(user.firstName, user.lastName);
  await insertReport(user.id, user.id, "Possible contact details shown on the whiteboard", `In the live class of lesson ${lesson.booking.id}, ${who} wrote something that looked like contact details (${masked}) and chose "It's fine, show it".`);
  await alertStaff("reports.moderate", { title: `Possible contact details on the whiteboard: ${who}`, body: `${masked}, shown after they said it was fine.`, href: "/admin/reports" });
}

export const CLASS_REPORT_REASONS = {
  asked_contact: "Asked for my phone number, email or social media",
  shared_contact: "Shared their own contact details",
  pay_outside: "Asked to pay or meet outside TutorLink",
  other: "Something else",
} as const;

/** "Report" in the class: the other side of the lesson, to Admin → Reports. */
export async function reportFromClass(user: User, lesson: Lesson, reason: keyof typeof CLASS_REPORT_REASONS, details: string, origin: string) {
  const role = requireRole(user, lesson);
  if (role === "staff") throw new ClassError("Staff can act on the lesson directly from Admin → Bookings.");
  const target = role === "tutor" ? lesson.booking.bookerId : lesson.tutorUserId;
  if (!target) throw new ClassError("There's no one to report in this lesson.");
  const found = scanContact(details, "chat");
  const note = (found.found ? maskMatches(details, found.matches) : details).trim().slice(0, 2000);
  await insertReport(user.id, target, CLASS_REPORT_REASONS[reason], `From the live class of lesson ${lesson.booking.id}.${note ? ` ${note}` : ""}`);
  await alertModerators({ title: "New report from a lesson", body: `${CLASS_REPORT_REASONS[reason]}. Review it in Reports.`, href: "/admin/reports" }, origin);
}

/** How long a whiteboard image link stays valid: until the room closes, plus an hour. */
const linkSeconds = (lesson: Lesson) => Math.max(600, Math.min(12 * 3600, Math.ceil((windowOf(lesson).closesAt - Date.now()) / 1000) + 3600));

/** A picture for the whiteboard (the tutor's, or the student's once the tutor lets them draw), read for contact details first. */
export async function storeBoardImage(user: User, lesson: Lesson, dataUrl: string): Promise<string> {
  requireRole(user, lesson);
  const img = decodeImage(dataUrl, 6 * 1024 * 1024);
  await checkImage(user.id, lesson, img.bytes, "whiteboard image");
  const path = `classroom/${lesson.booking.id}/paste-${fileStamp()}.${img.ext}`;
  await storePrivateBytes(path, img.bytes, img.type);
  return signedDownload(path, linkSeconds(lesson));
}

/** Saves a copy of the board to the lesson page (the tutor, or the student for themselves; only the tutor can delete one). */
export async function shareBoard(user: User, lesson: Lesson, input: { title: string; image: string; recipients: string[] }) {
  const role = requireRole(user, lesson);
  if (!isHostRole(role)) input = { ...input, recipients: [] };
  const img = decodeImage(input.image, 8 * 1024 * 1024);
  await checkImage(user.id, lesson, img.bytes, "shared whiteboard");
  const title = input.title.trim().slice(0, 120) || "Class whiteboard";
  if (scanContact(title, "chat").found) throw new ClassError(blockedMessage(scanContact(title, "chat").kinds, "note"), 422);
  const path = `classroom/${lesson.booking.id}/board-${fileStamp()}.${img.ext}`;
  await storePrivateBytes(path, img.bytes, img.type);
  const recipients = input.recipients.filter((r) => /^[\w-]{1,80}$/.test(r)).slice(0, 50);
  const row = { id: globalThis.crypto.randomUUID(), created_at: nowIso() };
  await (await db()).insertOne("class_boards", {
    _id: row.id, id: row.id, booking_id: lesson.booking.id, title, image_path: path, shared_by: user.id, shared_by_name: user.firstName ?? "", recipients, created_at: row.created_at,
  });
  if (user.id !== lesson.booking.bookerId) {
    await notifyDirect(lesson.booking.bookerId, { title: "A whiteboard from your lesson", body: `${user.firstName} shared "${title}" with you.`, href: `/dashboard/bookings/${lesson.booking.id}` });
  }
  return { id: row.id as string, title, createdAt: iso(row.created_at)! };
}

/**
 * A page of the board kept on the lesson page without anyone asking (while the class runs and when the host
 * leaves), so the work isn't lost. One copy per page: a newer one replaces it. The drawings were already checked
 * as they were made, so a copy that can't be kept is left out quietly.
 */
export async function keepBoardPage(user: User, lesson: Lesson, input: { page: number; pages: number; image: string }): Promise<boolean> {
  requireRole(user, lesson, true);
  const img = decodeImage(input.image, 8 * 1024 * 1024);
  if (!(await checkImageBytes(img.bytes)).ok) return false;
  const path = `classroom/${lesson.booking.id}/board-${fileStamp()}.${img.ext}`;
  await storePrivateBytes(path, img.bytes, img.type);
  const d = await db();
  const key = `auto-${lesson.booking.id}-${input.page}`;
  const first = !(await d.count("class_boards", { booking_id: lesson.booking.id, auto_page: { $ne: null } }));
  const before = await d.findOneAndUpdate(
    "class_boards",
    { _id: key },
    {
      $set: { title: input.page || input.pages > 1 ? `Whiteboard, page ${input.page + 1}` : "Whiteboard", image_path: path, shared_by: user.id, shared_by_name: user.firstName ?? "", created_at: nowIso() },
      $setOnInsert: { id: globalThis.crypto.randomUUID(), booking_id: lesson.booking.id, auto_page: input.page, recipients: [] },
    },
    { upsert: true, returnBefore: true },
  );
  if (before?.image_path) await removeFile(PRIVATE_BUCKET, String(before.image_path)).catch((e) => console.error("[classroom] couldn't delete an older board picture", (e as Error)?.message));
  else if (first && user.id !== lesson.booking.bookerId) {
    await notifyDirect(lesson.booking.bookerId, { title: "The whiteboard from your lesson", body: "What was drawn in class is on the lesson page.", href: `/dashboard/bookings/${lesson.booking.id}` });
  }
  return true;
}

/** The most one saved board may take (JSON). */
const MAX_BOARD_STATE = 3_400_000;

/**
 * The live board itself (its drawings, pages and paper), saved by the host's page every few seconds, so it comes
 * back after a refresh or when the class is opened again. Pictures are kept as their stored path, never as a link
 * (links expire): only ones the server signed for this lesson.
 */
export async function saveBoardState(user: User, lesson: Lesson, strokes: Record<string, unknown>[], meta: { page: number; pages: number; paper: string }): Promise<void> {
  requireRole(user, lesson, true);
  const clean: Record<string, unknown>[] = [];
  for (const s of strokes) {
    if (s.tool === "image") {
      const path = typeof s.url === "string" ? pathOfSignedDownload(s.url) : null;
      if (!path?.startsWith(`classroom/${lesson.booking.id}/`)) continue;
      const { url: _url, ...rest } = s;
      void _url;
      clean.push({ ...rest, path });
    } else if (s.tool !== "text" || (typeof s.text === "string" && !scanContact(s.text, "chat").found)) clean.push(s);
  }
  const json = JSON.stringify(clean);
  if (json.length > MAX_BOARD_STATE) throw new ClassError("The board is too large to save.", 413);
  await upsertSession(lesson.booking.id, { board: lit({ strokes: json, meta, at: nowIso() }) });
}

/** The saved board, with fresh links for its pictures, or null. */
export async function loadBoardState(user: User, lesson: Lesson): Promise<{ strokes: Record<string, unknown>[]; meta: { page: number; pages: number; paper: string } } | null> {
  requireRole(user, lesson, true);
  const row = await (await db()).findOne("class_sessions", { _id: lesson.booking.id }, { projection: { board: 1 } });
  const board = row?.board as { strokes: string; meta: { page: number; pages: number; paper: string } } | null | undefined;
  if (!board) return null;
  const strokes = JSON.parse(board.strokes) as Record<string, unknown>[];
  const seconds = linkSeconds(lesson);
  return {
    meta: board.meta,
    strokes: await Promise.all(
      strokes.map(async (s) => {
        if (s.tool !== "image") return s;
        const { path, ...rest } = s;
        return { ...rest, url: await signedDownload(String(path), seconds) };
      }),
    ),
  };
}

export async function listBoards(user: User, lesson: Lesson) {
  requireRole(user, lesson);
  const rows = await (await db()).find("class_boards", { booking_id: lesson.booking.id }, { sort: { created_at: -1 }, limit: 100, projection: { id: 1, title: 1, image_path: 1, shared_by_name: 1, created_at: 1 } });
  return Promise.all(rows.map(async (r) => ({ id: r.id as string, title: r.title as string, sharedBy: r.shared_by_name as string, createdAt: iso(r.created_at)!, url: await signedDownload(r.image_path as string, 3600) })));
}

export async function deleteBoard(user: User, lesson: Lesson, id: string) {
  requireRole(user, lesson, true);
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new ClassError("That board doesn't exist.", 404);
  const d = await db();
  const board = await d.findOne("class_boards", { id, booking_id: lesson.booking.id }, { projection: { image_path: 1 } });
  if (!board || !(await d.deleteOne("class_boards", { id, booking_id: lesson.booking.id }))) throw new ClassError("That board doesn't exist.", 404);
  await removeFile(PRIVATE_BUCKET, String(board.image_path)).catch((e) => console.error("[classroom] couldn't delete a board's picture", (e as Error)?.message));
}

// No O/0 or I/1: the code is read off a screen and typed.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newPushCode() {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length] + (i === 3 ? "-" : "");
  return out;
}

/** The code the desktop snipping helper uses for this lesson's board. Re-opening the panel returns the same one. */
export async function pushCode(user: User, lesson: Lesson): Promise<{ code: string; expiresAt: string }> {
  requireRole(user, lesson, true);
  const w = windowOf(lesson);
  if (!w.canJoin) windowError(w);
  const d = await db();
  const existing = await d.findOne("board_push_codes", { booking_id: lesson.booking.id, owner_id: user.id, expires_at: { $gt: nowIso() } }, { sort: { expires_at: -1 }, projection: { code: 1, expires_at: 1 } });
  if (existing) return { code: existing.code as string, expiresAt: iso(existing.expires_at)! };
  const expires = new Date(Math.min(Date.now() + 12 * 3600_000, w.closesAt + 30 * 60_000));
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newPushCode();
    try {
      await d.insertOne("board_push_codes", { _id: code, code, booking_id: lesson.booking.id, owner_id: user.id, used: 0, expires_at: expires.toISOString(), created_at: nowIso() });
      return { code, expiresAt: expires.toISOString() };
    } catch (e) {
      // Taken already: try another code.
      if (duplicateIndex(e) === null) throw e;
    }
  }
  throw new ClassError("Couldn't make a code. Please try again.", 503);
}

export const validPushCode = (code: string) => /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code);

/** The helper (no session; the code is its only credential) posts one image. */
export async function acceptPush(code: string, dataUrl: string): Promise<void> {
  if (!validPushCode(code)) throw new ClassError("That code doesn't look right.", 400);
  const img = decodeImage(dataUrl, 8 * 1024 * 1024);
  // Claim a slot and check the code in one step, so parallel requests can't pass the cap.
  const d = await db();
  const linked = await d.findOneAndUpdate("board_push_codes", { _id: code, expires_at: { $gt: nowIso() }, used: { $lt: MAX_PUSHES_PER_CODE } }, { $inc: { used: 1 } });
  if (!linked) throw new ClassError("That code isn't valid any more. Open the Snip panel in the classroom for a new one.", 403);
  const lesson = await loadLesson(String(linked.booking_id));
  if (!lesson) throw new ClassError("That lesson doesn't exist any more.", 404);
  await checkImage(String(linked.owner_id), lesson, img.bytes, "snip from the desktop helper");
  const path = `classroom/${lesson.booking.id}/snip-${fileStamp()}.${img.ext}`;
  await storePrivateBytes(path, img.bytes, img.type);
  const id = globalThis.crypto.randomUUID();
  await d.insertOne("board_pushes", { _id: id, id, code, image_path: path, consumed: false, created_at: nowIso() });
}

/** The host's board collects what the helper sent (needs the host's own session, so a leaked code can't read). */
export async function collectPushes(user: User, code: string): Promise<{ id: string; url: string }[]> {
  if (!validPushCode(code)) throw new ClassError("That code doesn't look right.");
  const d = await db();
  const linked = await d.findOne("board_push_codes", { _id: code, owner_id: user.id }, { projection: { booking_id: 1 } });
  if (!linked) throw new ClassError("That isn't your code.", 403);
  const lesson = await loadLesson(String(linked.booking_id));
  if (!lesson) return [];
  // Each snip is claimed on its own (consumed false → true), so two collectors at once never both get it.
  const waiting = await d.find("board_pushes", { code, consumed: false }, { sort: { created_at: 1 }, limit: 10, projection: { id: 1 } });
  const rows = (await Promise.all(waiting.map((w) => d.findOneAndUpdate("board_pushes", { _id: w.id, consumed: false }, { $set: { consumed: true } })))).filter((r) => !!r);
  const sorted = [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  return Promise.all(sorted.map(async (r) => ({ id: r.id as string, url: await signedDownload(r.image_path as string, linkSeconds(lesson)) })));
}

export async function pushCodeLesson(code: string): Promise<boolean> {
  if (!validPushCode(code)) return false;
  return (await (await db()).count("board_push_codes", { _id: code, expires_at: { $gt: nowIso() } })) > 0;
}

/* ─── Transcript, snapshots and the recap ──────────────────────────────────── */

const maskText = (text: string) => {
  const found = scanContact(text, "chat");
  return found.found ? maskMatches(text, found.matches) : text;
};

/** Saves the host's transcript (contact details masked). Snapshots and the AI recap are done afterwards. */
export async function saveTranscript(user: User, lesson: Lesson, transcript: string, part: string): Promise<void> {
  requireRole(user, lesson, true);
  const masked = transcript
    .split("\n")
    .map((line) => maskText(line))
    .join("\n")
    .slice(0, 200_000);
  if (!masked.trim()) return; // nothing said: what's already saved stays
  // Each visit to the class is its own part, saved again as it grows; the lesson page shows them in order. (A
  // staff member's copy would repeat the tutor's, so it's kept only when the tutor saved nothing.)
  const d = await db();
  const row = await d.findOne("class_sessions", { _id: lesson.booking.id }, { projection: { transcript: 1, transcript_parts: 1 } });
  type Part = { key: string; by: string; text: string };
  const parts: Part[] = Array.isArray(row?.transcript_parts) ? (row.transcript_parts as Part[]) : row?.transcript ? [{ key: "earlier", by: "tutor", text: String(row.transcript) }] : [];
  const by = roleOf(user, lesson) ?? "tutor";
  if (by === "staff" && parts.some((p) => p.by !== "staff")) return;
  const kept = by === "staff" ? [...parts] : parts.filter((p) => p.by !== "staff");
  const at = kept.findIndex((p) => p.key === part);
  if (at >= 0) kept[at] = { key: part, by, text: masked };
  else kept.push({ key: part, by, text: masked });
  const all = kept.slice(-20);
  await upsertSession(lesson.booking.id, { transcript_parts: lit(all), transcript: lit(all.map((p) => p.text.trimEnd()).join("\n").slice(0, 400_000)) });
}

/** Stores snapshot images (each read for contact details first) next to the transcript. Runs after the response. */
export async function saveSnapshots(user: User, lesson: Lesson, snapshots: { title: string; image: string; at: string }[]): Promise<number> {
  requireRole(user, lesson, true);
  const kept: { path: string; title: string; at: string }[] = [];
  for (const s of snapshots.slice(0, 20)) {
    try {
      const img = decodeImage(s.image, 4 * 1024 * 1024);
      const check = await checkImageBytes(img.bytes);
      if (!check.ok) {
        if (check.reason === "contact") await flagLesson(user.id, lesson, check.kinds, "class snapshot");
        continue;
      }
      const path = `classroom/${lesson.booking.id}/snap-${fileStamp()}.${img.ext}`;
      await storePrivateBytes(path, img.bytes, img.type);
      kept.push({ path, title: s.title.slice(0, 80), at: s.at.slice(0, 40) });
    } catch (e) {
      console.warn("[classroom] snapshot skipped:", (e as Error)?.message);
    }
  }
  if (kept.length) {
    await (await db()).updateOne("class_sessions", { _id: lesson.booking.id }, [
      { $set: { snapshots: { $concatArrays: [{ $ifNull: ["$snapshots", []] }, lit(kept)] }, updated_at: lit(nowIso()) } },
    ]);
  }
  return kept.length;
}

/** An optional AI recap of the (masked) transcript. Only with GEMINI_API_KEY; nothing is sent anywhere otherwise. */
export async function summarise(lesson: Lesson): Promise<void> {
  const row = await (await db()).findOne("class_sessions", { _id: lesson.booking.id }, { projection: { transcript: 1 } });
  const transcript = (row?.transcript as string | null) ?? "";
  if (!env.geminiKey || transcript.trim().length < 40) return;
  const state = (s: "writing" | "failed" | "done") => db().then((d) => d.updateOne("class_sessions", { _id: lesson.booking.id }, { $set: { summary_state: s, updated_at: nowIso() } }));
  await state("writing");
  const prompt = `You help a tutor review an online lesson. From the transcript below (one line per caption, "[time] Speaker: text"), write a short recap in plain English with these headings:
1. Summary (2-3 sentences)
2. What was taught (bullet points)
3. Homework and next steps (who does what)
4. Topics, in order (with the time they started, when shown)
Do not include phone numbers, email addresses or social media handles.

Transcript:
${transcript}`;
  try {
    const res = await fetch(`${env.geminiUrl}/v1/models/gemini-2.5-flash:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.geminiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 8192 } }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      console.error("[classroom] AI recap failed:", res.status);
      await state("failed");
      return;
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim();
    if (text) {
      const now = nowIso();
      await (await db()).updateOne("class_sessions", { _id: lesson.booking.id }, { $set: { summary: maskText(text).slice(0, 20_000), summary_at: now, summary_state: "done", updated_at: now } });
    } else await state("failed");
  } catch (e) {
    console.error("[classroom] AI recap failed:", (e as Error)?.message);
    await state("failed").catch(() => {});
  }
}

export async function recapFor(user: User, lesson: Lesson) {
  requireRole(user, lesson);
  const row = await (await db()).findOne("class_sessions", { _id: lesson.booking.id }, { projection: { transcript: 1, summary: 1, summary_at: 1, summary_state: 1, snapshots: 1, updated_at: 1 } });
  if (!row) return { transcript: null, summary: null, summaryAt: null, summaryState: null, snapshots: [], aiRecap: !!env.geminiKey };
  const snaps = Array.isArray(row.snapshots) ? (row.snapshots as { path: string; title: string; at: string }[]) : [];
  return {
    transcript: (row.transcript as string | null) ?? null,
    summary: (row.summary as string | null) ?? null,
    summaryAt: iso(row.summary_at),
    // "Writing" for more than a few minutes means the server stopped: it can be asked for again.
    summaryState: row.summary_state === "writing" && String(row.updated_at) > ago(180) ? ("writing" as const) : row.summary ? ("done" as const) : row.summary_state ? ("failed" as const) : ("none" as const),
    snapshots: await Promise.all(snaps.map(async (s) => ({ title: s.title, at: s.at, url: await signedDownload(s.path, 3600) }))),
    aiRecap: !!env.geminiKey,
  };
}

export async function deleteRecap(user: User, lesson: Lesson) {
  requireRole(user, lesson, true);
  const d = await db();
  const row = await d.findOne("class_sessions", { _id: lesson.booking.id }, { projection: { snapshots: 1 } });
  await d.updateOne("class_sessions", { _id: lesson.booking.id }, { $set: { transcript: null, transcript_parts: [], summary: null, summary_at: null, summary_state: null, snapshots: [], updated_at: nowIso() } });
  for (const s of Array.isArray(row?.snapshots) ? (row.snapshots as { path: string }[]) : []) await removeFile(PRIVATE_BUCKET, s.path).catch((e) => console.error("[classroom] couldn't delete a snapshot", (e as Error)?.message));
}

/** The tutor asks for the AI recap again (it failed, or was never written). */
export async function writeRecapAgain(user: User, lesson: Lesson) {
  requireRole(user, lesson, true);
  if (!env.geminiKey) throw new ClassError("AI recaps aren't switched on.", 503);
  await summarise(lesson);
}
