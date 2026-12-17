import "server-only";
import { unstable_cache } from "next/cache";
import type { Permission, User } from "@/lib/types";
import type { Data, LoginEvent } from "@/lib/domain/data";
import { hasPermission } from "@/lib/permissions";
import { isFlagOn } from "@/lib/flags";
import { publicContactSafety } from "@/lib/safety-settings";
import { maskContactInfo } from "@/lib/domain/data";
import { fileNameContact, maskMatches } from "@/lib/domain/contact";
import { db, nowIso, type Q } from "./db";
import { Loader } from "./load";
import { env } from "./env";
import { withoutPrivateDetails } from "./public";

/*
 * What the browser receives: the public marketplace (listed tutors, published reviews and jobs, the
 * catalog, settings and published website content) plus what the signed-in account may see — its own
 * records, the bookings, conversations and learning records it takes part in, and for staff the
 * queues their permissions cover. Other people's accounts are reduced to a name and role.
 *
 * This is the server-side equivalent of row-level policies: nothing outside these rules leaves the
 * database, whatever the browser asks for.
 */

export type ClientState = Data;

type Id = string | null | undefined;
const uniq = (list: Id[]) => [...new Set(list.filter((x): x is string => !!x))];

/** Another person's account as others see it: name, role and time zone only. */
function stub(u: User): User {
  return {
    id: u.id, role: u.role, firstName: u.firstName, lastName: u.lastName, email: "", timezone: u.timezone, createdAt: u.createdAt,
    emailVerified: u.emailVerified, status: u.status, ...(u.tutorId ? { tutorId: u.tutorId } : {}),
  };
}

/** Someone the viewer has no lesson, conversation or class with (a job's poster): only whether they're a student or a parent. */
function stranger(u: User): User {
  return { id: u.id, role: u.role, firstName: "", lastName: "", email: "", timezone: "", createdAt: "", emailVerified: false, status: u.status };
}

async function loginEvents(L: Loader, filter: Q, limit: number): Promise<LoginEvent[]> {
  const rows = await L.db.find("login_events", filter, { sort: { at: -1 }, limit, projection: { user_id: 1, at: 1, device: 1, success: 1 } });
  return rows.map((r) => ({ userId: String(r.user_id), at: new Date(r.at as string).toISOString(), device: String(r.device), success: !!r.success }));
}

/** Conversations reported by someone, or between a family and a tutor with a dispute about one of their lessons. */
async function flaggedConversations(L: Loader) {
  const disputed = await L.db.find("disputes", {}, { projection: { booking_id: 1 } });
  const pairs = await L.db.find("bookings", { id: { $in: [...new Set(disputed.map((x) => x.booking_id as string))] } }, { projection: { tutor_id: 1, booker_id: 1 } });
  const or: Q[] = [{ reported: true }, ...pairs.map((b) => ({ tutor_id: b.tutor_id, user_id: b.booker_id }))];
  // Many disputes: one query per 500 pairs keeps each $or small.
  for (let i = 0; i < or.length; i += 500) await L.load("conversations", { $or: or.slice(i, i + 500) });
}

/** Every string anywhere in a value: the subject slugs the rest of the state refers to are among them. */
function collectStrings(value: unknown, out: Set<string>) {
  if (typeof value === "string") out.add(value);
  else if (Array.isArray(value)) for (const x of value) collectStrings(x, out);
  else if (value && typeof value === "object") for (const x of Object.values(value)) collectStrings(x, out);
}

/*
 * The catalog has tens of thousands of topics; sending them all made every page load and scroll heavy.
 * Visitors get the areas, per-area counts, the hand-written and popular topics, and every topic the
 * rest of their state mentions (tutors' subjects, jobs, their own lessons). Pages search the others
 * through /api/subjects.
 */
function lightCatalog(d: Data): Data["catalog"] {
  const { categories, subjects } = d.catalog;
  const shownAreas = new Set(categories.filter((c) => !c.hidden).map((c) => c.slug));
  const counts: Record<string, number> = Object.fromEntries([...shownAreas].map((slug) => [slug, 0]));
  for (const s of subjects) if (!s.hidden && shownAreas.has(s.category)) counts[s.category]++;
  const mentioned = new Set<string>();
  collectStrings({ ...d, catalog: null }, mentioned);
  // Hand-written topics keep their own summary; the long imported list has none (see Loader.add).
  const kept = subjects.filter((s) => !!s.summary || s.popular || mentioned.has(s.slug));
  return { categories, subjects: kept, counts };
}

