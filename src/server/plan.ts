import "server-only";
import type { Permission, User } from "@/lib/types";
import type { ActionName } from "@/lib/domain/actions";
import type { Loader } from "./load";
import { ago, fromNow, nowIso } from "./db";

/*
 * What each action needs loaded before it runs. Most need the signed-in account's own world; actions
 * about a booking, conversation or job also load the other person's side, and admin actions load
 * their target. Messages and notifications are only loaded where an action reads them.
 */

type Plan = (L: Loader, me: User | null, args: unknown[]) => Promise<void>;

const self: Plan = (L, me) => L.self(me);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

async function cms(L: Loader) {
  await Promise.all([L.load("blog_posts"), L.load("faqs"), L.load("testimonials")]);
}

/**
 * The staff who look after a section (they get an in-app alert, see notifyStaff in actions.ts) and, when
 * the alert has a fixed link, their unread alert for it (so a repeat refreshes it instead of adding one).
 */
async function staffFor(L: Loader, perm: Permission, href?: string) {
  await Promise.all([
    L.load("users", { role: { $in: ["admin", "support"] }, status: "active", permissions: perm }),
    href ? L.load("notifications", { type: "staff", read: false, href }) : Promise.resolve(),
  ]);
}

/** Chat-safety staff, told when this account's contact details are stopped. */
const flagWatchers = (L: Loader, me: User | null) => staffFor(L, "reports.moderate", `/admin/chat-safety?user=${me?.id ?? ""}`);

/** The account's stopped attempts in the last hour (for the automatic pause), and who is told about them. */
async function recentFlags(L: Loader, me: User | null) {
  await Promise.all([L.load("contact_flags", { user_id: me?.id ?? "", created_at: { $gt: ago(3600) } }), flagWatchers(L, me)]);
}

/** The newest `limit` messages of these conversations. */
async function lastMessages(L: Loader, conversationIds: string[], limit: number) {
  const latest = await L.db.find("messages", { conversation_id: { $in: conversationIds } }, { sort: { created_at: -1 }, limit, projection: { id: 1 } });
  return L.byId("messages", latest.map((m) => m.id as string));
}

/** Lessons the scheduler has something to do for: expire, finish or remind. */
export function dueBookings() {
  const now = nowIso();
  const active = { $in: ["confirmed", "in_progress"] };
  return {
    $or: [
      { status: "pending", start_utc: { $lte: now } },
      { status: active, end_utc: { $lte: ago(24 * 3600) } },
      { status: active, start_utc: { $gt: now, $lte: fromNow(24 * 3600) }, reminded_24h_at: null },
      { status: active, start_utc: { $gt: now, $lte: fromNow(65 * 60) }, reminded_1h_at: null },
    ],
  };
}