/** What everyone may see: listed tutors, published reviews, jobs and content, the catalog and settings. */
async function publicPart(): Promise<Loader> {
  const L = new Loader(await db());
  await Promise.all([
    L.globals(),
    // Tutors whose account is active are listed publicly.
    L.db.distinct("users", "tutor_id", { status: "active", tutor_id: { $ne: null } }).then((ids) => L.load("tutors", { hidden: { $ne: true }, id: { $in: ids } })),
    L.load("reviews", { status: "published" }),
    L.load("requirements", { status: "published" }, 1000),
    L.load("blog_posts", { status: "published" }),
    L.load("faqs", { published: true }),
    L.load("testimonials", { published: true }),
  ]);
  return L;
}

/** Starts reading the public part before it's known who is asking (pass it to buildState), so the two don't wait for each other. */
export function startPublicPart(): Promise<Loader> {
  const p = publicPart();
  p.catch(() => {}); // reported by whoever awaits it
  return p;
}

/** The signed-in account and everything of its own. */
async function ownPart(userId: string): Promise<Loader> {
  const L = new Loader(await db());
  // The account row comes with it, and a tutor's account brings in the tutor profile's records.
  await L.world([userId]);
  return L;
}

export async function buildState(userId: string | null, started?: Promise<Loader>): Promise<ClientState> {
  // Reads only, outside a transaction: the queries can run side by side.
  const [L, own] = await Promise.all([started ?? publicPart(), userId ? ownPart(userId) : null]);
  const d = L.data;
  const listed = new Set(d.registeredTutors.map((t) => t.id));
  d.reviews = d.reviews.filter((r) => listed.has(r.tutorId));
  // Job posters appear only as "student" or "parent" (see stranger).
  const publicOwners = L.users(uniq(d.requirements.map((r) => r.ownerId)));
  publicOwners.catch(() => {}); // awaited below

  let me: User | null = null;
  if (own) {
    L.absorb(own);
    me = d.users.find((u) => u.id === userId) ?? null;
  }
  const can = (p: Permission) => hasPermission(me, p);
  const staff = me?.role === "admin" || me?.role === "support";

  if (me) {
    const myTutor = me.tutorId;
    await Promise.all([
      L.db
        // The latest 3,000, then put back in the order they were sent.
        .find("messages", { conversation_id: { $in: d.conversations.map((c) => c.id) } }, { sort: { created_at: -1 }, limit: 3000 })
        .then((latest) => L.add("messages", latest.reverse())),
      L.load("notifications", { user_id: me.id }, 200),
      // Their own class restrictions and appeals (to see a restriction's end and an appeal's answer).
      L.load("class_restrictions", { user_id: me.id }, 50),
      L.load("safety_appeals", { user_id: me.id }, 50),
      loginEvents(L, { user_id: me.id }, 20).then((list) => (d.loginHistory = list)),
      // Jobs a tutor applied to or saved stay visible after they close.
      myTutor ? L.byId("requirements", d.applications.filter((a) => a.tutorId === myTutor).map((a) => a.requirementId)) : null,
      L.byId("requirements", d.savedJobs[me.id] ?? []),
    ]);
    // The other side of every booking, conversation and learning record.
    const learnerIds = uniq([...d.goals, ...d.homework, ...d.progressNotes].map((x) => x.learnerId));
    await Promise.all([
      L.users([...d.bookings.map((b) => b.bookerId), ...d.conversations.map((c) => c.userId), ...d.requirements.filter((r) => r.ownerId !== me!.id).map((r) => r.ownerId), ...learnerIds]),
      L.usersByTutor([...d.bookings.map((b) => b.tutorId), ...d.conversations.map((c) => c.tutorId), ...d.goals.map((g) => g.tutorId), ...d.applications.map((a) => a.tutorId)]),
      L.tutors([...d.bookings.map((b) => b.tutorId), ...d.conversations.map((c) => c.tutorId), ...(d.favorites[me.id] ?? []), ...d.goals.map((g) => g.tutorId), ...d.applications.map((a) => a.tutorId)]),
      L.byId("children", [...d.bookings.map((b) => b.childId), ...d.conversations.map((c) => c.childId), ...learnerIds]),
    ]);

    if (staff) {
      const loads: Promise<unknown>[] = [];
      if (can("users.read")) {
        loads.push(
          L.load("users"), L.load("tutors"), L.load("children"), L.load("requirements", {}, 3000),
          L.load("applications", {}, 3000),
          loginEvents(L, {}, 500).then((list) => (d.loginHistory = list)),
        );
      }
      if (can("bookings.manage") || can("payments.read") || can("disputes.manage")) loads.push(L.load("bookings", {}, 3000), L.load("tutors"));
      if (can("payments.read")) {
        loads.push(
          L.load("payments", {}, 3000), L.load("wallet_transactions", {}, 3000), L.load("lead_transactions", {}, 3000), L.load("payouts", {}, 3000),
          L.load("subscriptions"), L.load("payout_accounts"),
        );
      }
      if (can("disputes.manage")) loads.push(L.load("disputes", {}, 2000));
      if (can("reports.moderate")) loads.push(L.load("reports", {}, 2000), L.load("reviews", {}, 3000), L.load("contact_flags", {}, 3000), L.load("class_restrictions", {}, 2000), L.load("safety_appeals", {}, 2000));
      if (can("tutors.verify")) loads.push(L.load("verification_requests", {}, 2000), L.load("tutors"));
      if (can("conversations.read_flagged")) loads.push(flaggedConversations(L));
      if (can("audit.read")) loads.push(L.load("audit_logs", {}, 500));
      if (can("settings.manage")) loads.push(L.load("coupons"));
      if (can("content.manage")) loads.push(L.load("blog_posts"), L.load("faqs"), L.load("testimonials"));
      await Promise.all(loads);
      // Names for everyone the staff queues mention (staff who may see all accounts have them already).
      if (!can("users.read")) {
        await Promise.all([
          L.users([
            ...d.bookings.map((b) => b.bookerId), ...d.disputes.map((x) => x.openedBy), ...d.reports.map((x) => x.reporterId), ...d.payments.map((p) => p.userId),
            ...d.conversations.map((c) => c.userId), ...d.auditLogs.map((a) => a.actorId), ...d.contactFlags.flatMap((f) => [f.userId, f.recipientId]),
            ...d.classRestrictions.map((r) => r.userId), ...d.safetyAppeals.map((a) => a.userId),
          ]),
          L.usersByTutor(d.registeredTutors.map((t) => t.id)),
        ]);
      }
    }
  }
  await publicOwners;

  /* ─── Redaction ─────────────────────────────────────────── */
  const myId = me?.id;
  const fullUsers = can("users.read");
  const moderator = can("reports.moderate");
  // Names only of people the viewer has something to do with (staff see everyone their queues mention) and of
  // tutors, whose profiles are public. A job's poster stays anonymous until they book or write to each other.
  const met = new Set<string>(me ? [...d.bookings.map((b) => b.bookerId), ...d.conversations.map((c) => c.userId), ...[...d.goals, ...d.homework, ...d.progressNotes].map((x) => x.learnerId)] : []);
  const named = (u: User) => staff || u.id === myId || !!u.tutorId || met.has(u.id);
  // Chat moderators also see warnings and pauses (Admin → Chat safety).
  d.users = d.users.map((u) => (u.id === myId || fullUsers ? u : moderator && u.chatModeration ? { ...stub(u), chatModeration: u.chatModeration } : named(u) ? stub(u) : stranger(u)));
  // Another family's child, as a tutor sees them: the name, grade, goals and "Notes for tutors" once a lesson is
  // booked for them, never the birth year. Without one (only a conversation, e.g. about a job the tutor applied
  // to), just "a student" and the grade.
  if (!staff) {
    const taught = new Set(d.bookings.filter((b) => !!b.childId && !!me?.tutorId && b.tutorId === me.tutorId && !b.status.startsWith("cancelled")).map((b) => b.childId));
    const booked = new Set(d.bookings.map((b) => b.childId));
    d.children = d.children.map((c) => {
      if (c.parentId === myId) return c;
      if (taught.has(c.id)) return { ...c, birthYear: undefined };
      return { id: c.id, parentId: c.parentId, firstName: booked.has(c.id) ? c.firstName : "Student", grade: c.grade, learningGoals: [], subjects: [] };
    });
    // A tutor's postal code and why they blocked a date ("doctor's appointment") are theirs; others need only the city and the hours.
    d.registeredTutors = d.registeredTutors.map((t) => (t.id === me?.tutorId ? t : withoutPrivateDetails(t)));
  }
  // Other people's job posts: which child it's for and the files' names and places stay with the family.
  if (!staff) {
    d.requirements = d.requirements.map((r) => (r.ownerId === myId ? r : { ...r, childId: undefined, attachments: r.attachments?.map((f, i) => ({ name: `File ${i + 1}`, sizeKb: f.sizeKb })) }));
  }
  // A tutor is only sent their own applications: how many others applied comes as a number.
  const openJobs = d.requirements.filter((r) => r.status === "published").map((r) => r.id);
  if (openJobs.length) {
    const totals = await L.db.aggregate<{ _id: string; n: number }>("applications", [
      { $match: { requirement_id: { $in: openJobs }, status: { $ne: "withdrawn" } } },
      { $group: { _id: "$requirement_id", n: { $sum: 1 } } },
    ]);
    const total = new Map(totals.map((t) => [t._id, t.n]));
    for (const a of d.applications) if (a.status !== "withdrawn" && total.has(a.requirementId)) total.set(a.requirementId, total.get(a.requirementId)! - 1);
    d.requirements = d.requirements.map((r) => ((total.get(r.id) ?? 0) > 0 ? { ...r, otherApplicants: total.get(r.id) } : r));
  }
  if (!moderator) {
    d.contactFlags = [];
    d.classRestrictions = d.classRestrictions.filter((r) => r.userId === myId);
    d.safetyAppeals = d.safetyAppeals.filter((a) => a.userId === myId);
  }
  // The phrase lists are for staff; members get the switches and limits.
  if (!moderator && !can("settings.manage")) d.contactSafety = publicContactSafety(d.contactSafety);
  if (!can("payments.read")) {
    // A tutor also sees refunds on their own lessons (they lower what the tutor is owed), as amounts only:
    // not how the family paid or Razorpay's ids.
    const myLessons = new Set(me?.tutorId ? d.bookings.filter((b) => b.tutorId === me.tutorId).map((b) => b.id) : []);
    d.payments = d.payments
      .filter((p) => p.userId === myId || (p.amountCents < 0 && !!p.bookingId && myLessons.has(p.bookingId)))
      .map((p) => (p.userId === myId ? p : { id: p.id, bookingId: p.bookingId, userId: p.userId, kind: p.kind, amountCents: p.amountCents, currency: p.currency, status: p.status, description: p.description, method: "", createdAt: p.createdAt }));
    d.walletTransactions = d.walletTransactions.filter((t) => t.userId === myId);
    d.payouts = d.payouts.filter((p) => !!me?.tutorId && p.tutorId === me.tutorId);
  }
  // Payout details: the tutor's own in full. Staff who can't send money (payments.read only) see the
  // account number's last 4 digits; staff with payments.refund see it all, to make the transfer.
  d.payoutAccounts = d.payoutAccounts
    .filter((a) => (!!me?.tutorId && a.tutorId === me.tutorId) || can("payments.read"))
    .map((a) => (a.tutorId === me?.tutorId || can("payments.refund") || !a.accountNumber ? a : { ...a, accountNumber: `•••• ${a.accountNumber.slice(-4)}` }));
  if (!can("disputes.manage")) {
    // The other person in a dispute doesn't see contact details in it: they're masked in the description,
    // and evidence files that show them can only be opened by staff and the person who added them.
    d.disputes = d.disputes.map((x) =>
      x.openedBy === myId
        ? { ...x, adminNotes: [] }
        : { ...x, adminNotes: [], details: maskContactInfo(x.details).text, evidence: x.evidence.map((f) => ({ ...(f.staffOnly ? { sizeKb: f.sizeKb, staffOnly: true } : f), name: maskMatches(f.name, fileNameContact(f.name).matches, "[hidden]") })) },
    );
  }
  // A hidden tutor stays visible only to staff, to the tutor, and to people already booking or talking with them.
  if (!staff) {
    const related = new Set([me?.tutorId, ...d.bookings.map((b) => b.tutorId), ...d.conversations.map((c) => c.tutorId)]);
    d.registeredTutors = d.registeredTutors.filter((t) => !t.hidden || related.has(t.id));
  }
  // Rating and review count from the published reviews, as on the public profile (src/server/public.ts):
  // nothing keeps the tutors' own rating / review_count fields up to date.
  const tutorIds = d.registeredTutors.map((t) => t.id);
  const [stats, busy] = tutorIds.length
    ? await Promise.all([
        L.db.aggregate<{ _id: string; avg: number; n: number }>("reviews", [
          { $match: { status: "published", tutor_id: { $in: tutorIds } } },
          { $group: { _id: "$tutor_id", avg: { $avg: "$rating" }, n: { $sum: 1 } } },
        ]),
        L.db.find(
          "bookings",
          { tutor_id: { $in: tutorIds }, status: { $in: ["pending", "confirmed", "in_progress"] }, end_utc: { $gt: nowIso() } },
          { sort: { start_utc: 1 }, limit: 5000, projection: { id: 1, tutor_id: 1, start_utc: 1, duration_min: 1 } },
        ),
      ])
    : [[], []];
  if (tutorIds.length) {
    const byTutor = new Map(stats.map((s) => [s._id, s]));
    d.registeredTutors = d.registeredTutors.map((t) => {
      const s = byTutor.get(t.id);
      return { ...t, rating: s?.n ? Math.round(s.avg * 10) / 10 : null, reviewCount: s?.n ?? 0 };
    });
  }
  // Until online payments are connected, trial lessons are free to book: families see them as free. Staff
  // and the tutor themselves still see the tutor's own trial price (it applies again once payments are on).
  if (!env.paymentsEnabled) d.registeredTutors = d.registeredTutors.map((t) => (staff || t.id === me?.tutorId || !t.trial.priceCents ? t : { ...t, trial: { ...t.trial, priceCents: 0 } }));
  // Other people's upcoming lessons with these tutors, as busy times only (no names, ids or details),
  // so time pickers don't offer a time someone else has already requested or booked.
  const visibleBookings = new Set(d.bookings.map((b) => b.id));
  d.tutorBusy = busy
    .filter((r) => !visibleBookings.has(String(r.id)))
    .map((r) => ({ tutorId: String(r.tutor_id), startUtc: new Date(r.start_utc as string).toISOString(), durationMin: Number(r.duration_min) }));
  // Personal records (learning profile, drafts, preferences, favorites, saved items) are only ever the viewer's own.
  for (const key of ["studentProfiles", "notificationPrefs", "onboarding", "favorites", "savedJobs"] as const) {
    const own = (d[key] as Record<string, unknown>)[myId ?? ""];
    (d as unknown as Record<string, unknown>)[key] = own ? { [myId!]: own } : {};
  }
  d.savedSearches = d.savedSearches.filter((s) => s.userId === myId);
  // Background screening isn't offered: an old request of that kind has nothing to review.
  d.verificationRequests = d.verificationRequests.filter((v) => ["identity", "education", "certification"].includes(v.kind));
  // With Zoom / Google Meet links switched off (Admin → Feature flags), every online lesson uses the TutorLink
  // classroom, where contact details are checked: links saved earlier aren't sent, so every Join opens it.
  if (!isFlagOn(d.flags, "outside_meeting_links", myId)) {
    d.bookings = d.bookings.map((b) => {
      if (!b.videoLink && !b.videoPasscode) return b;
      const { videoLink: _l, videoPasscode: _p, ...rest } = b;
      void _l;
      void _p;
      return rest;
    });
  }
  if (!can("reports.moderate")) d.reports = d.reports.filter((r) => r.reporterId === myId);
  else {
    // Reports filed before the message was kept with them: staff still see what was reported.
    const bare = d.reports.filter((r) => r.targetType === "message" && !r.conversationId);
    const rows = bare.length ? await L.db.find("messages", { id: { $in: bare.map((r) => r.targetId) } }, { projection: { id: 1, conversation_id: 1, sender_id: 1, body: 1 } }) : [];
    const byId = new Map(rows.map((m) => [String(m.id), m]));
    d.reports = d.reports.map((r) => {
      const m = byId.get(r.targetId);
      return r.conversationId || !m ? r : { ...r, conversationId: String(m.conversation_id), senderId: String(m.sender_id), quote: String(m.body ?? "").slice(0, 1000) };
    });
  }
  // Messages are sent only for the viewer's own conversations. Staff load a flagged conversation's
  // messages through logConversationAccess, which records the reason in the audit log first.
  const myConversations = new Set(d.conversations.filter((c) => c.userId === myId || (me?.tutorId && c.tutorId === me.tutorId)).map((c) => c.id));
  d.messages = d.messages.filter((m) => myConversations.has(m.conversationId));
  d.notifications = d.notifications.filter((n) => n.userId === myId);
  d.sessionUserId = myId ?? null;
  // Only the topics this state mentions (see lightCatalog). Admin → Subjects loads the rest from /api/admin/catalog.
  d.catalog = lightCatalog(d);
  return d;
}

/*
 * Visitors who aren't signed in all get the same answer, so it's kept for a short while: the first page of
 * the site then doesn't wait for the database. For 30 seconds it's simply reused; after that the kept answer
 * is still sent at once while a new one is read; older than 5 minutes it's read again first. Changes made
 * through this server clear it (forgetVisitorState). Signed-in accounts never get a kept answer.
 *
 * A server that has just started has nothing in memory, and reading it all takes seconds. It answers with the
 * copy all servers share (Next's data cache), however old, marked `stale` when it isn't recent: the page then
 * asks once more a moment later. Saves that change public pages drop the shared copy (VISITOR_TAG).
 */
export const VISITOR_TAG = "visitor-state";
const VISITOR_FRESH_MS = 30_000;
const VISITOR_KEEP_MS = 5 * 60_000;
let visitor: { at: number; state: ClientState } | null = null;
let visitorRead: Promise<ClientState> | null = null;
let visitorRound = 0;

function readVisitorState(): Promise<ClientState> {
  if (visitorRead) return visitorRead;
  const round = visitorRound;
  const p: Promise<ClientState> = buildState(null)
    .then((state) => {
      // Something changed while this was being read: don't keep it.
      if (round === visitorRound) visitor = { at: Date.now(), state };
      return state;
    })
    .finally(() => {
      if (visitorRead === p) visitorRead = null;
    });
  visitorRead = p;
  return p;
}