export const PLANS: Record<ActionName, Plan> = {
  updateMe: self,
  saveStudentProfile: self,
  deleteMyAccount: self,
  confirmParentalConsent: (L, _me, [userId]) => L.world([str(userId)]),

  toggleFavorite: async (L, me, [tutorId]) => {
    await Promise.all([L.self(me), L.tutors([str(tutorId)])]);
  },
  saveSearch: self,
  updateSavedSearch: self,
  deleteSavedSearch: self,
  toggleSavedJob: async (L, me, [requirementId]) => {
    await Promise.all([L.self(me), L.byId("requirements", [str(requirementId)])]);
  },

  saveRequirementDraft: async (L, me, [input]) => {
    await Promise.all([L.self(me), L.byId("requirements", [str(obj(input).id)])]);
  },
  publishRequirement: async (L, me) => {
    await Promise.all([L.self(me), staffFor(L, "users.read")]);
  },
  setRequirementStatus: self,
  deleteRequirement: self,

  applyToJob: async (L, me, [requirementId]) => {
    await Promise.all([L.self(me), L.byId("requirements", [str(requirementId)])]);
  },
  setApplicationStatus: async (L, me, [id]) => {
    const [app] = await L.byId("applications", [str(id)]);
    await Promise.all([L.self(me), L.byId("requirements", [app?.requirement_id as string]), L.usersByTutor([app?.tutor_id as string])]);
  },

  validateCoupon: async (L, me, [code]) => {
    await Promise.all([L.self(me), L.load("coupons", { code: String(code ?? "").trim().toUpperCase() })]);
  },
  topUpWallet: self,
  // A quote needs exactly what createBooking does (same checks, same price).
  quoteBooking: (L, me, args) => PLANS.createBooking(L, me, args),
  createBooking: async (L, me, [input]) => {
    const i = obj(input);
    await Promise.all([
      L.world([me?.id], [me?.tutorId, str(i.tutorId)]),
      L.load("bookings", { idempotency_key: String(i.idempotencyKey ?? "") }),
      str(i.couponCode) ? L.load("coupons", { code: String(i.couponCode).trim().toUpperCase() }) : Promise.resolve(),
      staffFor(L, "bookings.manage"),
    ]);
  },
  transitionBooking: async (L, me, [id, to]) => {
    // A reported tutor no-show goes to the staff who handle disputes.
    await Promise.all([L.bookingParticipants(str(id), me), to === "no_show_tutor" ? staffFor(L, "disputes.manage") : null]);
  },
  markPaymentFailed: async (L, me, [id]) => {
    await Promise.all([L.bookingParticipants(str(id), me), staffFor(L, "payments.refund")]);
  },
  // Every lesson the payment covers, with the people in it (their earlier refunds and payouts count).
  recordChargeback: async (L, me, [input]) => {
    const charges = await L.byId("payments", [str(obj(input).paymentId)], "provider_payment_id");
    const shared = await L.byId("payments", charges.map((p) => p.provider_order_id as string | null), "provider_order_id");
    const rows = [...charges, ...shared];
    const bookings = await L.byId("bookings", rows.map((p) => p.booking_id as string | null));
    await L.world(rows.map((p) => p.user_id as string), bookings.map((b) => b.tutor_id as string));
  },
  rescheduleBooking: (L, me, [id]) => L.bookingParticipants(str(id), me),
  requestReschedule: (L, me, [id]) => L.bookingParticipants(str(id), me),
  answerRescheduleRequest: (L, me, [id]) => L.bookingParticipants(str(id), me),
  suggestRescheduleTime: (L, me, [id]) => L.bookingParticipants(str(id), me),
  answerTutorMove: (L, me, [id]) => L.bookingParticipants(str(id), me),
  // The tutor's world holds every lesson of the weekly set.
  acceptWeeklyLessons: (L, me, [id]) => L.bookingParticipants(str(id), me),
  // The tutor's world holds their other upcoming lessons (for "use this link for my other lessons").
  setLessonVideo: (L, me, [id]) => L.bookingParticipants(str(id), me),
  removeLessonVideo: (L, me, [id]) => L.bookingParticipants(str(id), me),
  setLessonRecording: (L, me, [id]) => L.bookingParticipants(str(id), me),
  setMeetingPlace: (L, me, [id]) => L.bookingParticipants(str(id), me),
  // The learner's own lessons (a switch already used, lessons booked with the tutor) and this trial's dispute.
  claimFreeTutorSwitch: async (L, me, [bookingId]) => {
    await Promise.all([L.self(me), L.bookingParticipants(str(bookingId), me)]);
  },
  submitReview: async (L, me, [bookingId]) => {
    await Promise.all([L.bookingParticipants(str(bookingId), me), staffFor(L, "reports.moderate")]);
  },
  respondToReview: self,

  startConversation: async (L, me, [tutorId]) => {
    await Promise.all([L.self(me), L.tutors([str(tutorId)]), L.usersByTutor([str(tutorId)])]);
  },
  contactLearner: async (L, me, [source]) => {
    const s = (source ?? {}) as { bookingId?: unknown; requirementId?: unknown };
    const [bookings, requirements] = await Promise.all([L.byId("bookings", [str(s.bookingId)]), L.byId("requirements", [str(s.requirementId)]), L.self(me)]);
    await L.users([bookings[0]?.booker_id as string, requirements[0]?.owner_id as string]);
  },
  sendMessage: async (L, me, [conversationId]) => {
    const [c] = await L.byId("conversations", [str(conversationId)]);
    await Promise.all([
      L.self(me), L.users([c?.user_id as string]), L.usersByTutor([c?.tutor_id as string]), recentFlags(L, me),
      // An open automatic report about this person's abusive messages, so a second one isn't opened.
      L.load("reports", { reporter_id: "system", target_type: "user", target_id: me?.id ?? "", status: { $in: ["open", "reviewing"] } }),
      // The latest messages, so a number sent a piece at a time is noticed.
      lastMessages(L, [str(conversationId) ?? ""], 45),
    ]);
  },
  markConversationRead: async (L, me, [conversationId]) => {
    await Promise.all([L.self(me), L.byId("conversations", [str(conversationId)]), L.load("messages", { conversation_id: str(conversationId) ?? "", read_at: null })]);
  },
  toggleBlock: async (L, me, [conversationId]) => {
    await Promise.all([L.self(me), L.byId("conversations", [str(conversationId)])]);
  },
  requestChatUnlock: async (L, me) => {
    // Staff who moderate chat are told about the request.
    await Promise.all([L.self(me), L.load("users", { role: { $in: ["admin", "support"] }, status: "active", permissions: "reports.moderate" })]);
  },
  recordContactFlag: async (L, me, [input]) => {
    const i = obj(input);
    await Promise.all([L.self(me), recentFlags(L, me)]);
    if (i.channel === "chat") {
      const [c] = await L.byId("conversations", [str(i.contextId)]);
      await L.usersByTutor([c?.tutor_id as string]);
    } else if (i.channel === "homework") {
      const [hw] = await L.byId("homework", [str(i.contextId)]);
      await L.usersByTutor([hw?.tutor_id as string]);
    }
  },
  report: async (L, me, [input]) => {
    const i = obj(input);
    await Promise.all([L.self(me), staffFor(L, "reports.moderate")]);
    if (i.targetType === "message") {
      const [m] = await L.byId("messages", [str(i.targetId)]);
      await L.byId("conversations", [m?.conversation_id as string]);
    }
  },

  markNotificationRead: async (L, me, [id]) => {
    await Promise.all([L.self(me), L.load("notifications", { id: str(id) ?? "", user_id: me?.id ?? "" })]);
  },
  markAllNotificationsRead: async (L, me) => {
    await Promise.all([L.self(me), L.load("notifications", { user_id: me?.id ?? "", read: false })]);
  },
  markSectionRead: async (L, me) => {
    await Promise.all([L.self(me), L.load("notifications", { user_id: me?.id ?? "", read: false })]);
  },
  setNotificationPref: self,

  saveChild: self,
  removeChild: self,

  addProgressNote: async (L, me, [learnerId]) => {
    await Promise.all([L.self(me), L.byId("children", [str(learnerId)]), flagWatchers(L, me)]);
  },
  assignHomework: async (L, me, [input]) => {
    await Promise.all([L.self(me), L.byId("children", [str(obj(input).learnerId)]), flagWatchers(L, me)]);
  },
  submitHomework: async (L, me, [id]) => {
    const [hw] = await L.byId("homework", [str(id)]);
    await Promise.all([L.self(me), L.usersByTutor([hw?.tutor_id as string]), recentFlags(L, me)]);
  },
  reviewHomework: async (L, me, [id]) => {
    const [hw] = await L.byId("homework", [str(id)]);
    await Promise.all([L.self(me), L.byId("children", [hw?.learner_id as string]), recentFlags(L, me)]);
  },
  setTopicStatus: self,
  addGoal: async (L, me, [input]) => {
    await Promise.all([L.self(me), L.tutors([str(obj(input).tutorId)]), flagWatchers(L, me)]);
  },

  updateTutorProfile: self,
  setAvailability: self,
  setExceptions: self,
  setBookingRules: self,
  setTrial: self,
  saveOnboarding: self,
  submitOnboarding: async (L, me) => {
    await Promise.all([L.self(me), staffFor(L, "users.read"), staffFor(L, "tutors.verify")]);
  },
  submitVerification: async (L, me) => {
    await Promise.all([L.self(me), staffFor(L, "tutors.verify")]);
  },
  buyCredits: self,
  changePlan: self,
  savePayoutAccount: self,

  // What the tutor is owed comes from their whole world: bookings, refunds on them and earlier payouts.
  recordPayout: (L, me, [input]) => L.world([me?.id], [me?.tutorId, str(obj(input).tutorId)]),
  markPayoutFailed: async (L, me, [id]) => {
    const [p] = await L.byId("payouts", [str(id)]);
    await L.world([me?.id], [me?.tutorId, p?.tutor_id as string]);
  },

  openDispute: async (L, me, [bookingId]) => {
    await Promise.all([L.bookingParticipants(str(bookingId), me), staffFor(L, "disputes.manage")]);
  },
  addDisputeNote: disputePlan,
  setDisputeStatus: disputePlan,
  resolveDispute: disputePlan,

  reviewVerification: async (L, me, [id]) => {
    const [vr] = await L.byId("verification_requests", [str(id)]);
    await Promise.all([L.self(me), L.tutors([vr?.tutor_id as string]), L.usersByTutor([vr?.tutor_id as string])]);
  },
  expireVerification: async (L, _me, [id]) => {
    const [vr] = await L.byId("verification_requests", [str(id)]);
    const tutor = vr?.tutor_id as string;
    await Promise.all([L.tutors([tutor]), L.usersByTutor([tutor]), L.load("verification_requests", { tutor_id: tutor ?? "" })]);
  },
  grantMonthlyCredits: async (L, _me, [tutorId]) => {
    const t = str(tutorId) ?? "";
    await Promise.all([L.tutors([t]), L.usersByTutor([t]), L.load("subscriptions", { tutor_id: t }), L.load("lead_transactions", { tutor_id: t })]);
  },
  setUserStatus: async (L, me, [userId, status]) => {
    await Promise.all([L.self(me), status === "suspended" ? suspendedWorld(L, str(userId)) : L.users([str(userId)])]);
  },
  closeSuspendedAccount: (L, _me, [userId]) => suspendedWorld(L, str(userId)),
  setReportStatus: async (L, me, [id]) => {
    const [[rep]] = await Promise.all([L.byId("reports", [str(id)]), L.self(me)]);
    // An accepted appeal reactivates the account it is about.
    if (rep?.target_type === "user") await L.users([rep.target_id as string]);
  },
  moderateReview: async (L, me, [id]) => {
    await Promise.all([L.self(me), L.byId("reviews", [str(id)])]);
  },
  setFlag: self,
  // Lessons booked before each one kept its policy (none are left after the first change).
  updatePolicy: async (L, me) => {
    await Promise.all([L.self(me), L.load("bookings", { policy_snapshot: null, status: { $nin: ["cancelled_by_student", "cancelled_by_tutor", "rescheduled", "refunded"] } })]);
  },
  setPlatformFee: self,
  savePlan: self,
  // A plan tutors are on (any status) can't be removed.
  deletePlan: async (L, me, [id]) => {
    await Promise.all([L.self(me), L.load("subscriptions", { plan: str(id) ?? "" })]);
  },
  movePlan: self,
  saveCreditPack: self,
  deleteCreditPack: self,
  saveCoupon: async (L, me) => {
    await Promise.all([L.self(me), L.load("coupons")]);
  },
  saveSubjectArea: self,
  deleteSubjectArea: self,
  saveSubject: self,
  deleteSubject: async (L, me, [slug]) => {
    const s = str(slug) ?? "";
    await Promise.all([
      L.self(me),
      L.load("tutors", { subjects: s }),
      L.load("requirements", { subject: s }),
      L.load("bookings", { subject: s }),
    ]);
  },
  moveCatalogItem: self,
  loadStarterCatalog: self,
  addListSubjects: self,
  saveContactSafety: self,
  appealContactFlag: async (L, me) => {
    await Promise.all([
      L.self(me),
      L.load("contact_flags", { user_id: me?.id ?? "", created_at: { $gt: ago(7 * 86400) } }),
      L.load("safety_appeals", { user_id: me?.id ?? "", status: "open" }),
      staffFor(L, "reports.moderate", `/admin/chat-safety?user=${me?.id ?? ""}`),
    ]);
  },
  decideAppeal: async (L, me, [appealId]) => {
    const [a] = await L.byId("safety_appeals", [str(appealId)]);
    await Promise.all([L.self(me), L.byId("contact_flags", [a?.flag_id as string]), L.users([a?.user_id as string])]);
  },
  setStaffAccess: async (L, me, [userId]) => {
    await Promise.all([L.self(me), L.users([str(userId)]), L.load("users", { role: "admin" })]);
  },
  updateUserDetails: async (L, me, [userId]) => {
    // A tutor's public profile keeps its own copy of the name and place.
    const [[u]] = await Promise.all([L.byId("users", [str(userId)]), L.self(me)]);
    await L.tutors([u?.tutor_id as string]);
  },
  deleteAccount: async (L, me, [userId]) => {
    await Promise.all([L.self(me), L.world([str(userId)])]);
  },
  setTutorListing: async (L, me, [tutorId]) => {
    await Promise.all([L.self(me), L.tutors([str(tutorId)]), L.usersByTutor([str(tutorId)])]);
  },
  takeDownRequirement: async (L, me, [id]) => {
    const [, , apps] = await Promise.all([L.self(me), L.byId("requirements", [str(id)]), L.byId("applications", [str(id)], "requirement_id")]);
    await L.usersByTutor(apps.map((a) => a.tutor_id as string));
  },
  sendAnnouncement: async (L, me, [audience]) => {
    const roles = audience === "students" ? ["student"] : audience === "parents" ? ["parent"] : audience === "tutors" ? ["tutor"] : ["student", "parent", "tutor"];
    await Promise.all([L.self(me), L.load("users", { role: { $in: roles }, status: "active" })]);
  },
  warnChatUser: async (L, me, [userId]) => {
    await Promise.all([L.self(me), L.users([str(userId)]), L.load("contact_flags", { user_id: str(userId) ?? "", status: "open" })]);
  },
  restrictChat: async (L, me, [userId]) => {
    await Promise.all([L.self(me), L.users([str(userId)]), L.load("contact_flags", { user_id: str(userId) ?? "", status: "open" })]);
  },
  declineChatUnlock: async (L, me, [userId]) => {
    await Promise.all([L.self(me), L.users([str(userId)])]);
  },
  setContactFlagStatus: async (L, me, [ids]) => {
    await Promise.all([L.self(me), L.byId("contact_flags", Array.isArray(ids) ? ids.map(str) : [])]);
  },
  logConversationAccess: async (L, me, [conversationId]) => {
    await Promise.all([
      L.self(me),
      L.byId("conversations", [str(conversationId)]),
      L.load("messages", { conversation_id: str(conversationId) ?? "" }, 2000),
    ]);
  },

  saveBlogPost: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  deleteBlogPost: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  saveFaq: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  deleteFaq: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  moveFaq: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  saveTestimonial: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },
  deleteTestimonial: async (L, me) => {
    await Promise.all([L.self(me), cms(L)]);
  },

  runScheduledJobs: async (L, _me, [onlyBookingId]) => {
    const due = await L.load("bookings", str(onlyBookingId) ? { $and: [{ id: str(onlyBookingId) }, dueBookings()] } : dueBookings(), 500);
    const bookingIds = due.map((b) => b.id as string);
    const tutorIds = due.map((b) => b.tutor_id as string);
    await Promise.all([
      L.byId("disputes", bookingIds, "booking_id"),
      // Weekly lessons share one payment, named only on the first lesson's row: the rows of the same order are
      // needed to refund a later week (see onlineCharge in src/lib/domain/actions.ts).
      L.byId("payments", bookingIds, "booking_id").then((rows) => L.byId("payments", rows.filter((p) => !p.provider_payment_id).map((p) => p.provider_order_id as string | null), "provider_order_id")),
      L.users(due.map((b) => b.booker_id as string)),
      L.usersByTutor(tutorIds),
      L.tutors(tutorIds),
    ]);
  },
};

/** A suspended account with its lessons, jobs and payments, and the people on the other side of its upcoming lessons. */
async function suspendedWorld(L: Loader, userId: string | undefined) {
  await L.world([userId]);
  const u = L.data.users.find((x) => x.id === userId);
  const theirs = L.data.bookings.filter((b) => (b.bookerId === userId || (!!u?.tutorId && b.tutorId === u.tutorId)) && (b.status === "pending" || b.status === "confirmed"));
  const tutors = theirs.map((b) => b.tutorId);
  await Promise.all([L.users(theirs.map((b) => b.bookerId)), L.usersByTutor(tutors), L.tutors(tutors)]);
}

async function disputePlan(L: Loader, me: User | null, [id]: unknown[]) {
  const [d] = await L.byId("disputes", [str(id)]);
  await L.bookingParticipants(d?.booking_id as string, me);
}