/** One copy per release and database, so a new release never reads an answer in an older shape. */
const sharedVisitorState = unstable_cache(async () => ({ at: Date.now(), state: await buildState(null) }), [VISITOR_TAG, process.env.VERCEL_DEPLOYMENT_ID ?? "", env.mongoDb], {
  tags: [VISITOR_TAG],
  revalidate: VISITOR_FRESH_MS / 1000,
});

/** The state for someone who isn't signed in. `later` runs work after the answer is sent. */
export async function visitorState(later: (work: () => Promise<unknown>) => void): Promise<{ state: ClientState; stale?: boolean }> {
  const age = visitor ? Date.now() - visitor.at : Infinity;
  if (visitor && age < VISITOR_KEEP_MS) {
    if (age > VISITOR_FRESH_MS) later(() => readVisitorState().catch((e) => console.error("[state] visitors", (e as Error).message)));
    return { state: visitor.state };
  }
  // After a save on this server, only a new read is sure to include it.
  if (process.env.NODE_ENV === "production" && visitorRound === 0) {
    const shared = await sharedVisitorState();
    if (Date.now() - shared.at < VISITOR_KEEP_MS) {
      visitor ??= shared;
      return { state: shared.state };
    }
    return { state: shared.state, stale: true };
  }
  return { state: await readVisitorState() };
}

export function forgetVisitorState(): void {
  visitor = null;
  visitorRead = null;
  visitorRound++;
}
