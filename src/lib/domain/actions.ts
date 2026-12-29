import type {
  AlertFrequency, Application, ApplicationStatus, AppNotification, AuditLog, AvailabilityException, Booking, BookingEvent, BookingRules, BookingStatus, Child,
  ContactFlag, Conversation, Coupon, Dispute, DisputeStatus, FeatureFlag, Homework, LeadTransaction, LearningGoal, Message, NotificationPrefs, PayMethod,
  Payment, PaymentProvider, Payout, PayoutAccount, PayoutMethod, Permission, SafetyAppeal, ProgressNote, Report, Requirement, RequirementStatus, Review, Role, SavedSearch, StudentProfile, Subject, SubjectCategory,
  Subscription, TeachingMode, TrialConfig, Tutor, User, VerificationKind, VerificationRequest, VerificationStatus, WalletTransaction,
  WeeklyWindow,
} from "@/lib/types";
import {
  CREDITS_PER_APPLICATION, FREE_PLAN_ID, PAY_METHOD_LABEL, activePlanId, findPlan, packPrice, planPrice, starterPlan, studyPackAmount,
  type BookingPolicy, type CreditPack, type Plan, type PlatformCurrency,
  bookingTerms,
} from "@/lib/data/platform";
import { asCurrency, budgetLimits, currencyForCountry, CURRENCIES, formatMoney, fromDollarSetting, isCurrency, rateProblem, trialPriceMax, type Currency } from "@/lib/money";
import { SITE } from "@/lib/site";
import { applyBps, formatDate, formatDateTime, percentOf, sessionPrice } from "@/lib/format";
import { BLOCKING_STATUSES, generateSlots, overlaps, weeklyStarts } from "@/lib/time";
import { isFlagOn } from "@/lib/flags";
import { APPEAL_REASON } from "@/lib/safety";
import { inSection, notePath } from "@/lib/nav-sections";
import { readContactSafety, rulesOf, type ContactSafety } from "@/lib/safety-settings";
import { resolveLocation } from "@/lib/data/geo";
import { askToRescheduleProblem, canSetMeetingPlace, canTransition, cancellationRefund, endMs, freeSwitchCredit, freeSwitchProblem, lateMoveStart, lateToReschedule, MAX_WEEKLY_LESSONS, MEETING_PLACE_MAX, meetingPlaceOf, openRescheduleRequest, openTutorMove, seriesOf, startMs, STATUS_META, termsOf, type Actor } from "@/lib/booking";
import { checkPasscode, parseRecordingLink, parseVideoLink, VIDEO_PROVIDER_LABEL } from "@/lib/video-link";
import { actorFor, hasPermission } from "@/lib/permissions";
import { STARTER_SUBJECTS, STARTER_SUBJECT_CATEGORIES, slugify, subjectName } from "@/lib/data/catalog";
import { ADMIN_ONLY_PERMISSIONS, ALL_PERMISSIONS } from "@/lib/data/users";
import { parseIntroVideo } from "@/lib/video";
import { isPostalCode, postalError, postalLabel, postalRequired } from "@/lib/postal";
import { isCountryCode } from "@/lib/location";
import { BANK_DISPUTE, DAY_MS, payoutBalances, refundedCents } from "@/lib/earnings";
import { agreedRateCents } from "@/lib/agreed-rate";
import { setContactRules, blockedMessage, contactIn, contactRules, fileNameContact, maskMatches, NAME_RULE, numberPiece, redactedExcerpt, scanContact, scanSplitMessages, splitAcrossReplies, type ContactKind } from "./contact";
import { ABUSE_MESSAGE, abusiveIn } from "./respect";
import {
  DEFAULT_NOTIFICATION_PREFS, emptyStudentProfile, fail, maskContactInfo, ok, resolveTutor,
  type BlogPostItem, type CreateBookingInput, type Data, type FaqItem, type Result, type TestimonialItem,
} from "./data";

/*
 * The business rules of the marketplace. They run on the server (src/server/engine.ts) against the
 * rows a request needs, inside a database transaction; the changes they make with `set` are written
 * back when the action returns. Every action checks who is signed in, what they may do, and never
 * trusts prices, statuses or ownership sent by the browser — they are recomputed here.
 */

/** Drops keys whose value is undefined, so a partial update never erases existing fields. */
function definedOnly<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Drops keys sent as null: the person emptied that field (see CLEARABLE in src/lib/store). */
function withoutNulls<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null)) as T;
}

const uid = (p: string) => `${p}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
const nowIso = () => new Date().toISOString();

/**
 * Adds the starter subjects and sub-categories a catalog is missing, keeping everything already there.
 * A starter subject whose name the admin already uses (e.g. their own "Mathematics") receives the
 * starter sub-categories instead of getting a duplicate.
 */
function withStarter(c: { categories: SubjectCategory[]; subjects: Subject[] }) {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const areaFor = new Map<string, string>();
  const newAreas: SubjectCategory[] = [];
  for (const st of STARTER_SUBJECT_CATEGORIES) {
    const existing = c.categories.find((x) => x.slug === st.slug) ?? c.categories.find((x) => same(x.name, st.name));
    areaFor.set(st.slug, existing?.slug ?? st.slug);
    if (!existing) newAreas.push(st);
  }
  const newSubjects = STARTER_SUBJECTS.filter((st) => !c.subjects.some((x) => x.slug === st.slug || same(x.name, st.name))).map((st) => ({
    ...st,
    category: areaFor.get(st.category) ?? st.category,
  }));
  return { catalog: { categories: [...c.categories, ...newAreas], subjects: [...c.subjects, ...newSubjects] }, areas: newAreas.length, subjects: newSubjects.length };
}

/** "algebra" → "algebra", or "algebra-2" when that slug is taken. Empty when the name has no letters or numbers. */
const uniqueSlug = (base: string, taken: string[]): string => {
  if (!base) return "";
  let slug = base;
  for (let n = 2; taken.includes(slug); n++) slug = `${base}-${n}`;
  return slug;
};

/**
 * A card / UPI payment that the server has checked with Stripe or Razorpay (the payment
 * itself) for this one action. Only /api/pay passes it; it can never come from the browser.
 */
export interface VerifiedPayment {
  provider: PaymentProvider;
  paymentId: string;
  orderId: string;
  amount: number;
  currency: Currency;
  /** false: the money is only held (a lesson request), taken when the tutor accepts. */
  captured: boolean;
  /** "Visa •••• 1111", "UPI", … */
  method: string;
}

/** Payment-provider (Stripe / Razorpay) calls an action needs; the engine makes them before anything is saved (a failure saves nothing). */
export type ProviderOp =
  | { kind: "capture"; paymentId: string; amount: number; currency: Currency; bookingId: string }
  | { kind: "refund"; paymentId: string; amount: number; currency: Currency; paymentRowId: string }
  /** Let go of a card hold that won't be taken (the request was declined, cancelled or ran out). */
  | { kind: "release"; paymentId: string; amount: number; currency: Currency; bookingId: string };

export interface DomainEnv {
  /** Card and UPI charges can only be taken once a payment provider (Stripe or Razorpay) is connected. */
  paymentsEnabled: boolean;
  payment?: VerifiedPayment;
  providerOps?: ProviderOp[];
}

const PAYMENTS_OFF = "Card and UPI payments aren't switched on yet, so only free lessons can be booked for now.";

/* Payout details: a UPI ID (name@bank) and an Indian IFSC code (4 letters, 0, 6 letters or digits). */
const UPI_ID = /^[a-z0-9._-]{2,100}@[a-z][a-z0-9.-]{1,63}$/;
const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const PAYOUT_METHOD_LABEL: Record<PayoutMethod, string> = { upi: "UPI", bank: "bank transfer", other: "the method you gave" };
/** Where a payout goes, in words, without the full account number. */
const payoutTarget = (a: PayoutAccount) =>
  a.method === "upi" ? `the UPI ID ${a.upiId}` : a.method === "bank" ? `the bank account ending ${a.accountNumber?.slice(-4)}` : "the payment details you wrote";
const PAY_ONLINE = "Pay online with UPI or a card to continue.";

/** What people read (and get as an email subject) when a lesson's status changes. */
const LESSON_NOTICE: Partial<Record<BookingStatus, string>> = {
  pending: "A lesson request is waiting for your answer",
  confirmed: "Your lesson is confirmed",
  in_progress: "Your lesson has started",
  completed: "Your lesson is marked as completed",
  cancelled_by_student: "Your lesson was cancelled by the student",
  cancelled_by_tutor: "Your lesson was cancelled by the tutor",
  no_show_student: "The student was marked absent from a lesson",
  no_show_tutor: "The tutor was marked absent from a lesson",
};

/** The same for a tutor's job application. */
const APPLICATION_NOTICE: Partial<Record<ApplicationStatus, string>> = {
  shortlisted: "You're on the shortlist for a job",
  contacted: "A family wants to talk about your application",
  trial_requested: "A family would like a trial lesson",
  hired: "You're hired!",
  rejected: "Your application wasn't chosen this time",
};

/** The same for a verification check; staff's note comes along when there is one. */
function verificationNotice(kind: VerificationKind, result: string, note?: string): { title: string; body: string } {
  const title = {
    verified: `Your ${kind} check is approved`,
    rejected: `Your ${kind} check wasn't approved`,
    withdrawn: `Your ${kind} badge was removed`,
    under_review: `We're reviewing your ${kind} documents`,
  }[result] ?? `Your ${kind} check was updated`;
  const next = { verified: "Families now see the badge on your profile.", under_review: "We'll let you know as soon as it's decided." }[result] ?? "You can send new documents from the Verification page.";
  return { title, body: [note?.trim(), next].filter(Boolean).join(" ") };
}

export interface DomainActions {
  // account
  updateMe(patch: Partial<Pick<User, "firstName" | "lastName" | "phone" | "country" | "city" | "state" | "zip" | "timezone">>): Result;
  /**
   * Saves part of the signed-in student's learning profile. `step` records setup progress;
   * `complete` marks setup as finished. Fields left out keep their current values.
   */
  saveStudentProfile(patch: Partial<Omit<StudentProfile, "userId" | "step" | "completedAt" | "updatedAt">>, opts?: { step?: number; complete?: boolean }): Result<StudentProfile>;
  deleteMyAccount(): Result;
  /** Called after the consent link's token was checked. */
  confirmParentalConsent(userId: string, parentEmail: string): Result<User>;
  // discovery
  toggleFavorite(tutorId: string): Result<boolean>;
  saveSearch(input: { kind: SavedSearch["kind"]; label: string; query: Record<string, string>; frequency: AlertFrequency }): Result<SavedSearch>;
  updateSavedSearch(id: string, patch: Partial<Pick<SavedSearch, "label" | "frequency">>): Result;
  deleteSavedSearch(id: string): Result;
  toggleSavedJob(requirementId: string): Result<boolean>;
  // requirements
  saveRequirementDraft(input: Partial<Requirement> & { id?: string }): Result<Requirement>;
  publishRequirement(id: string): Result<Requirement>;
  setRequirementStatus(id: string, status: RequirementStatus): Result;
  deleteRequirement(id: string): Result;
  // applications
  applyToJob(requirementId: string, message: string, proposedRateCents: number): Result<Application>;
  setApplicationStatus(id: string, status: ApplicationStatus): Result;
  // bookings
  createBooking(input: CreateBookingInput): Result<Booking>;
  transitionBooking(id: string, to: BookingStatus, note?: string): Result<Booking>;
  rescheduleBooking(id: string, newStartUtc: string): Result<Booking>;
  /** The person who booked, inside the late window: asks the tutor for a new time (the lesson stays until accepted). */
  requestReschedule(id: string, newStartUtc: string): Result<Booking>;
  /**
   * Answers the open request for a new time: the other side accepts (the lesson moves) or keeps the current
   * time; the side who asked can withdraw it (false).
   */
  answerRescheduleRequest(id: string, accept: boolean): Result<Booking>;
  /** The tutor, in reply to a request for a new time: suggests another time instead (the person who booked accepts or not). */
  suggestRescheduleTime(id: string, newStartUtc: string): Result<Booking>;
  /**
   * The person who booked, on a lesson the tutor moved on their own: the new time works (true), or it doesn't and
   * the lesson is cancelled with a full refund (false).
   */
  answerTutorMove(id: string, works: boolean): Result<Booking>;
  /** The tutor accepts every waiting lesson of a set of weekly lessons at once. Returns how many were accepted. */
  acceptWeeklyLessons(id: string): Result<{ accepted: number }>;
  /**
   * The tutor (or staff who manage bookings) sets the Zoom / Google Meet invite link of an online lesson.
   * With applyToUpcoming, the tutor's other upcoming online lessons that have no link get it too.
   */
  setLessonVideo(bookingId: string, input: { link: string; passcode?: string; applyToUpcoming?: boolean }): Result<{ updated: number }>;
  /** Removes the lesson's Zoom / Google Meet link (the lesson then uses the TutorLink classroom only). */
  removeLessonVideo(bookingId: string): Result<Booking>;
  /** The tutor (or staff) adds or removes ("") the recording link of an online lesson once it has started. */
  setLessonRecording(bookingId: string, link: string): Result<Booking>;
  /** Where an in-person lesson happens: written by the tutor or the person who booked, seen only by them. */
  setMeetingPlace(bookingId: string, place: string): Result<Booking>;
  /** `currency`: the lesson's (the tutor's); fixed-amount codes only work in their own currency. */
  validateCoupon(code: string, subtotalCents: number, currency?: Currency): Result<{ coupon: Coupon; discountCents: number }>;
  /** Adds Study Credits to the signed-in learner's wallet, paid by card or UPI. */
  topUpWallet(packId: string, method: Exclude<PayMethod, "wallet">): Result<WalletTransaction>;
  submitReview(bookingId: string, rating: Review["rating"], body: string): Result<Review>;
  /** Free tutor switch: the trial price back as Study Credits, so the next trial with another tutor is free. */
  claimFreeTutorSwitch(bookingId: string, reason: string): Result<{ creditCents: number; currency: Currency }>;
  respondToReview(reviewId: string, body: string): Result;
  // messaging
  startConversation(tutorId: string, opts?: { childId?: string; subject?: string }): Result<Conversation>;
  /** A tutor opens a chat with a family they teach (from a booking) or whose job they applied to. */
  contactLearner(source: { bookingId?: string; requirementId?: string }): Result<Conversation>;
  sendMessage(conversationId: string, body: string, attachment?: Message["attachment"]): Result<Message>;
  markConversationRead(conversationId: string): Result;
  toggleBlock(conversationId: string): Result<boolean>;
  report(input: Omit<Report, "id" | "reporterId" | "status" | "createdAt">): Result<Report>;
  /**
   * Server only (never callable from the browser): records a file or photo that the server's file
   * check stopped for containing contact details. Returns whether messaging is now paused.
   */
  recordContactFlag(input: { channel: ContactFlag["channel"]; contextId?: string; kinds: ContactKind[]; fileName?: string; detector?: "ocr" | "qr" | "rules"; fileHash?: string }): Result<{ paused: boolean }>;
  /**
   * Server only: a held card / UPI payment couldn't be taken (the hold ran out before the tutor accepted, or the
   * bank declined it). The lesson waits for the family to pay again; both sides are told.
   */
  markPaymentFailed(bookingId: string, reason: string): Result;
  /**
   * A bank dispute on a card payment (src/server/chargebacks.ts; never from the browser). While it's open and once
   * it's lost, the money counts as gone from the lessons it paid for; `rows` is how many payment rows changed.
   */
  recordChargeback(input: { disputeId: string; paymentId: string; amountCents: number; currency: string; outcome: "open" | "won" | "lost" }): Result<{ rows: number }>;
  /** Server only: what a booking would cost (all the booking checks, nothing saved), for checkout. */
  quoteBooking(input: CreateBookingInput): Result<{ charge: number; currency: Currency; instant: boolean; hold: boolean; description: string }>;
  /** A person whose messaging is paused asks Trust & Safety to unlock it (once per pause). */
  requestChatUnlock(note: string): Result;
  // notifications
  markNotificationRead(id: string): Result;
  markAllNotificationsRead(): Result;
  /** Opening a sidebar item reads the notifications whose links open inside it (src/lib/nav-sections.ts). */
  markSectionRead(section: string): Result;
  setNotificationPref(group: keyof NotificationPrefs, channel: keyof NotificationPrefs["messages"], value: boolean): Result;
  // children
  saveChild(input: Omit<Child, "id" | "parentId"> & { id?: string }): Result<Child>;
  removeChild(id: string): Result;
  // learning
  addProgressNote(learnerId: string, body: string, rating?: ProgressNote["rating"], bookingId?: string): Result<ProgressNote>;
  assignHomework(input: Omit<Homework, "id" | "tutorId" | "status" | "createdAt">): Result<Homework>;
  submitHomework(id: string, body: string, fileName?: string, filePath?: string): Result;
  reviewHomework(id: string, body: string, grade?: string): Result;
  setTopicStatus(goalId: string, topic: string, status: LearningGoal["topics"][number]["status"]): Result;
  addGoal(input: Omit<LearningGoal, "id" | "createdAt" | "tutorId"> & { tutorId?: string }): Result<LearningGoal>;
  // tutor
  updateTutorProfile(
    patch: Partial<
      Pick<
        Tutor,
        | "headline" | "bio" | "approach" | "hourlyRateCents" | "currency" | "modes" | "subjects" | "specialties" | "levels" | "languages" | "serviceRadiusMiles" | "learningSupport"
        | "photoUrl" | "introVideoUrl" | "experienceYears" | "category" | "education" | "certifications"
      >
    >,
  ): Result;
  setAvailability(windows: WeeklyWindow[]): Result;
  setExceptions(exceptions: AvailabilityException[]): Result;
  setBookingRules(rules: Partial<BookingRules>): Result;
  setTrial(trial: Partial<TrialConfig>): Result;
  saveOnboarding(step: number, data: Record<string, unknown>): Result;
  submitOnboarding(): Result<Tutor>;
  submitVerification(kind: VerificationKind, documents: { name: string; sizeKb: number; path?: string }[]): Result<VerificationRequest>;
  buyCredits(packId: string): Result<LeadTransaction>;
  changePlan(plan: Subscription["plan"]): Result;
  /** Where the tutor wants to be paid: a UPI ID, an Indian bank account, or written instructions (other countries). */
  savePayoutAccount(input: { method: PayoutMethod; accountHolder: string; upiId?: string; accountNumber?: string; ifsc?: string; bankName?: string; details?: string }): Result<PayoutAccount>;
  // disputes
  openDispute(bookingId: string, reason: Dispute["reason"], details: string, evidence: Dispute["evidence"]): Result<Dispute>;
  addDisputeNote(id: string, body: string): Result;
  setDisputeStatus(id: string, status: DisputeStatus): Result;
  resolveDispute(id: string, outcome: NonNullable<Dispute["resolution"]>["outcome"], amountCents: number, note: string): Result;
  // payouts (staff with payments.refund)
  /**
   * Records a payout staff sent by hand (UPI or bank transfer): at most what the tutor is owed for cleared
   * lessons in that currency. The tutor is told, with the reference.
   */
  recordPayout(input: { tutorId: string; amountCents: number; currency: Currency; method: PayoutMethod; reference: string; sentOn: string; note?: string }): Result<Payout>;
  /** The money didn't arrive (returned by the bank, wrong details): the amount is owed again and the tutor is told. */
  markPayoutFailed(id: string, reason: string): Result;
  // admin
  reviewVerification(id: string, decision: Extract<VerificationStatus, "verified" | "rejected" | "under_review">, note?: string): Result;
  /** Run by the scheduler: a check past its date loses its badge. */
  expireVerification(id: string): Result;
  /** Run by the scheduler: the free plan's job credits, once every 30 days. */
  grantMonthlyCredits(tutorId: string): Result;
  /** Suspending also cancels the person's upcoming lessons (refunded in full, the other side told) and pauses their open jobs. */
  setUserStatus(userId: string, status: User["status"], reason: string): Result<{ lessons: number; jobs: number }>;
  /** Run by the scheduler for accounts paused automatically: the same, for lessons starting within a day (our team may reactivate the account before then). */
  closeSuspendedAccount(userId: string): Result<number>;
  setReportStatus(id: string, status: Report["status"]): Result;
  moderateReview(id: string, status: Review["status"]): Result;
  setFlag(key: string, patch: Partial<Pick<FeatureFlag, "enabled" | "rolloutPercent">>): Result;
  updatePolicy(patch: Partial<BookingPolicy>): Result;
  setPlatformFee(bps: number): Result;
  // plans & credit packs (admin with settings.manage)
  /** Creates (no id) or edits a tutor plan. Starter (id "free") stays free and first; its commission is the platform fee. */
  savePlan(input: { id?: string; name: string; description: string; features: string[]; commissionBps: number; monthlyLeadCredits: number; prices: Record<PlatformCurrency, number>; highlighted?: boolean; hidden?: boolean }): Result<Plan>;
  /** Removes a plan no tutor is on; while tutors are on it, hide it instead. Starter can't be removed. */
  deletePlan(id: string): Result;
  movePlan(id: string, direction: -1 | 1): Result;
  /** Creates (no id) or edits a lead-credit pack. */
  saveCreditPack(input: { id?: string; credits: number; prices: Record<PlatformCurrency, number>; hidden?: boolean }): Result<CreditPack>;
  deleteCreditPack(id: string): Result;
  saveCoupon(input: Omit<Coupon, "id" | "redemptions"> & { id?: string }): Result<Coupon>;
  /** Creates an area (no slug) or edits one (with its slug). The slug is made from the name once and never changes. */
  saveSubjectArea(input: { slug?: string; name: string; description: string; hidden?: boolean }): Result<SubjectCategory>;
  deleteSubjectArea(slug: string): Result;
  saveSubject(input: { slug?: string; name: string; category: string; summary: string; popular?: boolean; hidden?: boolean }): Result<Subject>;
  /** Only for subjects nothing uses yet; otherwise hide it so old records keep its name. */
  deleteSubject(slug: string): Result;
  moveCatalogItem(kind: "area" | "subject", slug: string, direction: -1 | 1): Result;
  /** Adds the ready-made starter list (skipping anything with the same name), for owners who want a head start. */
  loadStarterCatalog(): Result<{ areas: number; subjects: number }>;
  /** Adds names from the search box's long list as sub-categories of one area, skipping names already there. */
  addListSubjects(input: { category: string; names: string[] }): Result<{ added: number; skipped: number }>;
  /** Makes an account staff ("admin" / "support") with these permissions, or removes staff access ("none"). */
  setStaffAccess(userId: string, role: "admin" | "support" | "none", permissions: Permission[]): Result;
  /** Admin → Chat safety → Settings (settings.manage): switches, limits and phrases for the protection. */
  saveContactSafety(input: Partial<ContactSafety>): Result<ContactSafety>;
  /** "This wasn't contact details": asks staff to review the person's latest blocked message or file. */
  appealContactFlag(note: string): Result<SafetyAppeal>;
  /** Staff (reports.moderate) accept or reject an appeal; accepting means it no longer counts (a file can be sent again). */
  decideAppeal(id: string, accept: boolean, note: string): Result;
  /** Staff correct an account's name, phone or location. */
  updateUserDetails(userId: string, patch: Partial<Pick<User, "firstName" | "lastName" | "phone" | "country" | "city" | "state" | "zip">>): Result;
  /** An administrator deletes an account (same rules as deleting your own). */
  deleteAccount(userId: string, reason: string): Result;
  /** Feature a tutor on the home page, or hide their profile from the public site. */
  setTutorListing(tutorId: string, patch: { featured?: boolean; hidden?: boolean }, reason: string): Result;
  /** Closes a job post that breaks the rules; the family is told why. */
  takeDownRequirement(id: string, reason: string): Result;
  /** An in-app announcement to everyone, or to students, parents or tutors. Returns how many accounts got it. */
  sendAnnouncement(audience: "everyone" | "students" | "parents" | "tutors", title: string, body: string, href?: string): Result<number>;
  /** Records why staff opened a private conversation and returns its messages. */
  logConversationAccess(conversationId: string, reason: string): Result<Message[]>;
  // chat safety (staff with reports.moderate)
  /** Sends a formal warning about sharing contact details; their open flags are marked as dealt with. */
  warnChatUser(userId: string, note: string): Result;
  /** Pauses sending messages for `hours` (24, 72, 168 or 720), or lifts a pause with 0. */
  restrictChat(userId: string, hours: number, reason: string): Result;
  setContactFlagStatus(ids: string[], status: ContactFlag["status"]): Result;
  /** Staff answer an "ask to unlock" request with no: messaging stays paused and the person is told. */
  declineChatUnlock(userId: string): Result;
  // website content (admin)
  saveBlogPost(input: Omit<BlogPostItem, "slug"> & { slug?: string }): Result<BlogPostItem>;
  deleteBlogPost(slug: string): Result;
  saveFaq(input: Omit<FaqItem, "id"> & { id?: string }): Result<FaqItem>;
  deleteFaq(id: string): Result;
  moveFaq(id: string, direction: -1 | 1): Result;
  saveTestimonial(input: Omit<TestimonialItem, "id"> & { id?: string }): Result<TestimonialItem>;
  deleteTestimonial(id: string): Result;
  // background jobs
  /** Expires stale requests and auto-completes finished lessons (run by the scheduler). */
  runScheduledJobs(onlyBookingId?: string): Result<number>;
}

export type DomainState = Data & DomainActions;
type SetState = (partial: Partial<Data> | ((s: DomainState) => Partial<Data>)) => void;

export function createActions(get: () => DomainState, set: SetState, env: DomainEnv): DomainActions {
  const me = () => get().users.find((u) => u.id === get().sessionUserId) ?? null;
  const flag = (key: string) => isFlagOn(get().flags, key, get().sessionUserId);
  /** Commission for a tutor comes from their plan; Starter-plan tutors pay the admin-configurable default. */
  const commissionBps = (tutorId: string) => {
    const plan = activePlanId(get().subscriptions[tutorId]);
    return plan === FREE_PLAN_ID ? get().platformFeeBps : (findPlan(get().pricing, plan)?.commissionBps ?? get().platformFeeBps);
  };
  /** Dates in notifications are written in the recipient's time zone. */
  const tzOf = (userId?: string) => get().users.find((u) => u.id === userId)?.timezone ?? me()?.timezone ?? SITE.defaultTimezone;

  const notify = (userId: string | undefined, n: Omit<AppNotification, "id" | "userId" | "createdAt" | "read">) => {
    if (!userId) return;
    set((s) => ({ notifications: [{ ...n, id: uid("ntf"), userId, createdAt: nowIso(), read: false }, ...s.notifications] }));
  };
  /** Who blocked whom between a tutor and a family, in any of their conversations (the blocker's id). */
  const pairBlock = (tutorId: string, userId: string) => get().conversations.find((c) => c.tutorId === tutorId && c.userId === userId && c.blockedBy)?.blockedBy;
  const tutorUserId = (tutorId: string) => get().users.find((u) => u.tutorId === tutorId)?.id;
  /**
   * An in-app alert (never emailed) to the staff who look after a section, shown as a count on that item
   * of the admin sidebar. One unread alert per link: a repeat (the same person trying again) refreshes it.
   * The action's plan loads those staff (and their unread alert for the link) on the server.
   */
  const notifyStaff = (perm: Permission, n: { title: string; body: string; href: string }, except?: string) => {
    for (const m of get().users.filter((u) => u.status === "active" && u.id !== except && hasPermission(u, perm))) {
      const open = get().notifications.find((x) => x.userId === m.id && x.type === "staff" && !x.read && x.href === n.href);
      if (open) set((s) => ({ notifications: s.notifications.map((x) => (x.id === open.id ? { ...x, title: n.title, body: n.body, createdAt: nowIso() } : x)) }));
      else notify(m.id, { type: "staff", ...n });
    }
  };

  /**
   * Lesson reminders, to the family and the tutor: the day before (only for lessons booked more than a day
   * ahead, so a lesson booked for tonight doesn't get a "tomorrow" message) and an hour before. Each goes
   * out once; an hour-before reminder that's due replaces a day-before one that never went out.
   */
  const sendLessonReminders = (now: number): number => {
    const HOUR = 3_600_000;
    let sent = 0;
    const patches = new Map<string, Partial<Booking>>();
    for (const b of get().bookings) {
      if (b.status !== "confirmed" && b.status !== "in_progress") continue;
      const start = new Date(b.startUtc).getTime();
      if (start <= now) continue;
      const soon = start - now <= 65 * 60_000;
      const tomorrow = start - now <= 24 * HOUR && start - new Date(b.createdAt).getTime() > 24 * HOUR;
      let kind: "hour" | "day" | null = null;
      if (soon && !b.reminded1hAt) kind = "hour";
      else if (!soon && tomorrow && !b.reminded24hAt) kind = "day";
      if (!kind) continue;
      const at = nowIso();
      const minutesLeft = Math.max(1, Math.round((start - now) / 60_000));
      patches.set(b.id, kind === "hour" ? { reminded1hAt: at, reminded24hAt: b.reminded24hAt ?? at } : { reminded24hAt: at });
      const where = b.mode === "online" ? (b.videoLink && flag("outside_meeting_links") ? "Join from the lesson page" : "Join the TutorLink classroom from the lesson page") : meetingPlaceOf(b) ? `Meeting place: ${meetingPlaceOf(b)}` : "In person. Add the meeting place on the lesson page";
      const tutorUser = tutorUserId(b.tutorId);
      for (const to of [b.bookerId, tutorUser].filter((x): x is string => !!x)) {
        const when = formatDateTime(b.startUtc, tzOf(to));
        notify(to, {
          type: "reminder",
          title:
            kind === "hour"
              ? `Your ${subjectName(b.subject)} lesson starts ${minutesLeft >= 45 ? "in about an hour" : `in ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}`}`
              : `Reminder: ${subjectName(b.subject)} lesson tomorrow`,
          body: `${when}. ${where}.`,
          href: `/dashboard/bookings/${b.id}`,
        });
      }
      sent++;
    }
    if (patches.size) set((s) => ({ bookings: s.bookings.map((x) => (patches.has(x.id) ? { ...x, ...patches.get(x.id) } : x)) }));
    return sent;
  };
  const audit = (action: string, targetType: string, targetId: string, meta?: AuditLog["meta"]) => {
    const u = me();
    set((s) => ({ auditLogs: [{ id: uid("aud"), actorId: u?.id ?? "system", action, targetType, targetId, meta, createdAt: nowIso() }, ...s.auditLogs] }));
  };
  const requireUser = (roles?: Role[]): Result<User> => {
    const u = me();
    if (!u) return fail("Please sign in to continue.");
    if (u.status === "suspended") return fail("Your account is suspended. Contact support for help.");
    if (roles && !roles.includes(u.role)) return fail("Your account type can't perform this action.");
    return ok(u);
  };
  const requireStaff = (roles: Role[], permission: Parameters<typeof hasPermission>[1], message: string): Result<User> => {
    const r = requireUser(roles);
    if (!r.ok) return r;
    if (!hasPermission(r.data, permission)) return fail(message);
    return r;
  };
  /* Chat safety */
  const pausedUntil = (u: User) => {
    const until = u.chatModeration?.restrictedUntil;
    return until && new Date(until).getTime() > Date.now() ? until : null;
  };
  const pausedMessage = (u: User) => {
    const until = pausedUntil(u);
    if (!until) return null;
    const when = formatDateTime(until, u.timezone);
    return u.chatModeration?.restrictedBy === "system"
      ? `Messaging is paused until ${when} because of repeated attempts to share contact details.`
      : `Messaging is paused on your account until ${when}.${u.chatModeration?.restrictionReason ? ` Reason: ${u.chatModeration.restrictionReason}` : ""} Contact support if you think this is a mistake.`;
  };
  /** Five stopped attempts within an hour pause messaging for an hour (it stops people probing the filter). */
  const AUTO_PAUSE_ATTEMPTS = 5;
  const CONTACT_KIND_LABEL: Record<ContactKind, string> = { phone: "a phone number", email: "an email address", social: "a social media or app contact", link: "an outside link", request: "a request to talk or pay outside TutorLink", address: "a home or postal address" };
  const FLAG_PLACE: Record<ContactFlag["channel"], string> = { chat: "chat", homework: "homework", lesson: "lesson notes", profile: "their profile" };
  const flagContact = (u: User, f: Omit<ContactFlag, "id" | "userId" | "status" | "createdAt">): boolean => {
    const flag: ContactFlag = { detector: f.source === "text" ? "rules" : undefined, ...f, id: uid("cfl"), userId: u.id, status: "open", createdAt: nowIso() };
    set((s) => ({ contactFlags: [flag, ...s.contactFlags] }));
    const hourAgo = Date.now() - 3_600_000;
    const recent = get().contactFlags.filter((x) => x.userId === u.id && new Date(x.createdAt).getTime() > hourAgo).length;
    const what = f.kinds.map((k) => CONTACT_KIND_LABEL[k]).join(" and ");
    notifyStaff("reports.moderate", {
      title: `Contact details blocked: ${u.firstName} ${u.lastName.charAt(0)}.`,
      body: `${what[0]?.toUpperCase() ?? ""}${what.slice(1)} in ${FLAG_PLACE[f.channel] ?? "a message"}${f.source === "file" ? " (a file)" : ""}. ${recent} in the last hour.`,
      href: `/admin/chat-safety?user=${u.id}`,
    });
    if (recent < AUTO_PAUSE_ATTEMPTS || pausedUntil(u)) return false;
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const chatModeration = { warnings: 0, ...u.chatModeration, restrictedUntil: until, restrictionReason: "Repeated attempts to share contact details", restrictedBy: "system", unlockRequestedAt: undefined, unlockRequestNote: undefined, unlockDeclinedAt: undefined };
    set((s) => ({ users: s.users.map((x) => (x.id === u.id ? { ...x, chatModeration } : x)) }));
    notify(u.id, { type: "security", title: "Messaging paused for 1 hour", body: "Several of your messages included contact details. Keep conversations and payments on TutorLink.", href: "/dashboard/messages" });
    return true;
  };
  /**
   * A message with abusive words was stopped. The times are kept on the account (last 24 hours); the third one
   * opens a report for Trust & Safety to look at (one open at a time). Nothing is decided automatically.
   */
  const ABUSE_REPORT_AT = 3;
  const ABUSE_REASON = "Abusive language in chat (automatic)";
  const noteAbuse = (u: User, c: Conversation, text: string) => {
    const dayAgo = Date.now() - 86_400_000;
    const abuseAt = [...(u.chatModeration?.abuseAt ?? []).filter((t) => new Date(t).getTime() > dayAgo), nowIso()].slice(-20);
    const chatModeration = { warnings: 0, ...u.chatModeration, abuseAt };
    set((s) => ({ users: s.users.map((x) => (x.id === u.id ? { ...x, chatModeration } : x)) }));
    if (abuseAt.length < ABUSE_REPORT_AT) return;
    if (get().reports.some((x) => x.reporterId === "system" && x.targetType === "user" && x.targetId === u.id && x.reason === ABUSE_REASON && (x.status === "open" || x.status === "reviewing"))) return;
    const rep: Report = {
      id: uid("rpt"), reporterId: "system", targetType: "user", targetId: u.id, reason: ABUSE_REASON, status: "open", createdAt: nowIso(),
      details: `${abuseAt.length} messages with abusive words were stopped in the last 24 hours (conversation ${c.id}). None of them reached the other person. The latest: "${maskContactInfo(text).text.slice(0, 300)}"`,
    };
    set((s) => ({ reports: [rep, ...s.reports] }));
    notifyStaff("reports.moderate", { title: `Abusive language: ${u.firstName} ${u.lastName.charAt(0)}.`, body: `${abuseAt.length} messages with abusive words were stopped in 24 hours.`, href: `/admin/reports?id=${rep.id}` });
  };
  /** Whoever is on the other side of a conversation (an account id). */
  const counterpartOf = (c: Conversation, u: User) => (u.tutorId && u.tutorId === c.tutorId ? c.userId : (tutorUserId(c.tutorId) ?? c.tutorId));
  /** Catalog and content edits need an admin with content.manage. */
  const requireCatalogEditor = (): Result<User> => requireStaff(["admin"], "content.manage", "You don't have permission to edit the subject catalog.");
  const requireContentEditor = (): Result<User> => requireStaff(["admin"], "content.manage", "You don't have permission to edit website content.");

  const learnerIdsFor = (u: User) => (u.role === "parent" ? [u.id, ...get().children.filter((c) => c.parentId === u.id).map((c) => c.id)] : [u.id]);
  const tutorTeachesLearner = (tutorId: string, learnerId: string) =>
    get().bookings.some((b) => b.tutorId === tutorId && (b.childId ? b.childId === learnerId : b.bookerId === learnerId) && ["confirmed", "in_progress", "completed"].includes(b.status));
  /** The account that receives notifications about a learner: the parent for a child, the student themself otherwise. */
  const accountFor = (learnerId: string) => get().children.find((c) => c.id === learnerId)?.parentId ?? learnerId;
  const creditBalance = (tutorId: string) => get().leadTransactions.filter((t) => t.tutorId === tutorId).reduce((sum, t) => sum + t.delta, 0);
  const patchBooking = (id: string, patch: Partial<Booking>) => set((s) => ({ bookings: s.bookings.map((b) => (b.id === id ? { ...b, ...patch } : b)) }));
  /** A profile's country and postal code must fit together (the postal code is checked against the country it ends up with). */
  const placeProblem = (patch: { country?: string; zip?: string }, current: Pick<User, "country">): string | null => {
    if (patch.country !== undefined && !isCountryCode(patch.country)) return "Choose a country from the list.";
    const country = patch.country ?? current.country ?? "US";
    if (patch.zip && !isPostalCode(patch.zip, country)) return postalError(country);
    return null;
  };
  /** Who may set a lesson's Zoom / Google Meet and recording links: its tutor, or staff who manage bookings. Online lessons only. */
  const lessonVideoAccess = (bookingId: string): Result<{ booking: Booking; actor: "tutor" | "admin" }> => {
    const r = requireUser();
    if (!r.ok) return r;
    const b = get().bookings.find((x) => x.id === bookingId);
    if (!b) return fail("Booking not found.");
    const actor = actorFor(r.data, b);
    if (actor !== "tutor" && actor !== "admin") return fail("Only the lesson's tutor can add or change its meeting link.");
    if (b.mode !== "online") return fail("Meeting links are for online lessons. In-person lessons have a meeting place instead.");
    return ok({ booking: b, actor });
  };
  const addPayment = (p: Omit<Payment, "id" | "createdAt">): Payment => {
    const row: Payment = { ...p, id: uid("pay"), createdAt: nowIso() };
    set((s) => ({ payments: [row, ...s.payments] }));
    return row;
  };
  /** Study Credits a learner holds in one currency. */
  const walletBalance = (userId: string, currency: Currency) =>
    get().walletTransactions.filter((t) => t.userId === userId && asCurrency(t.currency) === currency).reduce((sum, t) => sum + t.deltaCents, 0);
  /** A learner's own currency (Study Credits, job budgets). */
  const currencyOfUser = (u: User) => currencyForCountry(u.country);
  /**
   * The checked card / UPI payment for an amount, or why there isn't one. Free (0) needs none. Without a
   * payment: "pay online" once payments are on, otherwise the honest "not switched on yet".
   */
  const onlinePayment = (amount: number, currency: Currency): Result<VerifiedPayment | null> => {
    if (amount <= 0) return ok(null);
    const p = env.payment;
    if (!p) return env.paymentsEnabled ? fail(PAY_ONLINE, "payment_required") : fail(PAYMENTS_OFF);
    if (p.amount !== amount || p.currency !== currency) return fail("That payment doesn't match the price, so it wasn't used. Please try again.");
    return ok(p);
  };
  /**
   * The booking's Razorpay charge (positive row), if it was paid online. Weekly lessons share one Razorpay
   * payment: it's named on the first lesson's row (a payment is recorded once), and the other lessons' rows
   * reach it through the same order.
   */
  const onlineCharge = (bookingId: string): Payment | undefined => {
    const own = get().payments.find((p) => p.bookingId === bookingId && !!p.provider && p.amountCents > 0);
    if (!own || own.providerPaymentId) return own?.providerPaymentId ? own : undefined;
    const shared = own.providerOrderId ? get().payments.find((p) => p.providerOrderId === own.providerOrderId && p.amountCents > 0 && !!p.providerPaymentId) : undefined;
    return shared ? { ...own, providerPaymentId: shared.providerPaymentId } : undefined;
  };
  /** Refunds a booking's online payment through Razorpay (the engine makes the call before saving). */
  const refundOnline = (b: Booking, amount: number, description: string): boolean => {
    const charge = onlineCharge(b.id);
    if (!charge?.providerPaymentId || amount <= 0) return false;
    const row = addPayment({ bookingId: b.id, userId: b.bookerId, kind: "booking", amountCents: -amount, currency: asCurrency(b.currency), status: "refunded", description, method: charge.method, provider: charge.provider, providerPaymentId: charge.providerPaymentId, providerOrderId: charge.providerOrderId });
    env.providerOps?.push({ kind: "refund", paymentId: charge.providerPaymentId, amount, currency: asCurrency(b.currency), paymentRowId: row.id });
    return true;
  };
  const addWalletTx = (t: Omit<WalletTransaction, "id" | "createdAt">): WalletTransaction => {
    const tx: WalletTransaction = { ...t, id: uid("wt"), createdAt: nowIso() };
    set((s) => ({ walletTransactions: [tx, ...s.walletTransactions] }));
    return tx;
  };
  /** A lesson paid with Study Credits is refunded to the wallet, never to a card. */
  const paidFromWallet = (bookingId: string) => get().payments.some((p) => p.bookingId === bookingId && p.method === PAY_METHOD_LABEL.wallet && p.amountCents > 0);
  /**
   * Every check and the price for a booking, without saving anything: used by createBooking, and by checkout
   * (quoteBooking) to know the exact amount to ask Razorpay for.
   */
  const bookingQuote = (user: User, input: CreateBookingInput) => {
    if (user.parentalConsent?.status === "pending") return fail("A parent or guardian needs to approve your account before you can book.");
    const tutor = resolveTutor(get(), input.tutorId);
    if (!tutor || tutor.hidden) return fail("This tutor isn't available right now.");
    const tutorAccount = get().users.find((u) => u.tutorId === tutor.id);
    if (!tutorAccount || tutorAccount.status !== "active") return fail("This tutor isn't available right now.");
    const block = pairBlock(tutor.id, user.id);
    if (block) return fail(block === user.id ? "You blocked this tutor. Unblock them in Messages to book a lesson." : "This tutor isn't taking bookings from you.");
    if (user.role === "parent" && !input.childId) return fail("Choose which child this lesson is for.");
    if (input.childId && !get().children.some((c) => c.id === input.childId && c.parentId === user.id)) return fail("Choose one of your children.");
    if (!tutor.modes.includes(input.mode)) return fail(`This tutor doesn't teach ${input.mode === "online" ? "online" : "in person"}.`);
    if (input.mode === "online" && !flag("online_lessons")) return fail("Online lessons are temporarily unavailable.");
    if (!tutor.subjects.includes(input.subject)) return fail("Choose a subject this tutor teaches.");
    if (input.type === "trial") {
      if (!flag("trial_lessons") || !tutor.trial.enabled) return fail("This tutor isn't offering trial lessons.");
      if (input.durationMin !== tutor.trial.durationMin) return fail("Trial length doesn't match the tutor's trial.");
      const learner = input.childId ?? user.id;
      if (get().bookings.some((b) => b.tutorId === tutor.id && b.type === "trial" && (b.childId ?? b.bookerId) === learner && !b.status.startsWith("cancelled"))) {
        return fail("You've already had a trial with this tutor. Book a regular lesson instead.");
      }
    }
    const availErr = withinAvailability(tutor, input.startUtc, input.durationMin);
    if (availErr) return fail(availErr);
    // Checked inside the transaction (and by a database constraint) so two people can't take the same slot.
    if (slotConflict(tutor.id, input.startUtc, input.durationMin)) return fail("That time was just booked. Please choose another slot.");
    // Weekly lessons: the same day and time (in the tutor's time zone) each week, and every one has to be free.
    const weeks = input.repeatWeeks ?? 1;
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > MAX_WEEKLY_LESSONS) return fail(`Choose 2 to ${MAX_WEEKLY_LESSONS} weeks, or just this lesson.`);
    if (weeks > 1 && input.type === "trial") return fail("A trial is a single lesson. Book it on its own, then weekly lessons.");
    const starts = weeklyStarts(input.startUtc, tutor.timezone, weeks);
    starts[0] = new Date(input.startUtc).toISOString();
    for (let k = 1; k < starts.length; k++) {
      const when = formatDateTime(starts[k], tzOf(user.id));
      if (withinAvailability(tutor, starts[k], input.durationMin)) return fail(`Week ${k + 1} (${when}) isn't open for booking any more. Choose fewer weeks.`);
      if (slotConflict(tutor.id, starts[k], input.durationMin)) return fail(`Week ${k + 1} (${when}) was just taken. Choose fewer weeks.`);
    }

    // Until online payments are connected, trial lessons are free (families see them as free; the tutor's
    // own trial price applies again once payments are on).
    // Everything about this lesson's money is in the tutor's currency.
    const currency = asCurrency(tutor.currency);
    const priceCents = input.type === "trial" ? (env.paymentsEnabled ? tutor.trial.priceCents : 0) : sessionPrice(agreedRateCents(get(), user.id, tutor, input.subject, input.childId) ?? tutor.hourlyRateCents, input.durationMin);
    let discountCents = 0;
    let couponId: string | null = null;
    if (input.couponCode) {
      const c = get().validateCoupon(input.couponCode, priceCents, currency);
      if (!c.ok) return c;
      discountCents = c.data.discountCents;
      couponId = c.data.coupon.id;
    }
    const instant = !tutor.rules.requiresApproval && flag("instant_booking");
    // A promo code takes money off the first lesson only.
    const charge = priceCents - discountCents;
    const charges = starts.map((_, k) => (k === 0 ? charge : priceCents));
    const total = charges.reduce((a, c) => a + c, 0);
    const payWith: PayMethod = input.payWith ?? "card";
    if (!(payWith in PAY_METHOD_LABEL)) return fail("Choose how you'd like to pay.");
    if (payWith === "upi" && total > 0 && currency !== "INR") return fail("UPI is for payments in rupees. Pay with a card instead.");
    if (payWith === "wallet" && total > walletBalance(user.id, currency)) return fail(`You don't have enough Study Credits in this currency for ${weeks > 1 ? "these lessons" : "this lesson"}. Add credits or choose another way to pay.`);
    // A card / UPI payment for a request is held until the tutor accepts. Weekly lessons are paid at once (one
    // payment can only be taken whole), and any lesson the tutor doesn't accept is refunded in full.
    const hold = !instant && weeks === 1;
    return ok({ tutor, currency, priceCents, discountCents, couponId, charge, charges, total, starts, instant, hold, payWith });
  };
  /** Lets go of a lesson's card hold (made by the payment service after this is saved). Call before its payment row changes. */
  const releaseHold = (b: Booking) => {
    const held = b.paymentStatus === "authorized" ? onlineCharge(b.id) : undefined;
    if (held?.providerPaymentId && held.status === "pending") env.providerOps?.push({ kind: "release", paymentId: held.providerPaymentId, amount: held.amountCents, currency: asCurrency(b.currency), bookingId: b.id });
  };
  /** What can still be given back on a lesson: what was really taken, less what was already refunded. */
  const refundableCents = (b: Booking) =>
    b.paymentStatus === "paid" || b.paymentStatus === "partially_refunded" ? Math.max(0, b.priceCents - b.discountCents - refundedCents(b.id, get().payments)) : 0;
  const refundToWallet = (bookingId: string, userId: string, cents: number, description: string) => {
    const b = get().bookings.find((x) => x.id === bookingId);
    if (cents > 0 && paidFromWallet(bookingId)) addWalletTx({ userId, deltaCents: cents, currency: asCurrency(b?.currency), kind: "refund", description, bookingId });
  };
  const FORMER_MEMBER = "Former member";
  /** Why an account can't be deleted yet, or null. */
  const removalProblem = (u: User, self: boolean): string | null => {
    if (u.role === "admin" || u.role === "support") return self ? "Staff accounts are removed by another administrator." : "Remove this account's staff access first.";
    if (get().bookings.some((b) => (b.bookerId === u.id || (u.tutorId && b.tutorId === u.tutorId)) && ["pending", "confirmed", "in_progress"].includes(b.status)))
      return self ? "Cancel or complete your upcoming lessons before deleting your account." : "This account has upcoming lessons. Cancel or complete them first.";
    if (get().disputes.some((d) => d.openedBy === u.id && !["resolved", "rejected"].includes(d.status)))
      return self ? "You have an open dispute. We can delete your account once it's resolved." : "This account has an open dispute. Resolve it first.";
    const mine = new Set(get().bookings.filter((b) => b.bookerId === u.id || (!!u.tutorId && b.tutorId === u.tutorId)).map((b) => b.id));
    if (get().disputes.some((d) => mine.has(d.bookingId) && !["resolved", "rejected"].includes(d.status)))
      return self ? "One of your lessons has an open dispute. We can delete your account once it's resolved." : "One of this account's lessons has an open dispute. Resolve it first.";
    if (u.tutorId) {
      const owed = payoutBalances(u.tutorId, get().bookings, get().payments, get().payouts, Date.now(), get().policy).filter((x) => x.available + x.clearing > 0);
      if (owed.length) {
        const sum = owed.map((x) => formatMoney(x.available + x.clearing, x.currency)).join(" and ");
        return self ? `TutorLink still owes you ${sum}. You can delete your account once it has been paid out.` : `This tutor is still owed ${sum}. Record the payout first.`;
      }
    }
    return null;
  };
  /** Removes personal data. Booking and payment records are kept for tax and dispute obligations. */
  const removeAccount = (u: User) =>
    set((s) => {
      const { [u.id]: _fav, ...favorites } = s.favorites;
      const { [u.id]: _jobs, ...savedJobs } = s.savedJobs;
      const { [u.id]: _prefs, ...notificationPrefs } = s.notificationPrefs;
      const { [u.id]: _profile, ...studentProfiles } = s.studentProfiles;
      const { [u.id]: _draft, ...onboarding } = s.onboarding;
      void _fav; void _jobs; void _prefs; void _profile; void _draft;
      const removedReqIds = new Set(s.requirements.filter((q) => q.ownerId === u.id).map((q) => q.id));
      const theirs = new Set(s.bookings.filter((b) => b.bookerId === u.id).map((b) => b.id));
      return {
        users: s.users.filter((x) => x.id !== u.id),
        favorites, savedJobs, notificationPrefs, studentProfiles, onboarding,
        children: s.children.filter((c) => c.parentId !== u.id),
        savedSearches: s.savedSearches.filter((x) => x.userId !== u.id),
        requirements: s.requirements.filter((q) => !removedReqIds.has(q.id)),
        applications: s.applications.filter((a) => !removedReqIds.has(a.requirementId)),
        notifications: s.notifications.filter((n) => n.userId !== u.id),
        // Their reviews stay for other families, without the name.
        reviews: s.reviews.map((x) => (theirs.has(x.bookingId) && x.authorName !== FORMER_MEMBER ? { ...x, authorName: FORMER_MEMBER } : x)),
      };
    });
  const findReview = (id: string) => get().reviews.find((x) => x.id === id);
  const upsertReview = (rev: Review) =>
    set((s) => ({ reviews: s.reviews.some((x) => x.id === rev.id) ? s.reviews.map((x) => (x.id === rev.id ? rev : x)) : [rev, ...s.reviews] }));
  const patchTutor = (tutorId: string, patch: Partial<Tutor>) =>
    set((s) => ({ tutorOverrides: { ...s.tutorOverrides, [tutorId]: { ...s.tutorOverrides[tutorId], ...patch } } }));

  /**
   * A tutor's public profile keeps its own copy of the name, place and time zone. When the account's change, the
   * profile follows: weekly teaching hours keep their clock times, now read in the new time zone (lessons already
   * booked don't move).
   */
  const syncTutorRecord = (u: User, patch: Partial<Pick<User, "firstName" | "lastName" | "timezone" | "country" | "city" | "state" | "zip">>) => {
    const t = u.tutorId ? resolveTutor(get(), u.tutorId) : undefined;
    if (!t) return;
    const next: Partial<Tutor> = definedOnly({ firstName: patch.firstName || undefined, lastName: patch.lastName || undefined, timezone: patch.timezone || undefined });
    const country = patch.country ?? t.country ?? "US";
    const moved = country !== (t.country ?? "US");
    // An emptied city in Settings doesn't blank the profile's, which families search by.
    const city = patch.city || (moved ? "" : t.city);
    const state = patch.state ?? (moved ? "" : t.state);
    const zip = patch.zip ?? (moved ? "" : t.zip);
    if (city && (moved || city !== t.city || state !== t.state || zip !== t.zip)) {
      const p = country === "US" ? (resolveLocation(zip) ?? resolveLocation(`${city}, ${state}`)) : null;
      // Outside the US the server looks the city up afterwards (src/server/geocode.ts).
      Object.assign(next, { country, city, state, zip }, country === "US" ? (p ? { lat: p.lat, lng: p.lng } : {}) : { lat: 0, lng: 0 });
    }
    if (Object.keys(next).length) patchTutor(t.id, next);
    const renamed = (next.firstName && next.firstName !== t.firstName) || (next.lastName && next.lastName !== t.lastName);
    if (renamed && t.verification.identity === "verified") audit("tutor.renamed_after_id_check", "tutor", t.id, { from: `${t.firstName} ${t.lastName}`, to: `${next.firstName ?? t.firstName} ${next.lastName ?? t.lastName}` });
  };

  const slotConflict = (tutorId: string, startUtc: string, durationMin: number, ignoreId?: string): boolean => {
    const tutor = resolveTutor(get(), tutorId)!;
    const buffer = tutor.rules.bufferMinutes * 60_000;
    const s = new Date(startUtc).getTime();
    const e = s + durationMin * 60_000;
    return get().bookings.some((b) => b.id !== ignoreId && b.tutorId === tutorId && BLOCKING_STATUSES.includes(b.status) && overlaps(s, e, new Date(b.startUtc).getTime() - buffer, new Date(b.startUtc).getTime() + b.durationMin * 60_000 + buffer));
  };

  // keepLength: a lesson being moved keeps its length, even if the tutor has changed their session lengths since.
  const withinAvailability = (tutor: Tutor, startUtc: string, durationMin: number, keepLength = false): string | null => {
    const now = Date.now();
    const s = new Date(startUtc).getTime();
    if (Number.isNaN(s)) return "Choose a valid time.";
    if (s < now + tutor.rules.minNoticeHours * 3_600_000) return `This tutor needs at least ${tutor.rules.minNoticeHours} hours' notice.`;
    if (s > now + tutor.rules.maxAdvanceDays * 86_400_000) return `This tutor accepts bookings up to ${tutor.rules.maxAdvanceDays} days ahead.`;
    if (!keepLength && !tutor.rules.sessionLengths.includes(durationMin) && durationMin !== tutor.trial.durationMin) return "Choose one of the tutor's session lengths.";
    // The start must be a real opening in the tutor's weekly hours (and not on a blocked date).
    // Conflicts with other bookings are checked separately so the error message can be specific.
    const open = generateSlots(tutor, { durationMin, viewerTz: tutor.timezone, bookings: [], now, days: tutor.rules.maxAdvanceDays });
    if (!open.some((slot) => slot.startUtc === new Date(s).toISOString())) return "That time is outside this tutor's available hours. Please choose one of the listed times.";
    return null;
  };

  /**
   * Moves a lesson to a new time: a new booking (same price, length, payment and notes) and the old one marked
   * as moved. `confirmed`: the new time is confirmed at once (otherwise it waits for the tutor, like a request).
   * `byTutorAlone`: the tutor moved it without being asked, so the person who booked can still turn the new
   * time down. A lesson from a set of weekly lessons stays part of it. `decidedAt`: when the person who booked
   * moved it or asked to (whether cancelling it was already late then is remembered, see lateMoveStart).
   */
  const moveLesson = (b: Booking, start: string, by: string, confirmed: boolean, byTutorAlone = false, decidedAt = Date.now()): Booking => {
    const newId = uid("bk");
    const late = byTutorAlone ? null : lateMoveStart(b, decidedAt, get().policy);
    const series = seriesOf(b);
    const next: Booking = {
      ...b, id: newId, startUtc: start, status: confirmed ? "confirmed" : "pending", rescheduledFromId: b.id, rescheduleCount: (b.rescheduleCount ?? 0) + 1, reviewId: undefined,
      meetingUrl: b.mode === "online" ? `/classroom/${newId}` : undefined, recordingUrl: undefined, reminded24hAt: undefined, reminded1hAt: undefined, idempotencyKey: `${b.idempotencyKey}_r${b.history.length}`,
      history: [{
        at: nowIso(), by, from: null, to: confirmed ? "confirmed" : "pending", note: `Rescheduled from ${formatDateTime(b.startUtc, tzOf(by))}`,
        ...(series ? { series } : {}), ...(byTutorAlone ? { movedByTutor: true, previousStartUtc: b.startUtc } : {}), ...(late ? { lateMoveFromUtc: late } : {}),
      }],
      createdAt: nowIso(),
    };
    set((s) => ({
      bookings: [next, ...s.bookings.map((x) => (x.id === b.id ? { ...x, status: "rescheduled" as const, history: [...x.history, { at: nowIso(), by, from: x.status, to: "rescheduled" as const, note: `Moved to ${formatDateTime(start, tzOf(by))}` }] } : x))],
      payments: s.payments.map((p) => (p.bookingId === b.id ? { ...p, bookingId: newId } : p)),
      walletTransactions: s.walletTransactions.map((t) => (t.bookingId === b.id ? { ...t, bookingId: newId } : t)),
    }));
    // A request confirmed by moving it (the tutor moved it, or a new time was agreed) takes its held payment, as
    // accepting it would.
    if (confirmed && b.status === "pending" && b.paymentStatus === "authorized") {
      const held = onlineCharge(newId);
      if (held?.providerPaymentId && held.status === "pending") env.providerOps?.push({ kind: "capture", paymentId: held.providerPaymentId, amount: b.priceCents - b.discountCents, currency: asCurrency(b.currency), bookingId: newId });
      next.paymentStatus = "paid";
      set((s) => ({
        bookings: s.bookings.map((x) => (x.id === newId ? { ...x, paymentStatus: "paid" as const } : x)),
        payments: s.payments.map((p) => (p.bookingId === newId && p.status === "pending" ? { ...p, status: "succeeded" as const } : p)),
      }));
    }
    return next;
  };

  /** A time the tutor picks for their own lesson: not past, within their advance window (clashes are checked apart). */
  const ownTimeProblem = (tutor: Tutor, startUtc: string): string | null => {
    const s = new Date(startUtc).getTime();
    if (Number.isNaN(s)) return "Choose a valid time.";
    if (s < Date.now() - 60_000) return "Choose a time that hasn't passed yet.";
    if (s > Date.now() + tutor.rules.maxAdvanceDays * 86_400_000) return `Lessons can be moved up to ${tutor.rules.maxAdvanceDays} days ahead.`;
    return null;
  };

  /** Moves an item one place up or down among its peers. Null when it's already at the edge. */
  const swapBy = <T,>(list: T[], key: (x: T) => string, id: string, direction: -1 | 1, peers: (x: T) => boolean = () => true): T[] | null => {
    const i = list.findIndex((x) => key(x) === id);
    if (i < 0) return null;
    let j = i + direction;
    while (j >= 0 && j < list.length && !peers(list[j])) j += direction;
    if (j < 0 || j >= list.length) return null;
    const next = [...list];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  };

  /**
   * One status change of a lesson with its money and notifications (transitionBooking, and the actions built on
   * it). `fullRefund`: a cancellation refunded in full whatever the timing, with this reason. `quiet`: the caller
   * tells the other side itself. `system`: TutorLink does it (a suspended account), not the staff member.
   */
  const applyTransition = (user: User, b: Booking, actor: Actor, to: BookingStatus, note: string | undefined, opts: { fullRefund?: string; quiet?: boolean; system?: boolean } = {}): Result<Booking> => {
    const id = b.id;
    const check = canTransition(b, to, actor, Date.now(), get().policy);
    if (!check.ok) return fail(check.reason);
    // With a report open, only its decision closes the lesson: otherwise the tutor would be paid while it waits.
    if (b.status === "disputed" && get().disputes.some((d) => d.bookingId === id && !["resolved", "rejected"].includes(d.status))) return fail("This lesson has an open dispute. Resolve the dispute to close it.");

    const policy = termsOf(b, get().policy);
    const paid = b.priceCents - b.discountCents;
    const captured = b.paymentStatus === "paid"; // money actually taken (vs. an authorization hold)
    // Never more than is left: money a bank already took back (a dispute) isn't returned a second time.
    // Work out any refund first, so staff without refund permission can't move money through a transition.
    let refund: { cents: number; rule: string } | null = null;
    if (to === "cancelled_by_student" || to === "cancelled_by_tutor") {
      const res = opts.fullRefund ? { refundCents: paid, rule: opts.fullRefund } : cancellationRefund(b, actor === "booker" ? "booker" : actor === "tutor" ? "tutor" : "admin", Date.now(), policy);
      refund = { cents: captured ? Math.min(res.refundCents, refundableCents(b)) : 0, rule: res.rule };
    } else if (to === "no_show_tutor") {
      refund = { cents: captured ? Math.min(percentOf(paid, policy.tutorNoShowRefundPercent), refundableCents(b)) : 0, rule: `Tutor no-show — ${policy.tutorNoShowRefundPercent}% refund` };
    } else if (to === "no_show_student") {
      refund = { cents: captured ? Math.min(percentOf(paid, policy.studentNoShowRefundPercent), refundableCents(b)) : 0, rule: `Student no-show — ${policy.studentNoShowRefundPercent}% refund` };
    } else if (to === "refunded") {
      if (b.status === "disputed") return fail("Resolve the dispute to issue a refund — the decision and amount are recorded there.");
    }
    if (actor === "admin" && !opts.system && refund && refund.cents > 0 && !hasPermission(user, "payments.refund")) {
      return fail("This change issues a refund. It needs the payments.refund permission.");
    }
    const bookingCurrency = asCurrency(b.currency);
    // Paying again after a failed payment needs a new card / UPI payment (Study Credits were never taken back).
    const retryPayment = to === "pending" && b.status === "payment_failed" && paid > 0 && !paidFromWallet(id) ? onlinePayment(paid, bookingCurrency) : ok(null);
    if (!retryPayment.ok) return retryPayment;

    const safeNote = note ? maskContactInfo(note).text : note;
    const patch: Partial<Booking> = { status: to, history: [...b.history, { at: nowIso(), by: opts.system ? "system" : user.id, from: b.status, to, note: [safeNote, refund?.rule].filter(Boolean).join(" · ") || undefined }] };
    const tutor = resolveTutor(get(), b.tutorId)!;
    if (to === "confirmed" && paid > 0) {
      // The tutor accepted: take the held payment (Razorpay capture, made before this is saved).
      const held = b.paymentStatus === "authorized" ? onlineCharge(id) : undefined;
      if (held?.providerPaymentId && held.status === "pending") env.providerOps?.push({ kind: "capture", paymentId: held.providerPaymentId, amount: paid, currency: bookingCurrency, bookingId: id });
      patch.paymentStatus = "paid";
      set((s) => ({ payments: s.payments.map((p) => (p.bookingId === id && p.status === "pending" ? { ...p, status: "succeeded" } : p)) }));
    }
    if (to === "pending" && b.status === "payment_failed") {
      // Paying again: a new card / UPI payment, held until the tutor accepts.
      const p = retryPayment.data;
      patch.paymentStatus = paid > 0 ? (p?.captured ? "paid" : "authorized") : "unpaid";
      if (p) addPayment({ bookingId: id, userId: b.bookerId, kind: "booking", amountCents: paid, currency: bookingCurrency, status: p.captured ? "succeeded" : "pending", description: "Payment for your lesson (paid again)", method: p.method, provider: p.provider, providerPaymentId: p.paymentId, providerOrderId: p.orderId });
    }
    if (b.paymentStatus === "authorized" && (to === "cancelled_by_student" || to === "cancelled_by_tutor")) {
      releaseHold(b);
      patch.paymentStatus = "refunded"; // authorization released, nothing was charged
      set((s) => ({ payments: s.payments.map((p) => (p.bookingId === id && p.status === "pending" ? { ...p, status: "refunded", description: `${p.description} — authorization released` } : p)) }));
      refundToWallet(id, b.bookerId, paid, "Request cancelled — credits returned");
    } else if (refund && refund.cents > 0) {
      patch.paymentStatus = refund.cents >= paid ? "refunded" : "partially_refunded";
      // Card / UPI payments are refunded through Razorpay; Study Credits back to the wallet.
      if (!refundOnline(b, refund.cents, `Refund — ${refund.rule}`)) {
        addPayment({ bookingId: id, userId: b.bookerId, kind: "booking", amountCents: -refund.cents, currency: bookingCurrency, status: "refunded", description: `Refund — ${refund.rule}`, method: paidFromWallet(id) ? PAY_METHOD_LABEL.wallet : "Original payment method" });
        refundToWallet(id, b.bookerId, refund.cents, `Refund — ${refund.rule}`);
      }
    }
    patchBooking(id, patch);
    const noShowCredit = fromDollarSetting(policy.tutorNoShowCreditCents, bookingCurrency);
    if (to === "no_show_tutor" && noShowCredit > 0) {
      addWalletTx({ userId: b.bookerId, deltaCents: noShowCredit, currency: bookingCurrency, kind: "credit", description: "Platform credit — tutor didn't show", bookingId: id });
      notify(b.bookerId, { type: "refund", title: "We're sorry your tutor didn't show", body: `${formatMoney(noShowCredit, bookingCurrency)} platform credit has been added to your account.`, href: `/dashboard/bookings/${id}` });
    }
    if (actor === "admin" && !opts.system) audit("booking.transition", "booking", id, { from: b.status, to });

    const title = LESSON_NOTICE[to] ?? `Lesson ${STATUS_META[to].label.toLowerCase()}`;
    const other = actor === "booker" ? tutorUserId(b.tutorId) : b.bookerId;
    // The family hears about a finished lesson once, in the notice that asks for a review.
    if (!opts.quiet && !(to === "completed" && other === b.bookerId)) notify(other, { type: to.startsWith("cancelled") ? "booking_cancelled" : to === "confirmed" ? "booking_confirmed" : "reminder", title, body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(other))}`, href: `/dashboard/bookings/${id}` });
    if (actor === "admin" && !opts.quiet) notify(tutorUserId(b.tutorId), { type: to.startsWith("cancelled") ? "booking_cancelled" : "reminder", title, body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(tutorUserId(b.tutorId)))}`, href: `/dashboard/bookings/${id}` });
    if (to === "completed") notify(b.bookerId, { type: "review_request", title: `How was your lesson with ${tutor.firstName}?`, body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(b.bookerId))}. The lesson is marked as completed. Leave a review to help other families.`, href: `/dashboard/bookings/${id}` });
    return ok({ ...b, ...patch } as Booking);
  };

  /**
   * A suspended account can't come to its lessons: the ones that haven't started (within `withinMs`) are cancelled
   * with everything paid returned, the other side is told (once per person), and its open jobs are paused. What
   * happened to the account isn't mentioned.
   */
  const closeForSuspended = (u: User, withinMs = Infinity): { lessons: number; jobs: number } => {
    const now = Date.now();
    const theirs = get()
      .bookings.filter((b) => (b.bookerId === u.id || (!!u.tutorId && b.tutorId === u.tutorId)) && (b.status === "pending" || b.status === "confirmed") && startMs(b) > now && startMs(b) - now <= withinMs)
      .sort((a, b) => a.startUtc.localeCompare(b.startUtc));
    const told = new Map<string, Booking[]>();
    for (const b of theirs) {
      const asTutor = b.tutorId === u.tutorId;
      const why = asTutor ? "TutorLink cancelled this lesson: the tutor can't teach right now" : "TutorLink cancelled this lesson: the family can't take lessons right now";
      const res = applyTransition(u, b, "admin", asTutor ? "cancelled_by_tutor" : "cancelled_by_student", undefined, {
        fullRefund: b.priceCents - b.discountCents > 0 ? `${why} — full refund.` : `${why}.`, quiet: true, system: true,
      });
      if (!res.ok) continue;
      const other = asTutor ? b.bookerId : tutorUserId(b.tutorId);
      if (other) told.set(other, [...(told.get(other) ?? []), b]);
    }
    let lessons = 0;
    for (const [to, list] of told) {
      lessons += list.length;
      const first = list[0];
      const family = first.bookerId === to;
      const tutor = resolveTutor(get(), first.tutorId);
      const paid = list.some((b) => b.priceCents - b.discountCents > 0);
      notify(to, {
        type: "booking_cancelled", title: list.length > 1 ? `${list.length} lessons cancelled by TutorLink` : "Lesson cancelled by TutorLink",
        body: family
          ? `${subjectName(first.subject)}${tutor ? ` with ${tutor.firstName}` : ""} · ${list.length > 1 ? "from " : ""}${formatDateTime(first.startUtc, tzOf(to))}. This tutor can't teach right now.${paid ? " Everything you paid is returned to you." : ""} You can book another tutor any time.`
          : `${subjectName(first.subject)} · ${list.length > 1 ? "from " : ""}${formatDateTime(first.startUtc, tzOf(to))}. The family can't take lessons right now, so ${list.length > 1 ? "these times are" : "this time is"} free again.`,
        href: list.length > 1 ? "/dashboard/bookings" : `/dashboard/bookings/${first.id}`,
      });
    }
    const jobs = get().requirements.filter((q) => q.ownerId === u.id && q.status === "published").length;
    if (jobs) set((s) => ({ requirements: s.requirements.map((q) => (q.ownerId === u.id && q.status === "published" ? { ...q, status: "paused" as const, updatedAt: nowIso() } : q)) }));
    return { lessons, jobs };
  };

  /** Opens a dispute on a lesson: it waits for our team, and no money moves until they decide. */
  const fileDispute = (user: User, b: Booking, reason: Dispute["reason"], details: string, evidence: Dispute["evidence"]): Result<Dispute> => {
    if (get().disputes.some((d) => d.bookingId === b.id && !["resolved", "rejected"].includes(d.status))) return fail("There's already an open dispute for this lesson.");
    const d: Dispute = { id: uid("dsp"), bookingId: b.id, openedBy: user.id, reason, details, evidence, status: "open", adminNotes: [], createdAt: nowIso(), updatedAt: nowIso() };
    set((s) => ({ disputes: [d, ...s.disputes] }));
    patchBooking(b.id, { status: "disputed", history: [...b.history, { at: nowIso(), by: user.id, from: b.status, to: "disputed", note: reason.replace(/_/g, " ") }] });
    const noShow = reason === "tutor_no_show" && user.id === b.bookerId;
    notify(user.id === b.bookerId ? tutorUserId(b.tutorId) : b.bookerId, {
      type: "booking_cancelled",
      title: noShow ? "The family says you didn't join this lesson" : "A dispute was opened",
      body: noShow ? "Our team is checking. If you were there, write to us from the Contact page with what happened." : "Our team will review and contact you.",
      href: `/dashboard/bookings/${b.id}`,
    });
    notifyStaff("disputes.manage", { title: noShow ? "Tutor no-show reported" : "New dispute", body: `${reason.replace(/_/g, " ")} · ${subjectName(b.subject)} lesson`, href: `/admin/disputes/${d.id}` });
    return ok(d);
  };

  const actions: DomainActions = {
    /* ─── Account ──────────────────────────────────────────── */
    updateMe(patch) {
      const r = requireUser();
      if (!r.ok) return r;
      // Others see your name, so it can't carry contact details (your own phone number field is private and fine).
      if (contactIn(patch.firstName, patch.lastName).found) return fail(NAME_RULE, "contact_blocked");
      const badPlace = placeProblem(patch, r.data);
      if (badPlace) return fail(badPlace);
      const clean = definedOnly({ ...patch, zip: patch.zip?.trim() });
      set((s) => ({ users: s.users.map((u) => (u.id === r.data.id ? { ...u, ...clean } : u)) }));
      syncTutorRecord(r.data, clean);
      return ok(undefined);
    },
    saveStudentProfile(patch, opts) {
      const r = requireUser(["student"]);
      if (!r.ok) return r;
      const user = r.data;
      const current = get().studentProfiles[user.id] ?? emptyStudentProfile(user.id);
      const next: StudentProfile = withoutNulls({ ...current, ...definedOnly(patch), userId: user.id });
      // Students aged 13–17 signed up with a parent's consent; their age has to match that.
      const teen = !!user.parentalConsent;
      if (patch.age != null && (!Number.isInteger(patch.age) || (teen ? patch.age < 13 || patch.age > 17 : patch.age < 18 || patch.age > 99)))
        return fail(teen ? "You signed up as 13–17, so your age must be between 13 and 17." : "Enter an age between 18 and 99.");
      if (patch.photoUrl && !/^data:image\/(jpeg|png|webp);base64,/.test(patch.photoUrl)) return fail("Upload a PNG, JPG or WebP photo.");
      if (patch.photoUrl && patch.photoUrl.length > 1_500_000) return fail("That photo is too large. Choose one under 1 MB.");
      if (next.subjects.length > 5) return fail("Choose up to 5 subjects.");
      if ((next.details ?? "").length > 600) return fail("Keep the details under 600 characters.");
      if (next.travelMiles < 1 || next.travelMiles > 50) return fail("Travel distance must be 1–50 miles.");
      if (!Number.isInteger(next.sessionsPerWeek) || next.sessionsPerWeek < 1 || next.sessionsPerWeek > 7) return fail("Choose 1 to 7 lessons a week.");
      if (![30, 45, 60, 90, 120].includes(next.lessonMinutes)) return fail("Choose a lesson length.");
      // In the student's own currency (from their country), with the same range the form offers (₹100–₹20,000,
      // $10–$500 …). Checked only when the budget is being changed, so a budget saved before currencies existed
      // never blocks saving the rest of the profile.
      if (patch.budgetMinCents !== undefined || patch.budgetMaxCents !== undefined) {
        const budgetCurrency = currencyForCountry(user.country);
        const range = budgetLimits(budgetCurrency);
        const cents = (n: number) => Number.isInteger(n) && n >= range.min * 100 && n <= range.max * 100;
        if (!cents(next.budgetMinCents) || !cents(next.budgetMaxCents)) {
          return fail(`Your budget must be between ${formatMoney(range.min * 100, budgetCurrency)} and ${formatMoney(range.max * 100, budgetCurrency)} an hour.`);
        }
      }
      if (next.budgetMinCents > next.budgetMaxCents) return fail("The lowest budget can't be more than the highest.");
      const saved: StudentProfile = {
        ...next,
        ...("photoUrl" in patch && !patch.photoUrl ? { photoUrl: "" } : {}),
        ...(patch.details !== undefined ? { details: maskContactInfo(patch.details.trim()).text } : {}),
        ...(patch.budgetMinCents !== undefined || patch.budgetMaxCents !== undefined ? { budgetSet: true } : {}),
        step: Math.max(current.step, opts?.step ?? 0),
        completedAt: current.completedAt ?? (opts?.complete ? nowIso() : undefined),
        updatedAt: nowIso(),
      };
      set((st) => ({ studentProfiles: { ...st.studentProfiles, [user.id]: saved } }));
      return ok(saved);
    },
    deleteMyAccount() {
      const r = requireUser();
      if (!r.ok) return r;
      const problem = removalProblem(r.data, true);
      if (problem) return fail(problem);
      removeAccount(r.data);
      return ok(undefined);
    },
    confirmParentalConsent(userId, parentEmail) {
      const u = get().users.find((x) => x.id === userId);
      if (!u || !u.parentalConsent) return fail("This approval link isn't valid.");
      if (u.parentalConsent.parentEmail.toLowerCase() !== parentEmail.trim().toLowerCase()) return fail("Enter the parent or guardian email the student provided.");
      if (u.parentalConsent.status === "granted") return ok(u);
      const updated: User = { ...u, parentalConsent: { ...u.parentalConsent, status: "granted" } };
      set((s) => ({ users: s.users.map((x) => (x.id === userId ? updated : x)) }));
      notify(userId, { type: "security", title: "Your parent approved your account", body: "You can now message tutors, book lessons and publish requirements.", href: "/dashboard" });
      return ok(updated);
    },

    /* ─── Discovery ────────────────────────────────────────── */
    toggleFavorite(tutorId) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const list = get().favorites[r.data.id] ?? [];
      const saved = !list.includes(tutorId);
      if (saved && !resolveTutor(get(), tutorId)) return fail("This tutor is no longer available.");
      set((s) => ({ favorites: { ...s.favorites, [r.data.id]: saved ? [...list, tutorId] : list.filter((x) => x !== tutorId) } }));
      return ok(saved);
    },
    saveSearch(input) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!input.label.trim()) return fail("Give the search a name.");
      if (get().savedSearches.filter((x) => x.userId === r.data.id).length >= 50) return fail("You can save up to 50 searches. Delete one to add another.");
      const s: SavedSearch = { ...input, label: input.label.trim(), id: uid("ss"), userId: r.data.id, createdAt: nowIso() };
      set((st) => ({ savedSearches: [s, ...st.savedSearches] }));
      return ok(s);
    },
    updateSavedSearch(id, patch) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!get().savedSearches.some((x) => x.id === id && x.userId === r.data.id)) return fail("Saved search not found.");
      set((s) => ({ savedSearches: s.savedSearches.map((x) => (x.id === id ? { ...x, ...definedOnly(patch) } : x)) }));
      return ok(undefined);
    },
    deleteSavedSearch(id) {
      const r = requireUser();
      if (!r.ok) return r;
      set((s) => ({ savedSearches: s.savedSearches.filter((x) => !(x.id === id && x.userId === r.data.id)) }));
      return ok(undefined);
    },
    toggleSavedJob(requirementId) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const list = get().savedJobs[r.data.id] ?? [];
      const saved = !list.includes(requirementId);
      if (saved && !get().requirements.some((q) => q.id === requirementId && q.status === "published")) return fail("This job is no longer open.");
      set((s) => ({ savedJobs: { ...s.savedJobs, [r.data.id]: saved ? [...list, requirementId] : list.filter((x) => x !== requirementId) } }));
      return ok(saved);
    },

    /* ─── Requirements ─────────────────────────────────────── */
    saveRequirementDraft(input) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      if (input.childId && !get().children.some((c) => c.id === input.childId && c.parentId === r.data.id)) return fail("Choose one of your children.");
      const existing = input.id ? get().requirements.find((x) => x.id === input.id) : undefined;
      if (input.id && !existing) return fail("Requirement not found.");
      if (existing && existing.ownerId !== r.data.id) return fail("You can only edit your own requirements.");
      const { id: _id, ownerId: _o, status: _s, createdAt: _c, updatedAt: _u, publishedAt: _p, ...editable } = input;
      void _id; void _o; void _s; void _c; void _u; void _p;
      // Tutors read job posts, so contact details in them are hidden.
      const clean = (t: string | undefined) => (typeof t === "string" ? maskContactInfo(t).text : t);
      editable.title = clean(editable.title);
      editable.objectives = clean(editable.objectives);
      editable.preferences = clean(editable.preferences);
      editable.details = clean(editable.details);
      if (editable.attachments) editable.attachments = editable.attachments.map((a) => ({ ...a, name: maskMatches(a.name, fileNameContact(a.name).matches, "[hidden]") }));
      const req: Requirement = {
        id: existing?.id ?? uid("req"), ownerId: r.data.id, title: "", subject: "", grade: "9", objectives: "", modes: ["online"],
        country: r.data.country, city: r.data.city ?? "", state: r.data.state ?? "", zip: r.data.zip ?? "", days: [], timesOfDay: [], sessionsPerWeek: 1,
        currency: currencyOfUser(r.data), budgetMinCents: currencyOfUser(r.data) === "INR" ? 30000 : 4000, budgetMaxCents: currencyOfUser(r.data) === "INR" ? 80000 : 8000,
        languages: ["English"], preferences: "", details: "", status: "draft",
        createdAt: nowIso(), ...existing, ...definedOnly(editable), updatedAt: nowIso(),
      } as Requirement;
      if (req.minExperienceYears === null) delete req.minExperienceYears;
      // A new place gets a new map position after publishing.
      if (existing && (existing.city !== req.city || existing.state !== req.state || existing.country !== req.country)) req.lat = req.lng = undefined;
      // A job's budget stays in the currency it was first saved in.
      req.currency = existing?.currency ?? currencyOfUser(r.data);
      // Owner and status can't be changed through a draft save.
      req.ownerId = r.data.id;
      req.status = existing?.status ?? "draft";
      set((s) => ({ requirements: existing ? s.requirements.map((x) => (x.id === req.id ? req : x)) : [req, ...s.requirements] }));
      return ok(req);
    },
    publishRequirement(id) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      if (r.data.parentalConsent?.status === "pending") return fail("A parent or guardian needs to approve your account before you can publish a requirement. You can still save it as a draft.");
      const req = get().requirements.find((x) => x.id === id);
      if (!req || req.ownerId !== r.data.id) return fail("Requirement not found.");
      // The budget is in the poster's currency, within the range the form offers (₹100–₹20,000, $10–$500 …).
      const reqCurrency = asCurrency(req.currency);
      const budget = budgetLimits(reqCurrency);
      if (req.budgetMinCents < budget.min * 100 || req.budgetMaxCents > budget.max * 100) {
        return fail(`Your budget must be between ${formatMoney(budget.min * 100, reqCurrency)} and ${formatMoney(budget.max * 100, reqCurrency)} an hour.`);
      }
      const missing = [
        !req.subject && "subject", req.title.trim().length < 8 && "a descriptive title", req.objectives.trim().length < 20 && "learning objectives (20+ characters)",
        !req.modes.length && "teaching mode", req.modes.includes("in_person") && (req.zip || postalRequired(req.country ?? "US")) && !isPostalCode(req.zip, req.country ?? "US") && `a valid ${postalLabel(req.country ?? "US")}`,
        req.budgetMaxCents < req.budgetMinCents && "a valid budget range",
      ].filter(Boolean);
      if (missing.length) return fail(`Please add ${missing.join(", ")} before publishing.`);
      const updated = { ...req, status: "published" as const, publishedAt: req.publishedAt ?? nowIso(), updatedAt: nowIso(), draftStep: undefined };
      set((s) => ({ requirements: s.requirements.map((x) => (x.id === id ? updated : x)) }));
      if (!req.publishedAt) notifyStaff("users.read", { title: "New student requirement", body: `${req.title.slice(0, 80)} · ${subjectName(req.subject)}`, href: `/admin/requirements?id=${req.id}` });
      return ok(updated);
    },
    setRequirementStatus(id, status) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const req = get().requirements.find((x) => x.id === id);
      if (!req || req.ownerId !== r.data.id) return fail("Requirement not found.");
      const allowed: Record<RequirementStatus, RequirementStatus[]> = { draft: [], published: ["paused", "closed"], paused: ["published", "closed"], closed: [] };
      if (status === "published" && req.status === "draft") {
        const published = get().publishRequirement(id);
        return published.ok ? ok(undefined) : published;
      }
      if (!allowed[req.status].includes(status)) return fail(`A ${req.status} requirement can't be ${status}.`);
      set((s) => ({
        requirements: s.requirements.map((x) => (x.id === id ? { ...x, status, updatedAt: nowIso() } : x)),
        applications: status === "closed" ? s.applications.map((a) => (a.requirementId === id && !["hired", "rejected", "withdrawn"].includes(a.status) ? { ...a, status: "closed", updatedAt: nowIso() } : a)) : s.applications,
      }));
      return ok(undefined);
    },
    deleteRequirement(id) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const req = get().requirements.find((x) => x.id === id);
      if (!req || req.ownerId !== r.data.id) return fail("Requirement not found.");
      if (get().applications.some((a) => a.requirementId === id && a.status === "hired")) return fail("Close this requirement instead — you've hired a tutor from it.");
      set((s) => ({ requirements: s.requirements.filter((x) => x.id !== id), applications: s.applications.filter((a) => a.requirementId !== id) }));
      return ok(undefined);
    },

    /* ─── Applications ─────────────────────────────────────── */
    applyToJob(requirementId, message, proposedRateCents) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const tutorId = r.data.tutorId;
      if (!tutorId) return fail("Complete your tutor profile before applying.");
      const req = get().requirements.find((x) => x.id === requirementId);
      if (!req || req.status !== "published") return fail("This job is no longer accepting applications.");
      if (get().applications.some((a) => a.requirementId === requirementId && a.tutorId === tutorId && a.status !== "withdrawn")) return fail("You've already applied to this job.");
      // Either side blocked the other. The same answer for both: a job doesn't say who posted it.
      if (pairBlock(tutorId, req.ownerId)) return fail("You can't apply to this job.");
      if (message.trim().length < 40) return fail("Write at least 40 characters so the family knows why you're a good fit.");
      if (message.trim().length > 3000) return fail("Keep your message under 3,000 characters.");
      const tutorCurrency = asCurrency(resolveTutor(get(), tutorId)?.currency);
      const rateErr = rateProblem(proposedRateCents, tutorCurrency, "Your rate");
      if (rateErr) return fail(rateErr);
      if (flag("lead_credits") && creditBalance(tutorId) < CREDITS_PER_APPLICATION) return fail("You're out of lead credits. Buy credits or upgrade your plan to apply.");
      const { text } = maskContactInfo(message.trim());
      const app: Application = { id: uid("app"), requirementId, tutorId, message: text, proposedRateCents, currency: tutorCurrency, status: "applied", createdAt: nowIso(), updatedAt: nowIso() };
      set((s) => ({
        applications: [app, ...s.applications],
        leadTransactions: flag("lead_credits") ? [{ id: uid("lt"), tutorId, delta: -CREDITS_PER_APPLICATION, reason: `Applied: ${req.title}`, createdAt: nowIso() }, ...s.leadTransactions] : s.leadTransactions,
      }));
      const t = resolveTutor(get(), tutorId)!;
      notify(req.ownerId, { type: "application", title: `${t.firstName} ${t.lastName.charAt(0)}. applied to your requirement`, body: req.title, href: `/dashboard/requirements/${req.id}` });
      return ok(app);
    },
    setApplicationStatus(id, status) {
      const r = requireUser();
      if (!r.ok) return r;
      const app = get().applications.find((a) => a.id === id);
      if (!app) return fail("Application not found.");
      const req = get().requirements.find((x) => x.id === app.requirementId);
      const isOwner = req?.ownerId === r.data.id;
      const isTutor = !!r.data.tutorId && r.data.tutorId === app.tutorId;
      const ownerCan: ApplicationStatus[] = ["viewed", "shortlisted", "contacted", "trial_requested", "hired", "rejected"];
      if (isTutor && status !== "withdrawn") return fail("Tutors can only withdraw their application.");
      if (isOwner && !ownerCan.includes(status)) return fail("That status isn't available.");
      if (!isOwner && !isTutor) return fail("You don't have access to this application.");
      if (["withdrawn", "closed", "rejected"].includes(app.status) && status !== "viewed") return fail("This application is no longer active.");
      if (status === "viewed" && app.status !== "applied") return ok(undefined);
      set((s) => ({ applications: s.applications.map((a) => (a.id === id ? { ...a, status, updatedAt: nowIso() } : a)) }));
      if (isOwner && status !== "viewed") {
        notify(tutorUserId(app.tutorId), { type: "application_status", title: APPLICATION_NOTICE[status] ?? "Your application was updated", body: req?.title ?? "", href: "/dashboard/applications" });
      }
      return ok(undefined);
    },

    /* ─── Bookings ─────────────────────────────────────────── */
    validateCoupon(code, subtotalCents, currency = "USD") {
      if (!flag("coupons")) return fail("Promo codes aren't available right now.");
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const c = get().coupons.find((x) => x.code.toUpperCase() === code.trim().toUpperCase());
      if (!c || !c.active) return fail("This code isn't valid.");
      if (new Date(c.expiresAt).getTime() < Date.now()) return fail("This code has expired.");
      if (c.redemptions >= c.maxRedemptions) return fail("This code has reached its usage limit.");
      // A fixed amount (and any minimum) is in the code's currency; a percentage code without one works in any.
      const codeCurrency = c.currency ? asCurrency(c.currency) : c.kind === "fixed" || c.minPurchaseCents > 0 ? "USD" : null;
      if (codeCurrency && codeCurrency !== currency) return fail(`This code is for lessons paid in ${CURRENCIES[codeCurrency].name}s.`);
      if (subtotalCents < c.minPurchaseCents) return fail(`This code needs a minimum of ${formatMoney(c.minPurchaseCents, currency)}.`);
      if (c.firstBookingOnly && get().bookings.some((b) => b.bookerId === r.data.id && b.priceCents > 0 && !b.status.startsWith("cancelled"))) return fail("This code is for your first paid booking only.");
      const discountCents = c.kind === "percent" ? Math.round((subtotalCents * c.value) / 100) : Math.min(c.value, subtotalCents);
      return ok({ coupon: c, discountCents });
    },
    topUpWallet(packId, method) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      if (r.data.parentalConsent?.status === "pending") return fail("A parent or guardian needs to approve your account before you can add credits.");
      const currency = currencyOfUser(r.data);
      const amount = studyPackAmount(packId, currency);
      if (!amount) return fail("Choose an amount to add.");
      if (method !== "card" && method !== "upi") return fail("Pay for credits with a card or UPI.");
      if (!env.paymentsEnabled) return fail("Adding Study Credits needs card or UPI payments, which aren't switched on yet.");
      const paid = onlinePayment(amount, currency);
      if (!paid.ok) return paid;
      const p = paid.data!;
      const label = `${formatMoney(amount, currency)} Study Credits`;
      addPayment({ userId: r.data.id, kind: "study_credits", amountCents: amount, currency, status: "succeeded", description: label, method: p.method, provider: p.provider, providerPaymentId: p.paymentId, providerOrderId: p.orderId });
      const tx = addWalletTx({ userId: r.data.id, deltaCents: amount, currency, kind: "top_up", description: `Added with ${p.method}` });
      notify(r.data.id, { type: "payment", title: "Study Credits added", body: `${label} are in your wallet. Pay for any lesson in one tap.`, href: "/dashboard/payments" });
      return ok(tx);
    },
    createBooking(input) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const user = r.data;
      const dupe = get().bookings.find((b) => b.idempotencyKey === input.idempotencyKey);
      if (dupe) return dupe.bookerId === user.id ? ok(dupe) : fail("This booking request was already used. Please try again."); // idempotent retry
      const quote = bookingQuote(user, input);
      if (!quote.ok) return quote;
      const { tutor, currency, priceCents, discountCents, couponId, charges, total, starts, instant, payWith } = quote.data;
      const status: BookingStatus = instant ? "confirmed" : "pending";
      const weekly = starts.length > 1;
      // A card / UPI payment the server has checked with Razorpay: held for a request, taken for an instant booking
      // and for weekly lessons (one payment for all of them).
      const online = total > 0 && payWith !== "wallet" ? onlinePayment(total, currency) : ok(null);
      if (!online.ok) return online;
      const paidOnline = online.data;
      if (couponId) set((s) => ({ coupons: s.coupons.map((x) => (x.id === couponId ? { ...x, redemptions: x.redemptions + 1 } : x)) }));
      const seriesId = weekly ? uid("wk") : null;
      const description = `${input.type === "trial" ? "Trial lesson" : "Lesson"} with ${tutor.firstName} ${tutor.lastName.charAt(0)}.`;
      // Card / UPI payments for a single request are held (Razorpay manual capture) and taken when the tutor accepts.
      const taken = instant || !!paidOnline?.captured || (weekly && !!paidOnline);
      const created = starts.map((start, k): Booking => {
        const id = uid("bk");
        const charge = charges[k];
        const booking: Booking = {
          id, tutorId: tutor.id, bookerId: user.id, childId: input.childId, subject: input.subject, type: input.type, status,
          startUtc: start, durationMin: input.durationMin, mode: input.mode, currency, priceCents, discountCents: k === 0 ? discountCents : 0,
          platformFeeCents: applyBps(charge, commissionBps(tutor.id)),
          paymentStatus: charge === 0 ? "unpaid" : taken ? "paid" : "authorized",
          // Online lessons happen in the built-in classroom page.
          meetingUrl: input.mode === "online" ? `/classroom/${id}` : undefined,
          notes: input.notes ? maskContactInfo(input.notes).text : undefined,
          policySnapshot: bookingTerms(get().policy),
          idempotencyKey: k === 0 ? input.idempotencyKey : `${input.idempotencyKey}_w${k + 1}`,
          history: [
            {
              at: nowIso(), by: user.id, from: null, to: "pending",
              note: weekly ? `Weekly lesson ${k + 1} of ${starts.length} requested` : input.type === "trial" ? "Trial requested" : "Booking requested",
              ...(seriesId ? { series: { id: seriesId, n: k + 1, of: starts.length } } : {}),
            },
            ...(instant ? [{ at: nowIso(), by: "system" as const, from: "pending" as const, to: "confirmed" as const, note: "Instant booking" }] : []),
          ],
          createdAt: nowIso(),
        };
        if (charge > 0) {
          addPayment({
            bookingId: id, userId: user.id, kind: "booking", amountCents: charge, currency, status: taken ? "succeeded" : "pending",
            description: weekly ? `${description} (week ${k + 1} of ${starts.length})` : description,
            method: paidOnline ? paidOnline.method : PAY_METHOD_LABEL[payWith],
            // One online payment is recorded once: on the first lesson; the other weekly lessons share its order.
            ...(paidOnline ? { provider: paidOnline.provider, providerPaymentId: k === 0 ? paidOnline.paymentId : undefined, providerOrderId: paidOnline.orderId } : {}),
          });
          // Credits leave the wallet straight away; a declined or expired request puts them back.
          if (payWith === "wallet") addWalletTx({ userId: user.id, deltaCents: -charge, currency, kind: "lesson", description, bookingId: id });
        }
        return booking;
      });
      set((s) => ({ bookings: [...created, ...s.bookings] }));
      const first = created[0];
      // A trial with a tutor who applied to their job shows on that application.
      if (input.type === "trial") {
        const mine = new Set(get().requirements.filter((x) => x.ownerId === user.id).map((x) => x.id));
        set((s) => ({ applications: s.applications.map((a) => (a.tutorId === tutor.id && mine.has(a.requirementId) && ["applied", "viewed", "shortlisted", "contacted"].includes(a.status) ? { ...a, status: "trial_requested", updatedAt: nowIso() } : a)) }));
      }
      // An instant booking (and weekly lessons) take a held payment straight away, whole.
      if (paidOnline && !paidOnline.captured && (instant || weekly)) env.providerOps?.push({ kind: "capture", paymentId: paidOnline.paymentId, amount: total, currency, bookingId: first.id });
      get().startConversation(tutor.id, { childId: input.childId, subject: input.subject });
      const tutorUser = tutorUserId(tutor.id);
      const n = starts.length;
      const when = (to?: string) => (weekly ? `every week from ${formatDateTime(first.startUtc, tzOf(to))} (${n} lessons)` : formatDateTime(first.startUtc, tzOf(to)));
      notify(user.id, {
        type: instant ? "booking_confirmed" : "booking_request",
        title: weekly ? (instant ? `${n} weekly lessons booked` : "Weekly lessons requested") : instant ? "Lesson confirmed" : "Request sent",
        body: `${subjectName(input.subject)} with ${tutor.firstName} · ${when(user.id)}`, href: `/dashboard/bookings/${first.id}`,
      });
      notify(tutorUser, {
        type: "booking_request",
        title: weekly ? (instant ? `${n} weekly lessons booked` : `${n} weekly lessons requested`) : instant ? "New lesson booked" : "New booking request",
        body: `${user.firstName} ${user.lastName.charAt(0)}. · ${subjectName(input.subject)} · ${when(tutorUser)}`, href: `/dashboard/bookings/${first.id}`,
      });
      const kind = weekly ? `${n} weekly lessons` : input.type === "trial" ? "trial lesson" : "lesson";
      notifyStaff("bookings.manage", {
        title: instant ? `New ${kind} booked` : `New ${kind} request`,
        body: `${user.firstName} ${user.lastName.charAt(0)}. with ${tutor.firstName} ${tutor.lastName.charAt(0)}. · ${subjectName(input.subject)} · ${formatDateTime(first.startUtc, SITE.defaultTimezone)}`,
        href: `/admin/bookings?id=${first.id}`,
      }, user.id);
      return ok(first);
    },
    transitionBooking(id, to, note) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      const actor = actorFor(r.data, b);
      if (!actor) return fail("You don't have access to this booking.");
      if (to === "rescheduled") return fail("Use reschedule to pick a new time.");
      if (to === "disputed") return fail("Open a dispute from the booking page.");
      // "My tutor didn't show" is a report: the money goes back once our team has checked who was in the class.
      if (to === "no_show_tutor" && actor === "booker") {
        const check = canTransition(b, to, actor, Date.now(), get().policy);
        if (!check.ok) return fail(check.reason);
        const said = note?.trim() ? `\n\n${note.trim()}` : "";
        const d = fileDispute(r.data, b, "tutor_no_show", `The tutor didn't join this lesson (reported from the lesson page).${said}`, []);
        return d.ok ? ok(get().bookings.find((x) => x.id === id)!) : d;
      }
      return applyTransition(r.data, b, actor, to, note);
    },
    rescheduleBooking(id, newStartUtc) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      const actor = actorFor(r.data, b);
      if (actor !== "booker" && actor !== "tutor") return fail("Only the student, parent or tutor can reschedule.");
      if (b.status === "in_progress") return fail("This lesson has already started, so it can't be moved.");
      const check = canTransition(b, "rescheduled", actor, Date.now(), get().policy);
      if (!check.ok) return fail(check.reason);
      const tutor = resolveTutor(get(), b.tutorId)!;
      const start = new Date(newStartUtc).toISOString();
      // The tutor's weekly hours and notice are rules for students: moving their own lesson, any free time works.
      // The lesson keeps its length, even if the tutor's session lengths have changed since it was booked.
      const availErr = actor === "tutor" ? ownTimeProblem(tutor, start) : withinAvailability(tutor, start, b.durationMin, true);
      if (availErr) return fail(availErr);
      if (slotConflict(b.tutorId, start, b.durationMin, b.id)) return fail("That time isn't available. Please choose another slot.");
      // Moved by the tutor without being asked: the person who booked can still say the new time doesn't work.
      const next = moveLesson(b, start, r.data.id, actor === "tutor" || b.status === "confirmed", actor === "tutor");
      const other = actor === "booker" ? tutorUserId(b.tutorId) : b.bookerId;
      notify(other, {
        type: "booking_rescheduled", title: "Lesson rescheduled",
        body: `${subjectName(b.subject)} moved to ${formatDateTime(start, tzOf(other))}${actor === "tutor" ? ". If the new time doesn't work for you, cancel it on the lesson page for a full refund." : ""}`,
        href: `/dashboard/bookings/${next.id}`,
      });
      return ok(next);
    },
    requestReschedule(id, newStartUtc) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      const actor = actorFor(r.data, b) as Actor;
      const problem = askToRescheduleProblem(b, actor, Date.now(), get().policy);
      if (problem) return fail(problem);
      // Before the late window the person who booked moves it themselves, straight away.
      if (!lateToReschedule(b, Date.now(), get().policy)) return actions.rescheduleBooking(id, newStartUtc);
      const tutor = resolveTutor(get(), b.tutorId)!;
      const start = new Date(newStartUtc).toISOString();
      if (start === new Date(b.startUtc).toISOString()) return fail("Choose a different time from the current one.");
      const availErr = withinAvailability(tutor, start, b.durationMin, true);
      if (availErr) return fail(availErr);
      if (slotConflict(b.tutorId, start, b.durationMin, b.id)) return fail("That time isn't available. Please choose another slot.");
      const event: BookingEvent = { at: nowIso(), by: r.data.id, from: b.status, to: b.status, note: `Asked to move it to ${formatDateTime(start, tzOf(r.data.id))}`, proposal: "asked", proposedStartUtc: start };
      const updated: Booking = { ...b, history: [...b.history, event] };
      set((s) => ({ bookings: s.bookings.map((x) => (x.id === id ? updated : x)) }));
      const tutorUser = tutorUserId(b.tutorId);
      notify(tutorUser, { type: "booking_rescheduled", title: "New time requested", body: `${subjectName(b.subject)}: asks to move ${formatDateTime(b.startUtc, tzOf(tutorUser))} to ${formatDateTime(start, tzOf(tutorUser))}. Accept, suggest another time, or keep the current time.`, href: `/dashboard/bookings/${id}` });
      return ok(updated);
    },
    suggestRescheduleTime(id, newStartUtc) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      if (actorFor(r.data, b) !== "tutor") return fail("Only the tutor can suggest another time.");
      const req = openRescheduleRequest(b);
      if (!req?.byBooker) return fail("There's no request for a new time to reply to. You can move the lesson yourself.");
      const check = canTransition(b, "rescheduled", "tutor", Date.now(), get().policy);
      if (!check.ok) return fail(check.reason);
      const tutor = resolveTutor(get(), b.tutorId)!;
      const start = new Date(newStartUtc).toISOString();
      if (start === new Date(b.startUtc).toISOString()) return fail("That's the current time. Choose another one, or keep the current time.");
      if (start === req.startUtc) return fail("That's the time they asked for: accept it instead.");
      const problem = ownTimeProblem(tutor, start);
      if (problem) return fail(problem);
      if (slotConflict(b.tutorId, start, b.durationMin, b.id)) return fail("That time isn't available. Please choose another slot.");
      const event: BookingEvent = { at: nowIso(), by: r.data.id, from: b.status, to: b.status, note: `Suggested ${formatDateTime(start, tzOf(r.data.id))} instead`, proposal: "asked", proposedStartUtc: start };
      const updated: Booking = { ...b, history: [...b.history, event] };
      set((s) => ({ bookings: s.bookings.map((x) => (x.id === id ? updated : x)) }));
      const tz = tzOf(b.bookerId);
      notify(b.bookerId, {
        type: "booking_rescheduled", title: "Another time suggested",
        body: `${subjectName(b.subject)}: ${tutor.firstName} can't do ${formatDateTime(req.startUtc, tz)} and suggests ${formatDateTime(start, tz)}. Accept it, or keep the current time (${formatDateTime(b.startUtc, tz)}).`,
        href: `/dashboard/bookings/${id}`,
      });
      return ok(updated);
    },
    answerRescheduleRequest(id, accept) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      const actor = actorFor(r.data, b);
      const req = openRescheduleRequest(b);
      if (!req) return fail("There's no open request for a new time on this lesson.");
      if (actor !== "booker" && actor !== "tutor") return fail("Only the student, parent or tutor can answer a request for a new time.");
      const close = (proposal: "accepted" | "declined" | "withdrawn", note: string): Booking => {
        const closed: Booking = { ...b, history: [...b.history, { at: nowIso(), by: r.data.id, from: b.status, to: b.status, note, proposal }] };
        set((s) => ({ bookings: s.bookings.map((x) => (x.id === id ? closed : x)) }));
        return closed;
      };
      const tutorUser = tutorUserId(b.tutorId);
      // The student's request (the tutor answers) or the tutor's suggested time (the student answers).
      const fromBooker = req.byBooker;
      const askedBy = fromBooker ? b.bookerId : tutorUser;
      const href = `/dashboard/bookings/${id}`;
      // The side who asked can only withdraw it.
      if (actor === (fromBooker ? "booker" : "tutor")) {
        if (accept) return fail(fromBooker ? "Only the tutor can accept the new time." : "Only the student or parent can accept the time you suggested.");
        const kept = close("withdrawn", fromBooker ? "Withdrew the request for a new time" : "Withdrew the suggested time");
        const other = fromBooker ? tutorUser : b.bookerId;
        notify(other, { type: "booking_rescheduled", title: fromBooker ? "Request withdrawn" : "Suggestion withdrawn", body: `${subjectName(b.subject)} stays at ${formatDateTime(b.startUtc, tzOf(other))}.`, href });
        return ok(kept);
      }
      if (!accept) {
        const kept = close("declined", "Kept the current time");
        notify(askedBy, {
          type: "booking_rescheduled", title: "Current time kept",
          body: fromBooker
            ? `${subjectName(b.subject)} stays at ${formatDateTime(b.startUtc, tzOf(askedBy))}. Message your tutor to find another time.`
            : `${subjectName(b.subject)} stays at ${formatDateTime(b.startUtc, tzOf(askedBy))}: the time you suggested didn't suit them.`,
          href,
        });
        return ok(kept);
      }
      // Accepting moves the lesson as the tutor would (until it starts): the notice rule is for students moving it alone.
      const check = canTransition(b, "rescheduled", "tutor", Date.now(), get().policy);
      if (!check.ok) return fail(check.reason);
      if (new Date(req.startUtc).getTime() <= Date.now()) return fail(fromBooker ? "That time has already passed. Keep the current time, or move the lesson yourself." : "That time has already passed. Keep the current time, or ask for another one.");
      if (slotConflict(b.tutorId, req.startUtc, b.durationMin, b.id)) return fail(fromBooker ? "That time isn't free any more. Keep the current time, or move the lesson to another time yourself." : "That time isn't free any more. Keep the current time, or ask your tutor for another one.");
      const accepted = close("accepted", fromBooker ? "Accepted the new time" : "Accepted the suggested time");
      const next = moveLesson(accepted, req.startUtc, r.data.id, true, false, new Date(req.at).getTime());
      notify(askedBy, { type: "booking_rescheduled", title: fromBooker ? "New time accepted" : "Suggested time accepted", body: `${subjectName(b.subject)} moved to ${formatDateTime(req.startUtc, tzOf(askedBy))}.`, href: `/dashboard/bookings/${next.id}` });
      return ok(next);
    },
    answerTutorMove(id, works) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      if (actorFor(r.data, b) !== "booker") return fail("Only the student or parent who booked can answer this.");
      if (!openTutorMove(b)) return fail("There's nothing to answer on this lesson.");
      const tutorUser = tutorUserId(b.tutorId);
      const who = `${r.data.firstName} ${r.data.lastName.charAt(0)}.`;
      if (works) {
        const updated: Booking = { ...b, history: [...b.history, { at: nowIso(), by: r.data.id, from: b.status, to: b.status, note: "The new time works", moveAnswer: "ok" }] };
        set((s) => ({ bookings: s.bookings.map((x) => (x.id === id ? updated : x)) }));
        notify(tutorUser, { type: "booking_confirmed", title: "New time works", body: `${who} is fine with ${subjectName(b.subject)} at ${formatDateTime(b.startUtc, tzOf(tutorUser))}.`, href: `/dashboard/bookings/${id}` });
        return ok(updated);
      }
      // The tutor moved it on their own and the new time doesn't work: cancelled with everything paid refunded.
      const paid = b.priceCents - b.discountCents;
      const res = applyTransition(r.data, b, "booker", "cancelled_by_student", "The new time didn't work", {
        fullRefund: paid > 0 ? "The tutor moved this lesson and the new time didn't work — full refund." : undefined,
        quiet: true,
      });
      if (!res.ok) return res;
      notify(tutorUser, {
        type: "booking_cancelled", title: "New time didn't work",
        body: `${who} cancelled ${subjectName(b.subject)} at ${formatDateTime(b.startUtc, tzOf(tutorUser))}: the time you moved it to doesn't suit them${paid > 0 ? ", so they were refunded in full" : ""}.`,
        href: `/dashboard/bookings/${id}`,
      });
      return res;
    },
    acceptWeeklyLessons(id) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === id);
      if (!b) return fail("Booking not found.");
      if (actorFor(r.data, b) !== "tutor") return fail("Only the tutor can accept these lessons.");
      const series = seriesOf(b);
      if (!series) return fail("This lesson isn't part of a set of weekly lessons.");
      const waiting = get().bookings
        .filter((x) => x.tutorId === b.tutorId && x.status === "pending" && seriesOf(x)?.id === series.id)
        .sort((x, y) => startMs(x) - startMs(y));
      if (!waiting.length) return fail("None of these weekly lessons are waiting for you to accept.");
      let accepted = 0;
      let problem: string | null = null;
      for (const x of waiting) {
        const res = applyTransition(r.data, get().bookings.find((y) => y.id === x.id)!, "tutor", "confirmed", undefined, { quiet: true });
        if (res.ok) accepted++;
        else problem ??= res.error;
      }
      if (!accepted) return fail(problem ?? "These lessons couldn't be accepted.");
      const tutor = resolveTutor(get(), b.tutorId)!;
      notify(b.bookerId, {
        type: "booking_confirmed", title: accepted > 1 ? `${accepted} weekly lessons confirmed` : "Lesson confirmed",
        body: `${subjectName(b.subject)} with ${tutor.firstName} · ${accepted > 1 ? "every week from " : ""}${formatDateTime(waiting[0].startUtc, tzOf(b.bookerId))}`,
        href: `/dashboard/bookings/${waiting[0].id}`,
      });
      return ok({ accepted });
    },
    setLessonVideo(bookingId, input) {
      if (!flag("outside_meeting_links")) return fail("Zoom and Google Meet links are turned off: every online lesson uses the TutorLink classroom.");
      const check = lessonVideoAccess(bookingId);
      if (!check.ok) return check;
      const { booking: b, actor } = check.data;
      if (!["pending", "confirmed", "in_progress"].includes(b.status) || endMs(b) <= Date.now()) return fail("This lesson has ended or isn't taking place, so its meeting link can't be changed.");
      const parsed = parseVideoLink(input.link);
      if (!parsed.ok) return fail(parsed.error);
      const pass = checkPasscode(input.passcode);
      if (!pass.ok) return fail(pass.error);
      if (pass.passcode && contactIn(pass.passcode).found) return fail("That passcode looks like a phone number or contact detail. Use the passcode Zoom made, or a shorter one.");
      const name = VIDEO_PROVIDER_LABEL[parsed.link.provider];
      const patch = { videoLink: parsed.link.url, videoPasscode: pass.passcode };
      const changed = (x: Booking) => x.videoLink !== patch.videoLink || (x.videoPasscode ?? undefined) !== patch.videoPasscode;
      // The tutor's other upcoming online lessons without a link can use the same meeting.
      const others =
        input.applyToUpcoming && actor === "tutor"
          ? get().bookings.filter((x) => x.id !== b.id && x.tutorId === b.tutorId && x.mode === "online" && !x.videoLink && ["pending", "confirmed"].includes(x.status) && startMs(x) > Date.now())
          : [];
      const targets = [b, ...others].filter(changed);
      for (const x of targets) {
        patchBooking(x.id, patch);
        const when = (to?: string) => `${subjectName(x.subject)} · ${formatDateTime(x.startUtc, tzOf(to))}`;
        notify(x.bookerId, { type: "reminder", title: x.videoLink ? `${name} link updated for your lesson` : `${name} link added for your lesson`, body: `${when(x.bookerId)}. Open the lesson to join.`, href: `/dashboard/bookings/${x.id}` });
        if (actor === "admin") notify(tutorUserId(x.tutorId), { type: "reminder", title: `Staff set the ${name} link for a lesson`, body: when(tutorUserId(x.tutorId)), href: `/dashboard/bookings/${x.id}` });
      }
      if (actor === "admin") audit("booking.video_link", "booking", b.id, { provider: parsed.link.provider });
      return ok({ updated: targets.length });
    },
    removeLessonVideo(bookingId) {
      const check = lessonVideoAccess(bookingId);
      if (!check.ok) return check;
      const { booking: b, actor } = check.data;
      if (!b.videoLink) return fail("This lesson has no meeting link.");
      if (endMs(b) <= Date.now()) return fail("This lesson has ended, so its meeting link can't be changed.");
      patchBooking(b.id, { videoLink: undefined, videoPasscode: undefined });
      notify(b.bookerId, { type: "reminder", title: "Meeting link removed from your lesson", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(b.bookerId))}. Join through the TutorLink classroom instead.`, href: `/dashboard/bookings/${b.id}` });
      if (actor === "admin") audit("booking.video_link_removed", "booking", b.id);
      return ok({ ...b, videoLink: undefined, videoPasscode: undefined });
    },
    setMeetingPlace(bookingId, place) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === bookingId);
      const actor = b && actorFor(r.data, b);
      if (!b || !actor) return fail("Booking not found.");
      if (actor !== "booker" && actor !== "tutor") return fail("Only the student, parent or tutor can set the meeting place.");
      if (b.mode !== "in_person") return fail("This lesson is online.");
      if (!canSetMeetingPlace(b)) return fail("This lesson's meeting place can't be changed any more.");
      const text = place.trim().replace(/\s+/g, " ").slice(0, MEETING_PLACE_MAX);
      if (text.length < 3) return fail("Write where you'll meet.");
      // An address is what this is for; a phone number, email or app name isn't.
      if (scanContact(text, "chat").kinds.some((k) => k === "phone" || k === "email" || k === "social" || k === "link")) return fail("Write only the place. Phone numbers, email addresses and links can't be shared on TutorLink.");
      patchBooking(b.id, { locationNote: text });
      const other = actor === "booker" ? tutorUserId(b.tutorId) : b.bookerId;
      if (text !== b.locationNote) notify(other, { type: "reminder", title: meetingPlaceOf(b) ? "The meeting place changed" : "Meeting place added", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(other))}. See it on the lesson page.`, href: `/dashboard/bookings/${b.id}` });
      return ok({ ...b, locationNote: text });
    },
    setLessonRecording(bookingId, link) {
      const check = lessonVideoAccess(bookingId);
      if (!check.ok) return check;
      const { booking: b, actor } = check.data;
      if (startMs(b) > Date.now() || !["in_progress", "completed", "confirmed", "disputed", "refunded"].includes(b.status)) return fail("A recording can be added once the lesson has started.");
      if (!link.trim()) {
        patchBooking(b.id, { recordingUrl: undefined });
        return ok({ ...b, recordingUrl: undefined });
      }
      const parsed = parseRecordingLink(link);
      if (!parsed.ok) return fail(parsed.error);
      patchBooking(b.id, { recordingUrl: parsed.url });
      if (b.recordingUrl !== parsed.url) notify(b.bookerId, { type: "reminder", title: "Your lesson recording is ready", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(b.bookerId))}`, href: `/dashboard/bookings/${b.id}` });
      if (actor === "admin") audit("booking.recording", "booking", b.id);
      return ok({ ...b, recordingUrl: parsed.url });
    },
    claimFreeTutorSwitch(bookingId, reason) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!flag("free_tutor_switch")) return fail("The free tutor switch isn't available right now.");
      const b = get().bookings.find((x) => x.id === bookingId);
      const disputed = get().disputes.some((d) => d.bookingId === bookingId && !["resolved", "rejected"].includes(d.status));
      const problem = freeSwitchProblem(r.data.id, b, get().bookings, disputed);
      if (problem || !b) return fail(problem ?? "Lesson not found.");
      const credit = freeSwitchCredit(b);
      const tutor = resolveTutor(get(), b.tutorId);
      const why = reason.trim() ? maskContactInfo(reason.trim().slice(0, 500)).text : "";
      patchBooking(b.id, { history: [...b.history, { at: nowIso(), by: r.data.id, from: b.status, to: b.status, note: why ? `Free tutor switch: ${why}` : "Free tutor switch", tutorSwitch: true }] });
      addWalletTx({ userId: b.bookerId, deltaCents: credit, currency: b.currency, kind: "credit", description: `Free tutor switch: your trial${tutor ? ` with ${tutor.firstName}` : ""}`, bookingId: b.id });
      notify(b.bookerId, {
        type: "refund",
        title: "Your next trial is on us",
        body: `${formatMoney(credit, b.currency)} is in your Study Credits. Pick another ${subjectName(b.subject)} tutor and pay for their trial with it.`,
        href: `/tutors?subject=${encodeURIComponent(b.subject)}`,
      });
      return ok({ creditCents: credit, currency: b.currency });
    },
    submitReview(bookingId, rating, body) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === bookingId);
      if (!b || b.bookerId !== r.data.id) return fail("You can only review lessons you booked.");
      if (b.status !== "completed") return fail("You can review a lesson once it's completed.");
      if (b.reviewId || get().reviews.some((x) => x.bookingId === bookingId)) return fail("You've already reviewed this lesson.");
      if (![1, 2, 3, 4, 5].includes(rating)) return fail("Choose a rating from 1 to 5 stars.");
      if (body.trim().length < 20) return fail("Please write at least 20 characters.");
      if (body.trim().length > 3000) return fail("Keep your review under 3,000 characters.");
      const review: Review = {
        id: uid("rev"), tutorId: b.tutorId, bookingId, authorName: `${r.data.firstName} ${r.data.lastName.charAt(0)}.`, authorRole: r.data.role as "student" | "parent",
        rating, body: maskContactInfo(body.trim()).text, subject: b.subject, createdAt: nowIso(), status: "published",
      };
      set((s) => ({ reviews: [review, ...s.reviews] }));
      patchBooking(bookingId, { reviewId: review.id });
      notify(tutorUserId(b.tutorId), { type: "review_request", title: `New ${rating}-star review`, body: review.body.slice(0, 80), href: "/dashboard/reviews" });
      notifyStaff("reports.moderate", { title: `New ${rating}-star review`, body: `${review.authorName} · ${subjectName(b.subject)}`, href: `/admin/reviews?id=${review.id}` });
      return ok(review);
    },
    respondToReview(reviewId, body) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const rev = findReview(reviewId);
      if (!rev || !r.data.tutorId || rev.tutorId !== r.data.tutorId) return fail("You can only respond to reviews of your lessons.");
      if (rev.tutorResponse) return fail("You've already responded to this review.");
      if (body.trim().length < 10) return fail("Write at least 10 characters.");
      if (body.trim().length > 2000) return fail("Keep your response under 2,000 characters.");
      upsertReview({ ...rev, tutorResponse: { body: maskContactInfo(body.trim()).text, createdAt: nowIso() } });
      return ok(undefined);
    },

    /* ─── Messaging ────────────────────────────────────────── */
    startConversation(tutorId, opts = {}) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      if (r.data.parentalConsent?.status === "pending") return fail("A parent or guardian needs to approve your account before you can message tutors.");
      if (!resolveTutor(get(), tutorId) || resolveTutor(get(), tutorId)?.hidden) return fail("This tutor is no longer available.");
      if (opts.childId && !get().children.some((c) => c.id === opts.childId && c.parentId === r.data.id)) return fail("Choose one of your children.");
      const existing = get().conversations.find((c) => c.tutorId === tutorId && c.userId === r.data.id && (c.childId ?? null) === (opts.childId ?? null));
      if (existing) return ok(existing);
      if (get().users.find((u) => u.tutorId === tutorId)?.status === "suspended") return fail("This tutor isn't available right now.");
      const block = pairBlock(tutorId, r.data.id);
      if (block) return fail(block === r.data.id ? "You blocked this tutor. Unblock them in Messages to write to them." : "You can't message this tutor.");
      const paused = pausedMessage(r.data);
      if (paused) return fail(paused);
      const conv: Conversation = {
        id: uid("cnv"), tutorId, userId: r.data.id, childId: opts.childId, subject: opts.subject, createdAt: nowIso(), lastMessageAt: nowIso(),
        involvesMinor: r.data.role === "parent" || !!r.data.parentalConsent,
      };
      set((s) => ({ conversations: [conv, ...s.conversations] }));
      return ok(conv);
    },
    contactLearner(source) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const tutorId = r.data.tutorId;
      if (!tutorId) return fail("Finish your tutor profile before messaging families.");
      if (resolveTutor(get(), tutorId)?.hidden) return fail("Your profile is hidden from search. Contact support to resolve it before messaging families.");
      // Only families the tutor already has a real connection with: a lesson, or a job they applied to.
      let target: { userId: string; childId?: string; subject?: string } | null = null;
      if (source.bookingId) {
        const b = get().bookings.find((x) => x.id === source.bookingId && x.tutorId === tutorId);
        if (!b) return fail("Booking not found.");
        target = { userId: b.bookerId, childId: b.childId, subject: b.subject };
      } else if (source.requirementId) {
        const req = get().requirements.find((q) => q.id === source.requirementId);
        const applied = get().applications.some((a) => a.requirementId === source.requirementId && a.tutorId === tutorId && !["withdrawn", "rejected", "closed"].includes(a.status));
        if (!req || !applied) return fail("You can message a family once you've applied to their job.");
        target = { userId: req.ownerId, childId: req.childId, subject: req.subject || undefined };
      }
      if (!target) return fail("Choose a student to message.");
      const learner = get().users.find((u) => u.id === target.userId);
      if (!learner || learner.status !== "active") return fail("This account isn't available right now.");
      if (learner.parentalConsent?.status === "pending") return fail("This student's parent hasn't approved their account yet, so they can't receive messages.");
      const existing = get().conversations.find((c) => c.tutorId === tutorId && c.userId === target.userId && (c.childId ?? null) === (target.childId ?? null));
      if (existing) return ok(existing);
      const block = pairBlock(tutorId, target.userId);
      if (block) return fail(block === tutorId ? "You blocked this family. Unblock them in Messages to write to them." : "You can't message this family.");
      const paused = pausedMessage(r.data);
      if (paused) return fail(paused);
      const conv: Conversation = {
        id: uid("cnv"), tutorId, userId: target.userId, childId: target.childId, subject: target.subject, createdAt: nowIso(), lastMessageAt: nowIso(),
        involvesMinor: learner.role === "parent" || !!learner.parentalConsent,
      };
      set((s) => ({ conversations: [conv, ...s.conversations] }));
      return ok(conv);
    },
    sendMessage(conversationId, body, attachment) {
      const r = requireUser();
      if (!r.ok) return r;
      const c = get().conversations.find((x) => x.id === conversationId);
      if (!c) return fail("Conversation not found.");
      const senderId = r.data.tutorId && r.data.tutorId === c.tutorId ? c.tutorId : r.data.id === c.userId ? r.data.id : null;
      if (!senderId) return fail("You're not part of this conversation.");
      if (c.blockedBy) return fail(c.blockedBy === senderId ? "You blocked this conversation. Unblock to send messages." : "You can't reply to this conversation.");
      if (get().users.find((u) => u.id === counterpartOf(c, r.data))?.status === "suspended") return fail("This person isn't available on TutorLink right now, so your message wasn't sent.");
      const paused = pausedMessage(r.data);
      if (paused) return fail(paused, "chat_paused");
      const trimmed = body.trim();
      if (!trimmed && !attachment) return fail("Write a message first.");
      if (trimmed.length > 4000) return fail("Messages are limited to 4,000 characters.");
      if (attachment && attachment.sizeKb > 10_240) return fail("Attachments must be 10 MB or smaller.");
      if (attachment && !/\.(pdf|png|jpe?g|webp|docx|txt)$/i.test(attachment.name)) return fail("Attach a PDF, image (PNG, JPG, WebP), Word (.docx) or text file.");
      // The other person sees the file name too.
      if (attachment && fileNameContact(attachment.name).found) return fail("The file name looks like it includes contact details. Rename the file and attach it again.", "contact_blocked");
      // Contact details are never delivered: the message is refused (nothing is saved) and the attempt is logged for Trust & Safety.
      const found = scanContact(trimmed, "chat");
      if (found.found) {
        const nowPaused = flagContact(r.data, { channel: "chat", source: "text", contextId: c.id, recipientId: counterpartOf(c, r.data), kinds: found.kinds, excerpt: redactedExcerpt(trimmed, found.matches) });
        const pause = nowPaused ? pausedMessage(get().users.find((x) => x.id === r.data.id) ?? r.data) : null;
        return fail(pause ? `${blockedMessage(found.kinds)} ${pause}` : blockedMessage(found.kinds), "contact_blocked");
      }
      // A number sent a piece at a time ("9", "1", "7" …, or "my number is 917" then "555 0123"): this person's
      // latest short messages (no reply in between, last 30 minutes) are read together with this one.
      const thread = get().messages.filter((m) => m.conversationId === c.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const windowMs = contactRules().splitWindowMinutes * 60_000;
      const recent: Message[] = [];
      for (let i = thread.length - 1; i >= 0 && recent.length < 40; i--) {
        const m = thread[i];
        if (m.senderId !== senderId || Date.now() - new Date(m.createdAt).getTime() > windowMs || m.body.length > 60 || m.moderation) break;
        recent.unshift(m);
      }
      let split = trimmed ? scanSplitMessages(recent.map((m) => m.body), trimmed) : null;
      // Pieces sent between the other person's replies ("987" … "ok" … "654" … "3210"): only this person's own
      // messages in this conversation are read, and only a whole mobile number counts.
      if (trimmed && !split?.found) {
        const own = thread.filter((m) => m.senderId === senderId && !m.moderation && m.body.length <= 60 && Date.now() - new Date(m.createdAt).getTime() <= windowMs).slice(-12);
        const across = splitAcrossReplies(own.map((m) => m.body), trimmed);
        if (across.found) {
          const idx = new Map(recent.map((m, i) => [m.id, i]));
          recent.push(...own.filter((m) => !idx.has(m.id)));
          const at = new Map(recent.map((m, i) => [m.id, i]));
          split = { found: true, kinds: ["phone"], pieces: across.pieces.map((i) => at.get(own[i].id)!).filter((i) => i !== undefined) };
        }
      }
      if (split?.found) {
        // The earlier pieces were already delivered, so they're hidden now as well.
        const hide = new Set(split.pieces.map((i) => recent[i].id));
        set((s) => ({ messages: s.messages.map((m) => (hide.has(m.id) ? { ...m, body: "[removed: part of a phone number or contact details]", moderation: "contact_info_masked" as const } : m)) }));
        const nowPaused = flagContact(r.data, {
          channel: "chat", source: "text", contextId: c.id, recipientId: counterpartOf(c, r.data), kinds: split.kinds,
          excerpt: `Contact details sent a few pieces at a time across ${split.pieces.length + 1} messages (the earlier pieces were hidden)`,
        });
        const pause = nowPaused ? pausedMessage(get().users.find((x) => x.id === r.data.id) ?? r.data) : null;
        return fail(pause ? `${blockedMessage(split.kinds, "split")} ${pause}` : blockedMessage(split.kinds, "split"), "contact_blocked");
      }
      // Rude or abusive words: the message isn't sent and the sender is asked to rephrase (see noteAbuse).
      if (abusiveIn(trimmed).found) {
        noteAbuse(r.data, c, trimmed);
        return fail(ABUSE_MESSAGE, "abusive_language");
      }
      const text = trimmed;
      const msg: Message = {
        id: uid("msg"), conversationId, senderId, body: text, createdAt: nowIso(),
        ...(attachment ? { attachment: { name: attachment.name, sizeKb: attachment.sizeKb, ...(attachment.path ? { path: attachment.path } : {}) } } : {}),
      };
      set((s) => ({ messages: [...s.messages, msg], conversations: s.conversations.map((x) => (x.id === conversationId ? { ...x, lastMessageAt: msg.createdAt } : x)) }));
      const recipient = senderId === c.tutorId ? c.userId : tutorUserId(c.tutorId);
      // A message that's only digits or a few letters doesn't show them in the notification (or its email copy).
      notify(recipient, { type: "message", title: `New message from ${r.data.firstName} ${r.data.lastName.charAt(0)}.`, body: numberPiece(text) || text.length <= 3 ? "Sent you a message." : text.slice(0, 90), href: `/dashboard/messages?c=${conversationId}` });
      return ok(msg);
    },
    markConversationRead(conversationId) {
      const u = me();
      const c = get().conversations.find((x) => x.id === conversationId);
      if (!u || !c) return ok(undefined);
      const mine = u.tutorId && u.tutorId === c.tutorId ? c.tutorId : u.id === c.userId ? u.id : null;
      if (!mine) return fail("You're not part of this conversation.");
      const at = nowIso();
      if (!get().messages.some((m) => m.conversationId === conversationId && m.senderId !== mine && !m.readAt)) return ok(undefined);
      set((s) => ({ messages: s.messages.map((m) => (m.conversationId === conversationId && m.senderId !== mine && !m.readAt ? { ...m, readAt: at } : m)) }));
      return ok(undefined);
    },
    toggleBlock(conversationId) {
      const r = requireUser();
      if (!r.ok) return r;
      const c = get().conversations.find((x) => x.id === conversationId);
      if (!c) return fail("Conversation not found.");
      const self = r.data.tutorId && r.data.tutorId === c.tutorId ? c.tutorId : r.data.id === c.userId ? r.data.id : null;
      if (!self) return fail("You're not part of this conversation.");
      if (c.blockedBy && c.blockedBy !== self) return fail("Only the person who blocked can unblock.");
      const blocked = !c.blockedBy;
      // Blocking is about the person: it covers every conversation between these two (one per child).
      set((s) => ({
        conversations: s.conversations.map((x) =>
          x.tutorId !== c.tutorId || x.userId !== c.userId || (x.blockedBy && x.blockedBy !== self) ? x : { ...x, blockedBy: blocked ? self : undefined },
        ),
      }));
      return ok(blocked);
    },
    report(input) {
      const r = requireUser();
      if (!r.ok) return r;
      if (input.reason.trim().length < 3) return fail("Choose a reason.");
      if (input.details.length > 2000) return fail("Keep the details under 2,000 characters.");
      // A reported message is kept with the report: only from a conversation the reporter is part of.
      let message: Message | undefined;
      if (input.targetType === "message") {
        message = get().messages.find((m) => m.id === input.targetId);
        const c = message && get().conversations.find((x) => x.id === message!.conversationId);
        if (!message || !c || (c.userId !== r.data.id && (!r.data.tutorId || c.tutorId !== r.data.tutorId))) return fail("Message not found.");
      }
      const rep: Report = {
        ...input, id: uid("rpt"), reporterId: r.data.id, status: "open", createdAt: nowIso(),
        ...(message ? { conversationId: message.conversationId, senderId: message.senderId, quote: (message.body || message.attachment?.name || "").slice(0, 1000) } : {}),
      };
      set((s) => ({
        reports: [rep, ...s.reports],
        conversations: message ? s.conversations.map((c) => (c.id === message.conversationId ? { ...c, reported: true } : c)) : s.conversations,
      }));
      notifyStaff("reports.moderate", { title: "New report", body: `${input.reason.trim().slice(0, 100)} · about a ${input.targetType}`, href: `/admin/reports?id=${rep.id}` }, r.data.id);
      return ok(rep);
    },
    quoteBooking(input) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const q = bookingQuote(r.data, input);
      if (!q.ok) return q;
      const { tutor, total, currency, instant, hold, starts } = q.data;
      const who = `${tutor.firstName} ${tutor.lastName.charAt(0)}.`;
      return ok({ charge: total, currency, instant, hold, description: starts.length > 1 ? `${starts.length} weekly lessons with ${who}` : `${input.type === "trial" ? "Trial lesson" : "Lesson"} with ${who}` });
    },
    recordChargeback({ disputeId, paymentId, amountCents, currency, outcome }) {
      const charge = get().payments.find((p) => p.providerPaymentId === paymentId && p.amountCents > 0);
      if (!charge) return fail("Payment not found.");
      // The dispute's own rows. Their "refund id" is the dispute's, so nothing ever sends them to Stripe / Razorpay as a refund.
      const mine = (p: Payment) => !!p.providerRefundId?.startsWith(`${disputeId}:`);
      const had = get().payments.filter(mine);
      if (outcome === "won") {
        set((s) => ({ payments: s.payments.filter((p) => !mine(p)) }));
      } else if (had.length) {
        if (outcome === "lost") set((s) => ({ payments: s.payments.map((p) => (mine(p) ? { ...p, status: "refunded" as const, description: `${BANK_DISPUTE} lost` } : p)) }));
      } else {
        // Weekly lessons share one payment: the amount is spread over them, each up to what is left of its price.
        const paidRows = charge.providerOrderId ? get().payments.filter((p) => p.providerOrderId === charge.providerOrderId && p.amountCents > 0) : [charge];
        const startOf = (p: Payment) => get().bookings.find((b) => b.id === p.bookingId)?.startUtc ?? "";
        // A bank working in another currency disputes the whole payment.
        let left = currency === charge.currency ? amountCents : paidRows.reduce((sum, p) => sum + p.amountCents, 0);
        for (const p of [...paidRows].sort((a, b) => startOf(a).localeCompare(startOf(b)))) {
          const back = p.bookingId ? refundedCents(p.bookingId, get().payments) : get().payments.filter((x) => !x.bookingId && x.providerPaymentId === paymentId && x.amountCents < 0).reduce((sum, x) => sum - x.amountCents, 0);
          const amount = Math.min(left, p.amountCents - back);
          if (amount <= 0) continue;
          left -= amount;
          addPayment({
            bookingId: p.bookingId, userId: p.userId, kind: p.kind, amountCents: -amount, currency: p.currency, status: outcome === "lost" ? "refunded" : "pending", description: outcome === "lost" ? `${BANK_DISPUTE} lost` : `${BANK_DISPUTE}, waiting for the bank`,
            method: p.method, provider: p.provider, providerPaymentId: paymentId, providerOrderId: p.providerOrderId, providerRefundId: `${disputeId}:${p.bookingId ?? p.id}`,
          });
        }
      }
      const rows = outcome === "won" ? had : get().payments.filter(mine);
      for (const row of rows) {
        const b = get().bookings.find((x) => x.id === row.bookingId);
        if (!b) continue;
        if (outcome === "lost") patchBooking(b.id, { paymentStatus: refundedCents(b.id, get().payments) >= b.priceCents - b.discountCents ? "refunded" : "partially_refunded" });
        const to = tutorUserId(b.tutorId);
        const lesson = `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(to))}`;
        notify(to, {
          type: "payout",
          title: outcome === "open" ? "A lesson payment is on hold" : outcome === "won" ? "A lesson payment is no longer on hold" : "A lesson payment was taken back by the bank",
          body: outcome === "open" ? `${lesson}. The family's bank is checking this payment, so it can't be paid out until the bank decides. Our team is answering the bank.` : outcome === "won" ? `${lesson}. The bank decided in our favour, so it counts in your earnings again.` : `${lesson}. The bank returned this money to the family, so it can't be paid out. Contact support if you have questions.`,
          href: "/dashboard/earnings",
        });
      }
      audit(`payment.chargeback_${outcome}`, "payment", charge.id, { dispute: disputeId, amountCents, currency });
      return ok({ rows: rows.length });
    },
    markPaymentFailed(bookingId, reason) {
      const b = get().bookings.find((x) => x.id === bookingId);
      if (!b) return fail("Booking not found.");
      if (b.status === "payment_failed") return ok(undefined);
      // The lesson is already over or cancelled (the payment service took long to answer): its status stays.
      if (!["pending", "confirmed", "in_progress"].includes(b.status)) {
        if (!onlineCharge(b.id) || b.paymentStatus !== "paid") return ok(undefined);
        patchBooking(b.id, { paymentStatus: "failed" });
        set((s) => ({ payments: s.payments.map((p) => (p.bookingId === b.id && p.amountCents > 0 && !!p.provider ? { ...p, status: "failed", description: `${p.description} — not taken` } : p)) }));
        notifyStaff("payments.refund", { title: "A lesson's payment couldn't be taken", body: `${subjectName(b.subject)} · ${reason}`, href: "/admin/payments" });
        return ok(undefined);
      }
      const tutor = resolveTutor(get(), b.tutorId);
      // Weekly lessons share one payment: every one of them waits for it (each can be paid again on its own).
      const charge = onlineCharge(b.id);
      const sharing = new Set(charge?.providerOrderId ? get().payments.filter((p) => p.providerOrderId === charge.providerOrderId && p.amountCents > 0 && p.bookingId).map((p) => p.bookingId as string) : []);
      const lessons = get().bookings.filter((x) => x.id === b.id || (sharing.has(x.id) && ["pending", "confirmed"].includes(x.status)));
      for (const x of lessons) patchBooking(x.id, { status: "payment_failed", paymentStatus: "failed", history: [...x.history, { at: nowIso(), by: "system", from: x.status, to: "payment_failed", note: reason }] });
      const failedIds = new Set(lessons.map((x) => x.id));
      set((s) => ({ payments: s.payments.map((p) => (p.bookingId && failedIds.has(p.bookingId) && p.amountCents > 0 && !!p.provider && (p.status === "pending" || p.status === "succeeded") ? { ...p, status: "failed", description: `${p.description} — not taken` } : p)) }));
      notify(b.bookerId, { type: "payment", title: "Your payment didn't go through", body: `Pay again to keep your ${subjectName(b.subject)} ${lessons.length > 1 ? `lessons (${lessons.length})` : "lesson"}${tutor ? ` with ${tutor.firstName}` : ""}. Nothing was charged.`, href: `/dashboard/bookings/${b.id}` });
      notify(tutorUserId(b.tutorId), { type: "payment", title: "A lesson is waiting for payment", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(tutorUserId(b.tutorId)))}. We've asked the family to pay again.`, href: `/dashboard/bookings/${b.id}` });
      return ok(undefined);
    },
    recordContactFlag(input) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!input.kinds.length) return fail("Nothing to record.");
      let contextId: string | undefined;
      let recipientId: string | undefined;
      // Only link the entry to something the person really is part of.
      if (input.channel === "chat") {
        const c = get().conversations.find((x) => x.id === input.contextId);
        if (c && (c.userId === r.data.id || (r.data.tutorId && c.tutorId === r.data.tutorId))) {
          contextId = c.id;
          recipientId = counterpartOf(c, r.data);
        }
      } else if (input.channel === "homework") {
        const hw = get().homework.find((h) => h.id === input.contextId);
        if (hw && learnerIdsFor(r.data).includes(hw.learnerId)) {
          contextId = hw.id;
          recipientId = tutorUserId(hw.tutorId) ?? hw.tutorId;
        }
      } else if (r.data.tutorId) contextId = r.data.tutorId;
      const fileName = input.fileName?.slice(0, 200);
      const fileHash = input.fileHash && /^[0-9a-f]{64}$/.test(input.fileHash) ? input.fileHash : undefined;
      const paused = flagContact(r.data, { channel: input.channel, source: "file", contextId, recipientId, kinds: input.kinds, excerpt: fileName ? `File: ${fileName}` : "Profile photo", fileName, detector: input.detector, fileHash });
      return ok({ paused });
    },
    requestChatUnlock(note) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!pausedUntil(r.data)) return fail("Your messaging isn't paused.");
      if (r.data.chatModeration?.unlockRequestedAt) return fail("You've already asked. Our team will review it soon.");
      if (r.data.chatModeration?.unlockDeclinedAt) return fail("Our team already reviewed your request. You can send messages again when the pause ends.");
      // The note only goes to staff, but contact details still don't belong in it.
      const text = maskContactInfo(note.trim().slice(0, 500)).text;
      const chatModeration = { warnings: 0, ...r.data.chatModeration, unlockRequestedAt: nowIso(), unlockRequestNote: text || undefined };
      set((s) => ({ users: s.users.map((u) => (u.id === r.data.id ? { ...u, chatModeration } : u)) }));
      const moderators = get().users.filter((u) => u.status === "active" && hasPermission(u, "reports.moderate"));
      for (const m of moderators) {
        notify(m.id, { type: "security", title: `${r.data.firstName} ${r.data.lastName.charAt(0)}. asked to unlock messaging`, body: text || "No message added.", href: `/admin/chat-safety?user=${r.data.id}` });
      }
      audit("chat.unlock_request", "user", r.data.id, text ? { note: text } : undefined);
      return ok(undefined);
    },

    /* ─── Notifications ────────────────────────────────────── */
    markNotificationRead(id) {
      const r = requireUser();
      if (!r.ok) return r;
      set((s) => ({ notifications: s.notifications.map((n) => (n.id === id && n.userId === r.data.id ? { ...n, read: true } : n)) }));
      return ok(undefined);
    },
    markAllNotificationsRead() {
      const r = requireUser();
      if (!r.ok) return r;
      set((s) => ({ notifications: s.notifications.map((n) => (n.userId === r.data.id ? { ...n, read: true } : n)) }));
      return ok(undefined);
    },
    markSectionRead(section) {
      const r = requireUser();
      if (!r.ok) return r;
      if (!section.startsWith("/") || section.startsWith("//")) return fail("Unknown section.");
      const inIt = (href?: string) => {
        const path = notePath(href);
        return !!path && inSection(path, section);
      };
      set((s) => ({ notifications: s.notifications.map((n) => (n.userId === r.data.id && !n.read && inIt(n.href) ? { ...n, read: true } : n)) }));
      return ok(undefined);
    },
    setNotificationPref(group, channel, value) {
      const r = requireUser();
      if (!r.ok) return r;
      const prefs = get().notificationPrefs[r.data.id] ?? DEFAULT_NOTIFICATION_PREFS;
      set((s) => ({ notificationPrefs: { ...s.notificationPrefs, [r.data.id]: { ...prefs, [group]: { ...prefs[group], [channel]: value } } } }));
      return ok(undefined);
    },

    /* ─── Children ─────────────────────────────────────────── */
    saveChild(input) {
      const r = requireUser(["parent"]);
      if (!r.ok) return r;
      if (!input.firstName.trim()) return fail("Enter your child's first name.");
      if (contactIn(input.firstName).found) return fail(NAME_RULE, "contact_blocked");
      if (input.notes) input = { ...input, notes: maskContactInfo(input.notes).text };
      if (input.learningGoals) input = { ...input, learningGoals: input.learningGoals.map((g) => maskContactInfo(g).text) };
      const existing = input.id ? get().children.find((c) => c.id === input.id) : undefined;
      if (input.id && (!existing || existing.parentId !== r.data.id)) return fail("Child not found.");
      if (!existing && get().children.filter((c) => c.parentId === r.data.id).length >= 10) return fail("You can add up to 10 children.");
      const child: Child = withoutNulls({ ...existing, ...input, id: existing?.id ?? uid("chd"), parentId: r.data.id, firstName: input.firstName.trim() });
      set((s) => ({ children: existing ? s.children.map((c) => (c.id === child.id ? child : c)) : [...s.children, child] }));
      return ok(child);
    },
    removeChild(id) {
      const r = requireUser(["parent"]);
      if (!r.ok) return r;
      const child = get().children.find((c) => c.id === id && c.parentId === r.data.id);
      if (!child) return fail("Child not found.");
      if (get().bookings.some((b) => b.childId === id && ["pending", "confirmed"].includes(b.status))) return fail("Cancel this child's upcoming lessons first.");
      // Their drafts are deleted; published or paused requirements are closed so tutors stop applying.
      const at = nowIso();
      set((s) => ({
        children: s.children.filter((c) => c.id !== id),
        requirements: s.requirements
          .filter((q) => !(q.childId === id && q.status === "draft"))
          .map((q) => (q.childId === id && (q.status === "published" || q.status === "paused") ? { ...q, status: "closed" as const, updatedAt: at } : q)),
      }));
      return ok(undefined);
    },

    /* ─── Learning ─────────────────────────────────────────── */
    addProgressNote(learnerId, body, rating, bookingId) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const tutorId = r.data.tutorId;
      if (!tutorId) return fail("Complete your tutor profile first.");
      if (!tutorTeachesLearner(tutorId, learnerId)) return fail("You can only add notes for students you teach.");
      if (body.trim().length < 10) return fail("Write a short note (10+ characters).");
      if (body.trim().length > 4000) return fail("Keep the note under 4,000 characters.");
      if (bookingId && !get().bookings.some((b) => b.id === bookingId && b.tutorId === tutorId)) return fail("Choose one of your lessons.");
      const found = scanContact(body, "chat");
      if (found.found) {
        flagContact(r.data, { channel: "lesson", source: "text", contextId: learnerId, recipientId: accountFor(learnerId), kinds: found.kinds, excerpt: redactedExcerpt(body.trim(), found.matches) });
        return fail(blockedMessage(found.kinds, "note"), "contact_blocked");
      }
      const n: ProgressNote = { id: uid("prg"), learnerId, tutorId, bookingId, body: body.trim(), rating, createdAt: nowIso() };
      set((s) => ({ progressNotes: [n, ...s.progressNotes] }));
      notify(accountFor(learnerId), { type: "progress", title: "New progress note", body: n.body.slice(0, 90), href: "/dashboard/progress" });
      return ok(n);
    },
    assignHomework(input) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const tutorId = r.data.tutorId;
      if (!tutorId) return fail("Complete your tutor profile first.");
      if (!tutorTeachesLearner(tutorId, input.learnerId)) return fail("You can only assign homework to students you teach.");
      if (!input.title.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(input.dueDate)) return fail("Add a title and due date.");
      const found = contactIn(input.title, input.instructions);
      if (found.found) {
        flagContact(r.data, { channel: "homework", source: "text", contextId: input.learnerId, recipientId: accountFor(input.learnerId), kinds: found.kinds, excerpt: redactedExcerpt(`${input.title}\n${input.instructions ?? ""}`.trim(), found.matches) });
        return fail(blockedMessage(found.kinds, "note"), "contact_blocked");
      }
      const hw: Homework = { ...input, title: input.title.trim(), id: uid("hw"), tutorId, status: "assigned", createdAt: nowIso() };
      set((s) => ({ homework: [hw, ...s.homework] }));
      notify(accountFor(input.learnerId), { type: "homework", title: "New homework", body: hw.title, href: "/dashboard/homework" });
      return ok(hw);
    },
    submitHomework(id, body, fileName, filePath) {
      const r = requireUser(["student", "parent"]);
      if (!r.ok) return r;
      const hw = get().homework.find((h) => h.id === id);
      if (!hw || !learnerIdsFor(r.data).includes(hw.learnerId)) return fail("Homework not found.");
      if (hw.status === "reviewed") return fail("This homework has already been reviewed.");
      if (!body.trim() && !fileName) return fail("Add a note or attach your work.");
      if (fileName && fileNameContact(fileName).found) return fail("The file name looks like it includes contact details. Rename the file and attach it again.", "contact_blocked");
      const found = scanContact(body, "chat");
      if (found.found) {
        flagContact(r.data, { channel: "homework", source: "text", contextId: hw.id, recipientId: tutorUserId(hw.tutorId) ?? hw.tutorId, kinds: found.kinds, excerpt: redactedExcerpt(body.trim(), found.matches) });
        return fail(blockedMessage(found.kinds, "note"), "contact_blocked");
      }
      set((s) => ({ homework: s.homework.map((h) => (h.id === id ? { ...h, status: "submitted", submission: { body: body.trim(), fileName, ...(fileName && filePath ? { filePath } : {}), submittedAt: nowIso() } } : h)) }));
      notify(tutorUserId(hw.tutorId), { type: "homework", title: "Homework submitted", body: hw.title, href: "/dashboard/homework" });
      return ok(undefined);
    },
    reviewHomework(id, body, grade) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const hw = get().homework.find((h) => h.id === id);
      if (!hw || !r.data.tutorId || hw.tutorId !== r.data.tutorId) return fail("Homework not found.");
      if (hw.status !== "submitted") return fail("Only submitted homework can be reviewed.");
      const found = scanContact(body, "chat");
      if (found.found) {
        flagContact(r.data, { channel: "homework", source: "text", contextId: hw.id, recipientId: accountFor(hw.learnerId), kinds: found.kinds, excerpt: redactedExcerpt(body.trim(), found.matches) });
        return fail(blockedMessage(found.kinds, "note"), "contact_blocked");
      }
      set((s) => ({ homework: s.homework.map((h) => (h.id === id ? { ...h, status: "reviewed", feedback: { body: body.trim(), grade, at: nowIso() } } : h)) }));
      notify(accountFor(hw.learnerId), { type: "homework", title: "Homework reviewed", body: hw.title, href: "/dashboard/homework" });
      return ok(undefined);
    },
    setTopicStatus(goalId, topic, status) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const g = get().goals.find((x) => x.id === goalId);
      if (!g || !r.data.tutorId || g.tutorId !== r.data.tutorId) return fail("Goal not found.");
      set((s) => ({ goals: s.goals.map((x) => (x.id === goalId ? { ...x, topics: x.topics.map((t) => (t.name === topic ? { ...t, status } : t)) } : x)) }));
      return ok(undefined);
    },
    addGoal(input) {
      const r = requireUser(["tutor", "parent", "student"]);
      if (!r.ok) return r;
      const tutorId = r.data.role === "tutor" ? r.data.tutorId : input.tutorId;
      if (!tutorId) return fail("Choose a tutor for this goal.");
      if (r.data.role === "tutor" ? !tutorTeachesLearner(tutorId, input.learnerId) : !learnerIdsFor(r.data).includes(input.learnerId)) return fail("You can't add goals for this learner.");
      if (r.data.role !== "tutor" && !resolveTutor(get(), tutorId)) return fail("Choose one of your tutors.");
      if (!input.title.trim()) return fail("Give the goal a title.");
      const goalText = [input.title, ...(input.topics ?? []).map((t) => t.name)];
      const found = contactIn(...goalText);
      if (found.found) {
        flagContact(r.data, { channel: "lesson", source: "text", contextId: input.learnerId, kinds: found.kinds, excerpt: redactedExcerpt(goalText.join("\n"), found.matches) });
        return fail(blockedMessage(found.kinds, "note"), "contact_blocked");
      }
      const goal: LearningGoal = { ...input, title: input.title.trim(), id: uid("gol"), tutorId, createdAt: nowIso() };
      set((s) => ({ goals: [goal, ...s.goals] }));
      return ok(goal);
    },

    /* ─── Tutor profile & business ─────────────────────────── */
    updateTutorProfile(patch) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      const before = resolveTutor(get(), r.data.tutorId);
      if (patch.currency !== undefined && !isCurrency(patch.currency)) return fail("Choose a currency.");
      const nextCurrency = asCurrency(patch.currency ?? before?.currency);
      // Changing the currency means entering the hourly rate in it too (₹45 isn't $45).
      if (patch.currency !== undefined && patch.currency !== before?.currency && patch.hourlyRateCents === undefined) return fail("Enter your hourly rate in the new currency too.");
      if (patch.hourlyRateCents !== undefined) {
        const err = rateProblem(patch.hourlyRateCents, nextCurrency);
        if (err) return fail(err);
      }
      if (patch.bio !== undefined && patch.bio.trim().length < 80) return fail("Your bio should be at least 80 characters.");
      if (patch.introVideoUrl && !parseIntroVideo(patch.introVideoUrl)) return fail("Use a YouTube or Vimeo link, a direct MP4 link, or upload a video file.");
      if (patch.experienceYears !== undefined && (!Number.isInteger(patch.experienceYears) || patch.experienceYears < 0 || patch.experienceYears > 60)) return fail("Years of experience must be between 0 and 60.");
      if (patch.subjects !== undefined && (patch.subjects.length < 1 || patch.subjects.length > 10)) return fail("Choose 1 to 10 subjects.");
      if (patch.modes !== undefined && !patch.modes.length) return fail("Choose online, in person, or both.");
      const maxYear = new Date().getFullYear() + 6;
      const badYear = (y: number) => !Number.isInteger(y) || y < 1950 || y > maxYear;
      if (patch.education && (patch.education.length > 6 || patch.education.some((e) => e.degree.trim().length < 2 || e.field.trim().length < 2 || e.institution.trim().length < 2 || badYear(e.year))))
        return fail("Check your education entries: each needs a degree, field, school and year.");
      if (patch.certifications && (patch.certifications.length > 6 || patch.certifications.some((c) => c.name.trim().length < 2 || c.issuer.trim().length < 2 || badYear(c.year))))
        return fail("Check your certifications: each needs a name, issuer and year.");
      // A verified entry stays verified only while it is unchanged; new or edited entries start unverified.
      const current = resolveTutor(get(), r.data.tutorId)!;
      const keepVerified = <T extends { verified: boolean }>(list: T[], before: T[], same: (a: T, b: T) => boolean) =>
        list.map((x) => ({ ...x, verified: before.some((b) => b.verified && same(b, x)) }));
      const clean: Partial<Tutor> = {
        ...definedOnly(patch),
        ...(patch.bio ? { bio: maskContactInfo(patch.bio).text } : {}),
        ...(patch.approach ? { approach: maskContactInfo(patch.approach).text } : {}),
        ...(patch.headline ? { headline: maskContactInfo(patch.headline.trim()).text } : {}),
        ...(patch.introVideoUrl ? { introVideoUrl: patch.introVideoUrl.trim() } : {}),
        ...("photoUrl" in patch && !patch.photoUrl ? { photoUrl: "" } : {}),
        ...("introVideoUrl" in patch && !patch.introVideoUrl ? { introVideoUrl: "" } : {}),
        ...(patch.education
          ? { education: keepVerified(patch.education.map((e) => ({ ...e, degree: maskContactInfo(e.degree).text, field: maskContactInfo(e.field).text, institution: maskContactInfo(e.institution).text })), current.education, (a, b) => a.degree === b.degree && a.field === b.field && a.institution === b.institution && a.year === b.year) }
          : {}),
        ...(patch.certifications ? { certifications: keepVerified(patch.certifications.map((c) => ({ ...c, name: maskContactInfo(c.name).text, issuer: maskContactInfo(c.issuer).text })), current.certifications, (a, b) => a.name === b.name && a.issuer === b.issuer && a.year === b.year) } : {}),
      };
      // A new currency: the trial price keeps its proportion to the hourly rate ($10 of $40 → ₹200 of ₹800).
      if (before && nextCurrency !== asCurrency(before.currency) && before.trial.priceCents > 0 && before.hourlyRateCents > 0) {
        const price = Math.round((before.trial.priceCents / before.hourlyRateCents) * (patch.hourlyRateCents ?? 0) / 100) * 100;
        clean.trial = { ...before.trial, priceCents: Math.min(trialPriceMax(nextCurrency), price) };
      }
      patchTutor(r.data.tutorId, clean);
      return ok(undefined);
    },
    setAvailability(windows) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      if (windows.some((w) => w.start >= w.end)) return fail("Each window must end after it starts.");
      for (const d of [0, 1, 2, 3, 4, 5, 6]) {
        const day = windows.filter((w) => w.day === d).sort((a, b) => a.start.localeCompare(b.start));
        for (let i = 1; i < day.length; i++) if (day[i].start < day[i - 1].end) return fail("Availability windows on the same day can't overlap.");
      }
      patchTutor(r.data.tutorId, { availability: windows });
      return ok(undefined);
    },
    setExceptions(exceptions) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      patchTutor(r.data.tutorId, { exceptions });
      return ok(undefined);
    },
    setBookingRules(rules) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      const current = resolveTutor(get(), r.data.tutorId)!.rules;
      const next = { ...current, ...definedOnly(rules) };
      if (next.minNoticeHours < 1 || next.minNoticeHours > 168) return fail("Minimum notice must be between 1 and 168 hours.");
      if (next.maxAdvanceDays < 7 || next.maxAdvanceDays > 180) return fail("Advance booking window must be 7–180 days.");
      if (next.bufferMinutes < 0 || next.bufferMinutes > 60) return fail("Buffer must be 0–60 minutes.");
      if (!next.sessionLengths.length) return fail("Offer at least one session length.");
      if (rules.requiresApproval === false && !flag("instant_booking")) return fail("Instant booking is currently disabled by the platform.");
      patchTutor(r.data.tutorId, { rules: next });
      return ok(undefined);
    },
    setTrial(trial) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      const next = { ...resolveTutor(get(), r.data.tutorId)!.trial, ...definedOnly(trial) };
      const trialCurrency = asCurrency(resolveTutor(get(), r.data.tutorId)!.currency);
      const trialMax = trialPriceMax(trialCurrency);
      if (next.priceCents < 0 || next.priceCents > trialMax || !Number.isInteger(next.priceCents)) return fail(`Trial price must be between ${formatMoney(0, trialCurrency)} and ${formatMoney(trialMax, trialCurrency)}.`);
      if (![15, 20, 25, 30, 45, 60].includes(next.durationMin)) return fail("Choose a trial length between 15 and 60 minutes.");
      patchTutor(r.data.tutorId, { trial: next });
      return ok(undefined);
    },
    saveOnboarding(step, data) {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const prev = get().onboarding[r.data.id];
      set((s) => ({ onboarding: { ...s.onboarding, [r.data.id]: { step: Math.max(step, prev?.step ?? 0), data: withoutNulls({ ...prev?.data, ...data }), updatedAt: nowIso(), submittedAt: prev?.submittedAt } } }));
      return ok(undefined);
    },
    submitOnboarding() {
      const r = requireUser(["tutor"]);
      if (!r.ok) return r;
      const draft = get().onboarding[r.data.id];
      if (!draft) return fail("Complete the onboarding steps first.");
      const d = draft.data as Record<string, never>;
      const tutorCountry = isCountryCode(String(d.country ?? "")) ? String(d.country) : (r.data.country ?? "US");
      const needed: Record<string, string> = { headline: "your headline", bio: "about you", subjects: "your subjects", hourlyRate: "your hourly rate", modes: "how you teach" };
      // Some countries have no postal codes (the UAE, Qatar…).
      if (postalRequired(tutorCountry)) needed.zip = postalLabel(tutorCountry);
      const need = Object.keys(needed).filter((k) => !d[k] || (Array.isArray(d[k]) && !(d[k] as unknown[]).length));
      if (need.length) return fail(`Please fill in: ${need.map((k) => needed[k]).join(", ")}.`);
      const hourlyRateCents = Math.round(Number(d.hourlyRate) * 100);
      // A new tutor charges in their country's currency (₹ in India, $ in the US…).
      const tutorCurrency = currencyForCountry(tutorCountry);
      const rateErr = rateProblem(hourlyRateCents, tutorCurrency);
      if (rateErr) return fail(rateErr);
      // Tutors who already have a profile keep it — onboarding never creates a duplicate.
      if (r.data.tutorId && resolveTutor(get(), r.data.tutorId)) return ok(resolveTutor(get(), r.data.tutorId)!);
      const id = r.data.tutorId ?? uid("tut");
      const str = (v: unknown, max = 4000) => (typeof v === "string" ? v : "").slice(0, max);
      if (d.zip && !isPostalCode(String(d.zip), tutorCountry)) return fail(postalError(tutorCountry));
      const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : []);
      const tutor: Tutor = {
        id, slug: `${r.data.firstName}-${r.data.lastName}-${id.slice(-4)}`.toLowerCase().replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-"), firstName: r.data.firstName, lastName: r.data.lastName,
        headline: maskContactInfo(str(d.headline, 120)).text, bio: maskContactInfo(str(d.bio)).text, approach: maskContactInfo(str(d.approach)).text,
        subjects: strs(d.subjects), specialties: strs(d.specialties), levels: (strs(d.levels).length ? strs(d.levels) : ["high"]) as Tutor["levels"],
        category: (str(d.category) || "subject_expert") as Tutor["category"], learningSupport: strs(d.learningSupport),
        country: tutorCountry, city: str(d.city ?? r.data.city, 60), state: str(d.state ?? r.data.state, 60), zip: str(d.zip, 10).trim(),
        // Offline geocoding from a US ZIP / city (unknown US ZIPs fall back to the US centroid). Places outside the US
        // aren't on the map yet (0, 0), so distance isn't scored for them.
        ...(() => {
          if (tutorCountry !== "US") return { lat: 0, lng: 0 };
          const p = resolveLocation(String(d.zip)) ?? resolveLocation(`${d.city ?? ""}, ${d.state ?? ""}`);
          return p ? { lat: p.lat, lng: p.lng } : { lat: 39.83, lng: -98.58 };
        })(),
        serviceRadiusMiles: Math.min(100, Math.max(0, Math.round(Number(d.serviceRadiusMiles ?? 10) * 100) / 100 || 10)), timezone: r.data.timezone, modes: strs(d.modes) as TeachingMode[],
        currency: tutorCurrency,
        hourlyRateCents,
        trial: { enabled: Boolean(d.trialEnabled ?? true), priceCents: Math.min(trialPriceMax(tutorCurrency), Math.max(0, Math.round(Number(d.trialPrice ?? 0) * 100) || 0)), durationMin: [15, 20, 25, 30, 45, 60].includes(Number(d.trialDuration)) ? Number(d.trialDuration) : 30 },
        rules: { minNoticeHours: 12, maxAdvanceDays: 45, bufferMinutes: 15, sessionLengths: [60], requiresApproval: true },
        experienceYears: Math.min(60, Math.max(0, Math.round(Number(d.experienceYears ?? 0)) || 0)),
        education: (Array.isArray(d.education) ? (d.education as unknown as Tutor["education"]) : []).slice(0, 6).map((e) => ({ degree: maskContactInfo(str(e.degree, 80)).text, field: maskContactInfo(str(e.field, 80)).text, institution: maskContactInfo(str(e.institution, 120)).text, year: Number(e.year) || 0, verified: false })),
        certifications: (Array.isArray(d.certifications) ? (d.certifications as unknown as Tutor["certifications"]) : []).slice(0, 6).map((c) => ({ name: maskContactInfo(str(c.name, 120)).text, issuer: maskContactInfo(str(c.issuer, 120)).text, year: Number(c.year) || 0, verified: false })),
        languages: strs(d.languages).length ? strs(d.languages) : ["English"],
        verification: { identity: d.idDocument ? "submitted" : "not_started", education: "not_started", certification: "not_started" },
        rating: null, reviewCount: 0, lessonsCompleted: 0, responseTimeHours: null,
        availability: (Array.isArray(d.availability) ? (d.availability as unknown as WeeklyWindow[]) : []).filter((w) => w && [0, 1, 2, 3, 4, 5, 6].includes(w.day) && /^\d\d:\d\d$/.test(w.start) && /^\d\d:\d\d$/.test(w.end) && w.start < w.end),
        exceptions: [], featured: false, joinedAt: nowIso(), tone: 2,
        // The server stores an uploaded photo first, so this is normally its address on this site (/media/tutors/…).
        ...(typeof d.photoDataUrl === "string" && /^(data:image\/|https?:\/\/|\/media\/tutors\/)/.test(String(d.photoDataUrl)) ? { photoUrl: String(d.photoDataUrl) } : {}),
        ...(typeof d.introVideoUrl === "string" && parseIntroVideo(d.introVideoUrl) ? { introVideoUrl: String(d.introVideoUrl).trim() } : {}),
      };
      if (!tutor.modes.length || tutor.modes.some((m) => m !== "online" && m !== "in_person")) return fail("Choose online, in person, or both.");
      const idCheckId = uid("vr");
      const idDocument = d.idDocument ? { name: str(d.idDocument, 200), sizeKb: Number(d.idDocumentSizeKb ?? 0) || 1, ...(typeof d.idDocumentPath === "string" ? { path: String(d.idDocumentPath) } : {}) } : null;
      set((s) => ({
        registeredTutors: [...s.registeredTutors, tutor],
        users: s.users.map((u) => (u.id === r.data.id ? { ...u, tutorId: id } : u)),
        onboarding: { ...s.onboarding, [r.data.id]: { ...draft, submittedAt: nowIso() } },
        leadTransactions: [{ id: uid("lt"), tutorId: id, delta: starterPlan(s.pricing).monthlyLeadCredits, reason: `${starterPlan(s.pricing).name} plan — monthly credits`, createdAt: nowIso() }, ...s.leadTransactions],
        verificationRequests: idDocument ? [{ id: idCheckId, tutorId: id, kind: "identity", status: "submitted", documents: [idDocument], submittedAt: nowIso() }, ...s.verificationRequests] : s.verificationRequests,
      }));
      notifyStaff("users.read", { title: "New tutor profile", body: `${tutor.firstName} ${tutor.lastName.charAt(0)}. finished setting up their tutor profile.`, href: `/admin/tutors?id=${id}` });
      if (idDocument) notifyStaff("tutors.verify", { title: "New ID to check", body: `${tutor.firstName} ${tutor.lastName.charAt(0)}. sent an identity document.`, href: `/admin/verification?id=${idCheckId}` });
      return ok(tutor);
    },
    submitVerification(kind, documents) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      if (!documents.length) return fail("Upload at least one document.");
      if (documents.length > 10) return fail("Upload up to 10 documents.");
      if (documents.some((d) => d.sizeKb > 15_360)) return fail("Each document must be 15 MB or smaller.");
      if (documents.some((d) => !/\.(pdf|png|jpe?g|heic)$/i.test(d.name))) return fail("Upload PDF or image files only.");
      const tutorId = r.data.tutorId;
      const t = resolveTutor(get(), tutorId)!;
      const open = get().verificationRequests.some((x) => x.tutorId === tutorId && x.kind === kind && (x.status === "submitted" || x.status === "under_review"));
      // A degree or certificate added after the check was approved can be sent for review; the badge stays meanwhile.
      const entries = kind === "education" ? t.education : kind === "certification" ? t.certifications : [];
      const more = t.verification[kind] === "verified" && entries.some((e) => !e.verified);
      if (open || (["submitted", "under_review", "verified"].includes(t.verification[kind]) && !more)) return fail("This check is already in progress or complete.");
      const req: VerificationRequest = { id: uid("vr"), tutorId, kind, status: "submitted", documents, submittedAt: nowIso() };
      set((s) => ({ verificationRequests: [req, ...s.verificationRequests] }));
      if (!more) patchTutor(tutorId, { verification: { ...t.verification, [kind]: "submitted" } });
      notifyStaff("tutors.verify", { title: `New ${kind} check`, body: `${t.firstName} ${t.lastName.charAt(0)}. sent ${documents.length} document${documents.length === 1 ? "" : "s"}.`, href: `/admin/verification?id=${req.id}` });
      return ok(req);
    },
    buyCredits(packId) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      if (!flag("lead_credits")) return fail("Lead credits are currently disabled.");
      const pack = get().pricing.packs.find((p) => p.id === packId && !p.hidden);
      if (!pack) return fail("Choose a credit pack.");
      if (!env.paymentsEnabled) return fail("Buying credits needs card payments, which aren't switched on yet.");
      const price = packPrice(get().pricing, pack.id, resolveTutor(get(), r.data.tutorId)?.currency);
      if (price.amount <= 0) return fail("This pack has no price yet. Choose another pack.");
      const paid = onlinePayment(price.amount, price.currency);
      if (!paid.ok) return paid;
      const p = paid.data!;
      const tx: LeadTransaction = { id: uid("lt"), tutorId: r.data.tutorId, delta: pack.credits, reason: `Purchased ${pack.credits} credits`, createdAt: nowIso() };
      set((s) => ({ leadTransactions: [tx, ...s.leadTransactions] }));
      addPayment({ userId: r.data.id, kind: "lead_credits", amountCents: price.amount, currency: price.currency, status: "succeeded", description: `${pack.credits} lead credits`, method: p.method, provider: p.provider, providerPaymentId: p.paymentId, providerOrderId: p.orderId });
      notify(r.data.id, { type: "payment", title: `Receipt: ${pack.credits} lead credits`, body: `You paid ${formatMoney(price.amount, price.currency)} with ${p.method}. The credits are ready to use on job applications.`, href: "/dashboard/credits" });
      return ok(tx);
    },
    changePlan(plan) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      const tutorId = r.data.tutorId;
      const current = get().subscriptions[tutorId];
      const p = findPlan(get().pricing, plan);
      // A plan that's no longer offered can only be renewed by tutors already on it.
      if (!p || (p.hidden && current?.plan !== plan)) return fail("Choose a plan.");
      const price = planPrice(get().pricing, p.id, resolveTutor(get(), tutorId)?.currency);
      if (price.amount > 0 && !env.paymentsEnabled) return fail("Paid plans need card payments, which aren't switched on yet.");
      const paid = onlinePayment(price.amount, price.currency);
      if (!paid.ok) return paid;
      // A month at a time: renewing the same plan early adds the month after the time already paid for.
      const paidUntil = current?.plan === plan && current.renewsAt ? Math.max(Date.now(), new Date(current.renewsAt).getTime()) : Date.now();
      set((s) => ({ subscriptions: { ...s.subscriptions, [tutorId]: { plan, status: "active", renewsAt: new Date(paidUntil + 30 * 86_400_000).toISOString() } } }));
      if (price.amount > 0) {
        const pay = paid.data!;
        addPayment({ userId: r.data.id, kind: "subscription", amountCents: price.amount, currency: price.currency, status: "succeeded", description: `${p.name} plan — one month`, method: pay.method, provider: pay.provider, providerPaymentId: pay.paymentId, providerOrderId: pay.orderId });
        set((s) => ({ leadTransactions: [{ id: uid("lt"), tutorId, delta: p.monthlyLeadCredits, reason: `${p.name} plan — monthly credits`, createdAt: nowIso() }, ...s.leadTransactions] }));
        const until = formatDate(new Date(paidUntil + 30 * 86_400_000).toISOString(), r.data.timezone);
        notify(r.data.id, { type: "payment", title: `Receipt: ${p.name} plan, one month`, body: `You paid ${formatMoney(price.amount, price.currency)} with ${pay.method}. Your plan runs until ${until} and includes ${p.monthlyLeadCredits} lead credits. It doesn't renew by itself.`, href: "/dashboard/subscription" });
      }
      return ok(undefined);
    },

    /* ─── Payouts (sent by hand, recorded by staff) ────────── */
    savePayoutAccount(input) {
      const r = requireUser(["tutor"]);
      if (!r.ok || !r.data.tutorId) return r.ok ? fail("Tutor profile not found.") : r;
      const tutorId = r.data.tutorId;
      const accountHolder = input.accountHolder.trim().replace(/\s+/g, " ");
      if (accountHolder.length < 2 || accountHolder.length > 100) return fail("Enter the name on the account.");
      const base = { tutorId, method: input.method, accountHolder, updatedAt: nowIso() };
      let account: PayoutAccount;
      if (input.method === "upi") {
        const upiId = (input.upiId ?? "").trim().toLowerCase();
        if (!UPI_ID.test(upiId)) return fail("Enter a UPI ID like yourname@okhdfcbank.");
        account = { ...base, upiId };
      } else if (input.method === "bank") {
        const accountNumber = (input.accountNumber ?? "").replace(/[\s-]/g, "");
        const ifsc = (input.ifsc ?? "").trim().toUpperCase();
        if (!/^\d{9,18}$/.test(accountNumber)) return fail("Enter the bank account number (9 to 18 digits).");
        if (!IFSC.test(ifsc)) return fail("Enter the IFSC code: 11 characters, like HDFC0001234.");
        const bankName = (input.bankName ?? "").trim().slice(0, 100);
        account = { ...base, accountNumber, ifsc, ...(bankName ? { bankName } : {}) };
      } else if (input.method === "other") {
        const details = (input.details ?? "").trim();
        if (details.length < 5 || details.length > 500) return fail("Explain how to pay you, for example your PayPal email, or your IBAN and SWIFT code.");
        account = { ...base, details };
      } else {
        return fail("Choose how you want to be paid.");
      }
      const changed = get().payoutAccounts.some((a) => a.tutorId === tutorId);
      set((s) => ({ payoutAccounts: [...s.payoutAccounts.filter((a) => a.tutorId !== tutorId), account] }));
      // A security notice (always emailed): changing payout details is how a stolen account would redirect money.
      if (changed) notify(r.data.id, { type: "security", title: "Your payout details were changed", body: `Payouts now go to ${payoutTarget(account)}. If this wasn't you, change your password and contact support right away.`, href: "/dashboard/earnings" });
      return ok(account);
    },
    recordPayout(input) {
      const r = requireStaff(["admin", "support"], "payments.refund", "You don't have permission to record payouts.");
      if (!r.ok) return r;
      const tutor = resolveTutor(get(), input.tutorId);
      const to = tutorUserId(input.tutorId);
      if (!tutor || !to) return fail("Tutor not found.");
      if (!isCurrency(input.currency)) return fail("Choose the currency.");
      const currency = input.currency;
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) return fail("Enter the amount you sent.");
      const owed = payoutBalances(input.tutorId, get().bookings, get().payments, get().payouts, Date.now(), get().policy).find((x) => x.currency === currency);
      const available = Math.max(0, owed?.available ?? 0);
      if (input.amountCents > available) {
        return fail(available > 0 ? `That's more than this tutor is owed for cleared lessons: at most ${formatMoney(available, currency)}.` : `Nothing is owed to this tutor in ${currency} for cleared lessons right now.`);
      }
      if (input.method !== "upi" && input.method !== "bank" && input.method !== "other") return fail("Choose how you sent it.");
      const reference = input.reference.trim();
      if (reference.length < 4 || reference.length > 100) return fail("Enter the payment reference (the UPI or bank transaction ID).");
      const sent = /^\d{4}-\d{2}-\d{2}$/.test(input.sentOn) ? Date.parse(`${input.sentOn}T00:00:00Z`) : NaN;
      if (Number.isNaN(sent) || sent > Date.now() + DAY_MS || sent < Date.now() - 366 * DAY_MS) return fail("Enter the day you sent it (not in the future).");
      const note = (input.note ?? "").trim().slice(0, 500);
      const payout: Payout = {
        id: uid("po"), tutorId: input.tutorId, amountCents: input.amountCents, currency, status: "paid", arrivalDate: input.sentOn, createdAt: nowIso(),
        method: input.method, reference, ...(note ? { note } : {}), recordedBy: r.data.id,
      };
      set((s) => ({ payouts: [payout, ...s.payouts] }));
      audit("payout.record", "payout", payout.id, { tutorId: input.tutorId, amountCents: input.amountCents, currency, method: input.method });
      notify(to, {
        type: "payout",
        title: `Payout sent: ${formatMoney(input.amountCents, currency)}`,
        body: `Sent by ${PAYOUT_METHOD_LABEL[input.method]} on ${formatDate(`${input.sentOn}T12:00:00Z`, "UTC")}. Reference: ${reference}. It can take up to a day to reach your account.`,
        href: "/dashboard/earnings",
      });
      return ok(payout);
    },
    markPayoutFailed(id, reason) {
      const r = requireStaff(["admin", "support"], "payments.refund", "You don't have permission to change payouts.");
      if (!r.ok) return r;
      const p = get().payouts.find((x) => x.id === id);
      if (!p) return fail("Payout not found.");
      if (p.status === "failed") return fail("This payout is already marked as not received.");
      const why = reason.trim().slice(0, 500);
      if (why.length < 5) return fail("Say what happened (5+ characters).");
      set((s) => ({ payouts: s.payouts.map((x) => (x.id === id ? { ...x, status: "failed" as const, failureReason: why } : x)) }));
      audit("payout.failed", "payout", id, { tutorId: p.tutorId, amountCents: p.amountCents, currency: p.currency });
      notify(tutorUserId(p.tutorId), {
        type: "payout",
        title: `A payout didn't reach you: ${formatMoney(p.amountCents, asCurrency(p.currency))}`,
        body: `${why} The amount is owed to you again. Check your payout details under Earnings.`,
        href: "/dashboard/earnings",
      });
      return ok(undefined);
    },

    /* ─── Disputes ─────────────────────────────────────────── */
    openDispute(bookingId, reason, details, evidence) {
      const r = requireUser();
      if (!r.ok) return r;
      const b = get().bookings.find((x) => x.id === bookingId);
      if (!b) return fail("Booking not found.");
      const actor = actorFor(r.data, b);
      if (actor !== "booker" && actor !== "tutor") return fail("Only the people in this lesson can open a dispute.");
      if (b.status === "no_show_tutor" && get().disputes.some((d) => d.bookingId === bookingId && d.resolution)) return fail("Our team has already checked this report. Write to us from the Contact page if something was missed.");
      if (details.trim().length < 30) return fail("Describe what happened in at least 30 characters.");
      if (details.trim().length > 4000) return fail("Keep the description under 4,000 characters.");
      const check = canTransition(b, "disputed", actor, Date.now(), get().policy);
      if (!check.ok) return fail(check.reason);
      return fileDispute(r.data, b, reason, details.trim(), evidence);
    },
    addDisputeNote(id, body) {
      const r = requireStaff(["admin", "support"], "disputes.manage", "You don't have permission to manage disputes.");
      if (!r.ok) return r;
      if (!body.trim()) return fail("Write a note.");
      if (!get().disputes.some((d) => d.id === id)) return fail("Dispute not found.");
      set((s) => ({ disputes: s.disputes.map((d) => (d.id === id ? { ...d, adminNotes: [...d.adminNotes, { by: r.data.id, body: body.trim(), at: nowIso() }], updatedAt: nowIso() } : d)) }));
      audit("dispute.note", "dispute", id);
      return ok(undefined);
    },
    setDisputeStatus(id, status) {
      const r = requireStaff(["admin", "support"], "disputes.manage", "You don't have permission to manage disputes.");
      if (!r.ok) return r;
      if (status === "resolved" || status === "rejected") return fail("Use Resolve to record a decision.");
      const d = get().disputes.find((x) => x.id === id);
      if (!d) return fail("Dispute not found.");
      if (["resolved", "rejected"].includes(d.status)) return fail("This dispute is closed. Its decision can't be reopened here.");
      set((s) => ({ disputes: s.disputes.map((x) => (x.id === id ? { ...x, status, updatedAt: nowIso() } : x)) }));
      audit("dispute.status", "dispute", id, { status });
      return ok(undefined);
    },
    resolveDispute(id, outcome, amountCents, note) {
      const r = requireStaff(["admin", "support"], "disputes.manage", "You don't have permission to manage disputes.");
      if (!r.ok) return r;
      const d = get().disputes.find((x) => x.id === id);
      if (!d || ["resolved", "rejected"].includes(d.status)) return fail("This dispute is already closed.");
      const b = get().bookings.find((x) => x.id === d.bookingId)!;
      const left = refundableCents(b);
      if (outcome !== "no_refund" && outcome !== "credit" && !hasPermission(r.data, "payments.refund")) return fail("Refunds require the payments.refund permission.");
      const disputeCurrency = asCurrency(b.currency);
      const noShowCredit = fromDollarSetting(termsOf(b, get().policy).tutorNoShowCreditCents, disputeCurrency);
      const max = outcome === "credit" ? Math.max(b.priceCents - b.discountCents, noShowCredit) : left;
      if (!Number.isInteger(amountCents) || amountCents < 0 || (outcome !== "full_refund" && amountCents > max)) return fail(`${outcome === "credit" ? "Credit" : "Refund"} must be between ${formatMoney(0, disputeCurrency)} and ${formatMoney(max, disputeCurrency)}${outcome === "partial_refund" && left < b.priceCents - b.discountCents ? " (the rest was already refunded)" : ""}.`);
      if (outcome === "partial_refund" && amountCents === 0) return fail("Enter the amount to refund.");
      if (note.trim().length < 10) return fail("Explain the decision (10+ characters).");
      const amount = outcome === "full_refund" ? left : amountCents;
      // The family's "my tutor didn't show" report, found to be right.
      const noShowConfirmed = outcome === "full_refund" && d.reason === "tutor_no_show" && d.openedBy === b.bookerId;
      set((s) => ({ disputes: s.disputes.map((x) => (x.id === id ? { ...x, status: outcome === "no_refund" ? "rejected" : "resolved", resolution: { outcome, amountCents: amount, note: note.trim() }, updatedAt: nowIso() } : x)) }));
      if (b.status === "disputed") {
        // Part of the money back: the lesson still counts, and the tutor is owed the rest. A report that isn't
        // upheld puts a no-show back as it was.
        const before = [...b.history].reverse().find((e) => e.to === "disputed")?.from;
        const to: BookingStatus = noShowConfirmed ? "no_show_tutor" : outcome === "full_refund" ? "refunded" : outcome === "no_refund" && (before === "no_show_student" || before === "no_show_tutor") ? before : "completed";
        const paymentStatus = amount > 0 && outcome !== "credit" ? (amount >= left ? ("refunded" as const) : ("partially_refunded" as const)) : b.paymentStatus;
        patchBooking(b.id, { status: to, paymentStatus, history: [...b.history, { at: nowIso(), by: r.data.id, from: "disputed", to, note: `Dispute ${outcome.replace("_", " ")}` }] });
      }
      if ((outcome === "full_refund" || outcome === "partial_refund") && amount > 0) {
        const description = `Dispute refund (${outcome.replace("_", " ")})`;
        if (!refundOnline(b, amount, description)) {
          addPayment({ bookingId: b.id, userId: b.bookerId, kind: "booking", amountCents: -amount, currency: disputeCurrency, status: "refunded", description, method: paidFromWallet(b.id) ? PAY_METHOD_LABEL.wallet : "Original payment method" });
          refundToWallet(b.id, b.bookerId, amount, description);
        }
      }
      if (outcome === "credit" && amount > 0) addWalletTx({ userId: b.bookerId, deltaCents: amount, currency: disputeCurrency, kind: "credit", description: "Platform credit — dispute decision", bookingId: b.id });
      if (noShowConfirmed && noShowCredit > 0) {
        addWalletTx({ userId: b.bookerId, deltaCents: noShowCredit, currency: disputeCurrency, kind: "credit", description: "Platform credit — tutor didn't show", bookingId: b.id });
        notify(b.bookerId, { type: "refund", title: "We're sorry your tutor didn't show", body: `${formatMoney(noShowCredit, disputeCurrency)} platform credit has been added to your account.`, href: `/dashboard/bookings/${b.id}` });
      }
      audit("dispute.resolve", "dispute", id, { outcome, amountCents: amount });
      notify(b.bookerId, { type: "refund", title: "Dispute resolved", body: outcome === "no_refund" ? "No refund was issued. See details in your booking." : outcome === "credit" ? `${formatMoney(amount, disputeCurrency)} platform credit added to your Study Credits.` : `${formatMoney(amount, disputeCurrency)} refund issued.`, href: `/dashboard/bookings/${b.id}` });
      notify(tutorUserId(b.tutorId), { type: "booking_cancelled", title: "Dispute resolved", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(tutorUserId(b.tutorId)))}`, href: `/dashboard/bookings/${b.id}` });
      return ok(undefined);
    },

    /* ─── Admin ────────────────────────────────────────────── */
    reviewVerification(id, decision, note) {
      const r = requireStaff(["admin", "support"], "tutors.verify", "You don't have permission to review verification.");
      if (!r.ok) return r;
      const vr = get().verificationRequests.find((x) => x.id === id);
      if (!vr) return fail("Request not found.");
      if (decision === "rejected" && (!note || note.trim().length < 10)) return fail("Explain why the documents were rejected so the tutor can fix it.");
      const t = resolveTutor(get(), vr.tutorId);
      if (!t) return fail("This tutor no longer exists.");
      const withdraw = vr.status === "verified" && decision === "rejected";
      if (!["submitted", "under_review"].includes(vr.status) && !withdraw) return fail("This request is already decided.");
      set((s) => ({
        verificationRequests: s.verificationRequests.map((x) => (x.id === id ? { ...x, status: decision, reviewedBy: r.data.id, reviewedAt: nowIso(), note, ...(withdraw ? { expiresAt: undefined } : {}), ...(decision === "verified" ? { expiresAt: new Date(Date.now() + 730 * 86_400_000).toISOString() } : {}) } : x)),
      }));
      // Extra documents for a check that's already verified: a "no" to them doesn't take the badge away.
      const extra = t.verification[vr.kind] === "verified" && !withdraw;
      const marked = <T extends { verified: boolean }>(list: T[]) => (decision === "verified" ? list.map((x) => ({ ...x, verified: true })) : withdraw ? list.map((x) => ({ ...x, verified: false })) : list);
      patchTutor(vr.tutorId, {
        ...(extra && decision !== "verified" ? {} : { verification: { ...t.verification, [vr.kind]: decision } }),
        // The degrees or certificates on the profile were compared with the documents: they carry the result.
        ...(vr.kind === "education" ? { education: marked(t.education) } : vr.kind === "certification" ? { certifications: marked(t.certifications) } : {}),
      });
      audit(`verification.${decision === "verified" ? "approve" : withdraw ? "withdraw" : decision === "rejected" ? "reject" : "start_review"}`, "verification", id, { kind: vr.kind, tutor: vr.tutorId, ...(note ? { reason: note } : {}) });
      notify(tutorUserId(vr.tutorId), { type: "verification", ...verificationNotice(vr.kind, withdraw ? "withdrawn" : decision, note), href: "/dashboard/verification" });
      return ok(undefined);
    },
    expireVerification(id) {
      const vr = get().verificationRequests.find((x) => x.id === id);
      const t = vr && resolveTutor(get(), vr.tutorId);
      if (!vr || vr.status !== "verified" || !vr.expiresAt || new Date(vr.expiresAt).getTime() > Date.now()) return ok(undefined);
      set((s) => ({ verificationRequests: s.verificationRequests.map((x) => (x.id === id ? { ...x, status: "expired" } : x)) }));
      // A newer approval of the same check keeps the badge.
      if (!t || t.verification[vr.kind] !== "verified" || get().verificationRequests.some((x) => x.tutorId === vr.tutorId && x.kind === vr.kind && x.status === "verified")) return ok(undefined);
      patchTutor(vr.tutorId, { verification: { ...t.verification, [vr.kind]: "expired" } });
      notify(tutorUserId(vr.tutorId), { type: "verification", title: `Your ${vr.kind} check has expired`, body: "Send current documents to get the badge back.", href: "/dashboard/verification" });
      return ok(undefined);
    },
    grantMonthlyCredits(tutorId) {
      const t = resolveTutor(get(), tutorId);
      const account = get().users.find((u) => u.tutorId === tutorId);
      // Paid plans add their credits with each payment.
      if (!t || account?.status !== "active" || activePlanId(get().subscriptions[tutorId]) !== FREE_PLAN_ID) return ok(undefined);
      const last = get().leadTransactions.filter((x) => x.tutorId === tutorId && /monthly credits$/.test(x.reason)).reduce((m, x) => Math.max(m, new Date(x.createdAt).getTime()), 0);
      if (Date.now() - last < 30 * 86_400_000) return ok(undefined);
      const plan = starterPlan(get().pricing);
      if (plan.monthlyLeadCredits <= 0) return ok(undefined);
      set((s) => ({ leadTransactions: [{ id: uid("lt"), tutorId, delta: plan.monthlyLeadCredits, reason: `${plan.name} plan — monthly credits`, createdAt: nowIso() }, ...s.leadTransactions] }));
      return ok(undefined);
    },
    setUserStatus(userId, status, reason) {
      const r = requireStaff(["admin", "support"], "users.write", "You don't have permission to change account status.");
      if (!r.ok) return r;
      if (userId === r.data.id) return fail("You can't change your own account status.");
      if (reason.trim().length < 5) return fail("Add a reason for the audit log.");
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      if ((target.role === "admin" || target.role === "support") && r.data.role !== "admin") return fail("Only an administrator can change a staff account.");
      set((s) => ({ users: s.users.map((u) => (u.id === userId ? { ...u, status } : u)) }));
      const closed = status === "suspended" ? closeForSuspended(target) : { lessons: 0, jobs: 0 };
      audit(`user.${status === "suspended" ? "suspend" : "reactivate"}`, "user", userId, { reason, ...(closed.lessons ? { lessonsCancelled: closed.lessons } : {}), ...(closed.jobs ? { jobsPaused: closed.jobs } : {}) });
      return ok(closed);
    },
    closeSuspendedAccount(userId) {
      const u = get().users.find((x) => x.id === userId);
      if (u?.status !== "suspended") return ok(0);
      const closed = closeForSuspended(u, 24 * 3_600_000);
      return ok(closed.lessons + closed.jobs);
    },
    setReportStatus(id, status) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate reports.");
      if (!r.ok) return r;
      const before = get().reports.find((x) => x.id === id);
      if (!before) return fail("Report not found.");
      // Accepting an appeal gives the account back; that needs the permission to change accounts.
      const account = before.reason === APPEAL_REASON && status === "actioned" ? get().users.find((u) => u.id === before.targetId) : undefined;
      if (account?.status === "suspended") {
        if (!hasPermission(r.data, "users.write")) return fail("Reactivating an account needs the users.write permission. Ask an administrator to decide this appeal.");
        if ((account.role === "admin" || account.role === "support") && r.data.role !== "admin") return fail("Only an administrator can change a staff account.");
        set((s) => ({ users: s.users.map((u) => (u.id === account.id ? { ...u, status: "active" as const } : u)) }));
        audit("user.reactivate", "user", account.id, { reason: `Appeal accepted (report ${id})` });
      }
      set((s) => ({ reports: s.reports.map((x) => (x.id === id ? { ...x, status } : x)) }));
      audit("report.status", "report", id, { status });
      // The person who reported hears the outcome, never details about the other person. Reports by the system,
      // or by a visitor who wasn't logged in (answered by email), have no account to tell.
      const closing = (status === "actioned" || status === "dismissed") && before.status !== status;
      if (closing && before.reporterId !== "system" && before.reporterId !== "guest") {
        const appeal = before.reason.startsWith("Appeal");
        notify(before.reporterId, {
          type: "security",
          title: appeal ? "Your appeal was reviewed" : "Update on your report",
          body: appeal
            ? status === "actioned" ? "We looked at your appeal and your account is active again. Please keep to our community rules." : "We looked at your appeal again, and the decision stays."
            : status === "actioned"
              ? "Thank you for telling us. We looked into it and took action. For privacy, we can't share details about another person's account."
              : "Thank you for telling us. We looked into it and didn't find a broken rule this time. If anything else happens, report it again.",
          href: "/trust-safety#report",
        });
      }
      return ok(undefined);
    },
    moderateReview(id, status) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate reviews.");
      if (!r.ok) return r;
      const rev = findReview(id);
      if (!rev) return fail("Review not found.");
      upsertReview({ ...rev, status });
      audit("review.moderate", "review", id, { status });
      return ok(undefined);
    },
    setFlag(key, patch) {
      const r = requireStaff(["admin"], "flags.manage", "You don't have permission to manage feature flags.");
      if (!r.ok) return r;
      if (patch.rolloutPercent !== undefined && (!Number.isInteger(patch.rolloutPercent) || patch.rolloutPercent < 0 || patch.rolloutPercent > 100)) return fail("Rollout must be 0–100%.");
      if (!get().flags.some((f) => f.key === key)) return fail("Flag not found.");
      set((s) => ({ flags: s.flags.map((f) => (f.key === key ? { ...f, ...definedOnly(patch) } : f)) }));
      audit("flag.update", "flag", key, patch as AuditLog["meta"]);
      return ok(undefined);
    },
    updatePolicy(patch) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change platform settings.");
      if (!r.ok) return r;
      if (Object.values(patch).some((v) => typeof v !== "number" || v < 0 || !Number.isFinite(v))) return fail("Enter non-negative numbers.");
      if ((patch.lateCancellationRefundPercent ?? 0) > 100 || (patch.studentNoShowRefundPercent ?? 0) > 100 || (patch.tutorNoShowRefundPercent ?? 0) > 100) return fail("Refund percentages can't exceed 100%.");
      // Lessons from before the policy was kept with each one: they stay under the policy that applied until now.
      const until = bookingTerms(get().policy);
      set((s) => ({ policy: { ...s.policy, ...definedOnly(patch) }, bookings: s.bookings.map((b) => (b.policySnapshot ? b : { ...b, policySnapshot: until })) }));
      audit("policy.update", "settings", "booking_policy", patch as AuditLog["meta"]);
      return ok(undefined);
    },
    setPlatformFee(bps) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change platform settings.");
      if (!r.ok) return r;
      if (!Number.isInteger(bps) || bps < 0 || bps > 3000) return fail("Platform fee must be between 0% and 30%.");
      // The platform fee is Starter's commission: the plan list shows the same number.
      set((s) => ({ platformFeeBps: bps, pricing: { ...s.pricing, plans: s.pricing.plans.map((p) => (p.id === FREE_PLAN_ID ? { ...p, commissionBps: bps } : p)) } }));
      audit("settings.platform_fee", "settings", "platform_fee", { bps });
      return ok(undefined);
    },
    savePlan(input) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change plans and prices.");
      if (!r.ok) return r;
      const pricing = get().pricing;
      const existing = input.id ? findPlan(pricing, input.id) : undefined;
      if (input.id && !existing) return fail("Plan not found.");
      const starter = existing?.id === FREE_PLAN_ID;
      const name = input.name.trim().replace(/\s+/g, " ");
      if (name.length < 2 || name.length > 40) return fail("Give the plan a name (2–40 characters).");
      if (pricing.plans.some((p) => p.id !== existing?.id && p.name.toLowerCase() === name.toLowerCase())) return fail("Another plan already has that name.");
      const description = input.description.trim();
      if (description.length > 200) return fail("Keep the description under 200 characters.");
      const features = input.features.map((f) => f.trim()).filter(Boolean);
      if (features.length > 8 || features.some((f) => f.length > 80)) return fail("Up to 8 features, each under 80 characters.");
      if (!Number.isInteger(input.commissionBps) || input.commissionBps < 0 || input.commissionBps > 3000) return fail("Commission must be between 0% and 30%.");
      if (!Number.isInteger(input.monthlyLeadCredits) || input.monthlyLeadCredits < 0 || input.monthlyLeadCredits > 1000) return fail("Monthly credits must be between 0 and 1,000.");
      const prices = { USD: input.prices?.USD, INR: input.prices?.INR };
      if (!starter) {
        if (!Number.isInteger(prices.USD) || prices.USD < 100 || prices.USD > 1_000_000) return fail("Set the US dollar price: $1 to $10,000 a month.");
        if (!Number.isInteger(prices.INR) || prices.INR < 100 || prices.INR > 10_000_000) return fail("Set the rupee price: ₹1 to ₹1,00,000 a month.");
      }
      if (starter && input.hidden) return fail("Starter is always offered: it's the plan every tutor starts on.");
      const id = existing?.id ?? uniqueSlug(slugify(name).slice(0, 36) || "plan", [...pricing.plans.map((p) => p.id), FREE_PLAN_ID]);
      const plan: Plan = {
        id, name, description, features, commissionBps: input.commissionBps, monthlyLeadCredits: input.monthlyLeadCredits,
        prices: starter ? { USD: 0, INR: 0 } : { USD: prices.USD, INR: prices.INR },
        ...(input.highlighted ? { highlighted: true } : {}),
        ...(input.hidden && !starter ? { hidden: true } : {}),
      };
      // One plan at most is shown as recommended.
      const unhighlight = (p: Plan): Plan => {
        if (!input.highlighted || p.id === id || !p.highlighted) return p;
        const { highlighted: _h, ...rest } = p;
        void _h;
        return rest;
      };
      set((s) => {
        const others = s.pricing.plans.map(unhighlight);
        const plans = existing ? others.map((p) => (p.id === id ? plan : p)) : [...others, plan];
        return { pricing: { ...s.pricing, plans }, ...(starter ? { platformFeeBps: plan.commissionBps } : {}) };
      });
      audit(existing ? "pricing.plan_update" : "pricing.plan_create", "plan", id, { name, commissionBps: plan.commissionBps, usd: plan.prices.USD, inr: plan.prices.INR, hidden: !!plan.hidden });
      return ok(plan);
    },
    deletePlan(id) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change plans and prices.");
      if (!r.ok) return r;
      if (id === FREE_PLAN_ID) return fail("Starter can't be removed: it's the plan every tutor starts on.");
      const plan = findPlan(get().pricing, id);
      if (!plan) return fail("Plan not found.");
      const on = Object.values(get().subscriptions).filter((s) => s.plan === id).length;
      if (on > 0) return fail(`${on} tutor${on === 1 ? " is" : "s are"} on ${plan.name}. Hide it instead: they keep it, and new tutors can't choose it.`);
      set((s) => ({ pricing: { ...s.pricing, plans: s.pricing.plans.filter((p) => p.id !== id) } }));
      audit("pricing.plan_delete", "plan", id, { name: plan.name });
      return ok(undefined);
    },
    movePlan(id, direction) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change plans and prices.");
      if (!r.ok) return r;
      const plans = [...get().pricing.plans];
      const i = plans.findIndex((p) => p.id === id);
      if (i < 0) return fail("Plan not found.");
      const j = i + direction;
      // Starter stays first.
      if (id === FREE_PLAN_ID || j < 1 || j >= plans.length) return ok(undefined);
      [plans[i], plans[j]] = [plans[j], plans[i]];
      set((s) => ({ pricing: { ...s.pricing, plans } }));
      audit("pricing.plan_move", "plan", id, { to: j });
      return ok(undefined);
    },
    saveCreditPack(input) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change plans and prices.");
      if (!r.ok) return r;
      const packs = get().pricing.packs;
      const existing = input.id ? packs.find((p) => p.id === input.id) : undefined;
      if (input.id && !existing) return fail("Credit pack not found.");
      if (!Number.isInteger(input.credits) || input.credits < 1 || input.credits > 1000) return fail("A pack has 1 to 1,000 credits.");
      const usd = input.prices?.USD, inr = input.prices?.INR;
      if (!Number.isInteger(usd) || usd < 100 || usd > 1_000_000) return fail("Set the US dollar price: $1 to $10,000.");
      if (!Number.isInteger(inr) || inr < 100 || inr > 10_000_000) return fail("Set the rupee price: ₹1 to ₹1,00,000.");
      const id = existing?.id ?? uniqueSlug(`pack_${input.credits}`, packs.map((p) => p.id));
      const pack: CreditPack = { id, credits: input.credits, prices: { USD: usd, INR: inr }, ...(input.hidden ? { hidden: true } : {}) };
      set((s) => {
        const list = existing ? s.pricing.packs.map((p) => (p.id === id ? pack : p)) : [...s.pricing.packs, pack];
        return { pricing: { ...s.pricing, packs: [...list].sort((a, b) => a.credits - b.credits) } };
      });
      audit(existing ? "pricing.pack_update" : "pricing.pack_create", "credit_pack", id, { credits: pack.credits, usd, inr, hidden: !!pack.hidden });
      return ok(pack);
    },
    deleteCreditPack(id) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change plans and prices.");
      if (!r.ok) return r;
      const pack = get().pricing.packs.find((p) => p.id === id);
      if (!pack) return fail("Credit pack not found.");
      // Credits already bought stay in tutors' balances; this only stops new purchases of the pack.
      set((s) => ({ pricing: { ...s.pricing, packs: s.pricing.packs.filter((p) => p.id !== id) } }));
      audit("pricing.pack_delete", "credit_pack", id, { credits: pack.credits });
      return ok(undefined);
    },
    saveSubjectArea(input) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const name = input.name.trim().replace(/\s+/g, " ");
      const description = input.description.trim();
      if (name.length < 2 || name.length > 60) return fail("Give the subject a name of 2–60 characters.");
      if (description.length > 200) return fail("Keep the description under 200 characters.");
      const { categories } = get().catalog;
      if (categories.some((c) => c.slug !== input.slug && c.name.toLowerCase() === name.toLowerCase())) return fail("A subject with that name already exists.");
      if (input.slug) {
        const existing = categories.find((c) => c.slug === input.slug);
        if (!existing) return fail("That subject no longer exists.");
        const updated: SubjectCategory = { ...existing, name, description, hidden: !!input.hidden };
        set((st) => ({ catalog: { ...st.catalog, categories: st.catalog.categories.map((c) => (c.slug === updated.slug ? updated : c)) } }));
        audit("catalog.area.update", "subject_area", updated.slug, { name, hidden: !!input.hidden });
        return ok(updated);
      }
      const slug = uniqueSlug(slugify(name), categories.map((c) => c.slug));
      if (!slug) return fail("Use letters or numbers in the name.");
      const created: SubjectCategory = { slug, name, description, hidden: !!input.hidden };
      set((st) => ({ catalog: { ...st.catalog, categories: [...st.catalog.categories, created] } }));
      audit("catalog.area.create", "subject_area", slug, { name });
      return ok(created);
    },
    deleteSubjectArea(slug) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const area = get().catalog.categories.find((c) => c.slug === slug);
      if (!area) return fail("That subject no longer exists.");
      const inside = get().catalog.subjects.filter((x) => x.category === slug).length;
      if (inside > 0) return fail(`Move or delete the ${inside} ${inside === 1 ? "sub-category" : "sub-categories"} in ${area.name} first, or hide it instead.`);
      set((st) => ({ catalog: { ...st.catalog, categories: st.catalog.categories.filter((c) => c.slug !== slug) } }));
      audit("catalog.area.delete", "subject_area", slug, { name: area.name });
      return ok(undefined);
    },
    saveSubject(input) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const name = input.name.trim().replace(/\s+/g, " ");
      const summary = input.summary.trim();
      if (name.length < 2 || name.length > 60) return fail("Give the sub-category a name of 2–60 characters.");
      if (summary.length > 200) return fail("Keep the summary under 200 characters.");
      const { categories, subjects } = get().catalog;
      if (!categories.some((c) => c.slug === input.category)) return fail("Choose the subject it belongs to.");
      if (subjects.some((x) => x.slug !== input.slug && x.name.toLowerCase() === name.toLowerCase())) return fail("A sub-category with that name already exists.");
      if (input.slug) {
        const existing = subjects.find((x) => x.slug === input.slug);
        if (!existing) return fail("That sub-category no longer exists.");
        const updated: Subject = { ...existing, name, summary, category: input.category, popular: !!input.popular, hidden: !!input.hidden };
        set((st) => ({ catalog: { ...st.catalog, subjects: st.catalog.subjects.map((x) => (x.slug === updated.slug ? updated : x)) } }));
        audit("catalog.subject.update", "subject", updated.slug, { name, category: input.category, hidden: !!input.hidden, popular: !!input.popular });
        return ok(updated);
      }
      const slug = uniqueSlug(slugify(name), subjects.map((x) => x.slug));
      if (!slug) return fail("Use letters or numbers in the name.");
      const created: Subject = { slug, name, category: input.category, summary, popular: !!input.popular, hidden: !!input.hidden };
      set((st) => ({ catalog: { ...st.catalog, subjects: [...st.catalog.subjects, created] } }));
      audit("catalog.subject.create", "subject", slug, { name, category: input.category });
      return ok(created);
    },
    deleteSubject(slug) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const subject = get().catalog.subjects.find((x) => x.slug === slug);
      if (!subject) return fail("That sub-category no longer exists.");
      const st = get();
      const tutors = st.registeredTutors.filter((t) => resolveTutor(st, t.id)?.subjects.includes(slug)).length;
      const records = st.requirements.filter((q) => q.subject === slug).length + st.bookings.filter((b) => b.subject === slug).length;
      if (tutors + records > 0) {
        const parts = [tutors && `${tutors} ${tutors === 1 ? "tutor teaches" : "tutors teach"} it`, records && `${records} ${records === 1 ? "booking or request uses" : "bookings and requests use"} it`].filter(Boolean);
        return fail(`${parts.join(" and ")}. Hide it instead so those records keep its name.`);
      }
      set((x) => ({ catalog: { ...x.catalog, subjects: x.catalog.subjects.filter((y) => y.slug !== slug) } }));
      audit("catalog.subject.delete", "subject", slug, { name: subject.name });
      return ok(undefined);
    },
    moveCatalogItem(kind, slug, direction) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const { categories, subjects } = get().catalog;
      if (kind === "area") {
        const next = swapBy(categories, (x) => x.slug, slug, direction);
        if (!next) return fail("It's already at the edge.");
        set((st) => ({ catalog: { ...st.catalog, categories: next } }));
      } else {
        const area = subjects.find((x) => x.slug === slug)?.category;
        const next = swapBy(subjects, (x) => x.slug, slug, direction, (x) => x.category === area);
        if (!next) return fail("It's already at the edge.");
        set((st) => ({ catalog: { ...st.catalog, subjects: next } }));
      }
      audit("catalog.reorder", kind === "area" ? "subject_area" : "subject", slug, { direction });
      return ok(undefined);
    },
    loadStarterCatalog() {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const res = withStarter(get().catalog);
      if (!res.areas && !res.subjects) return fail("Everything in the starter list is already here.");
      set({ catalog: res.catalog });
      audit("catalog.starter_loaded", "catalog", "starter", { areas: res.areas, subjects: res.subjects });
      return ok({ areas: res.areas, subjects: res.subjects });
    },
    addListSubjects(input) {
      const r = requireCatalogEditor();
      if (!r.ok) return r;
      const { categories, subjects } = get().catalog;
      if (!categories.some((c) => c.slug === input.category)) return fail("Choose the subject they belong to.");
      if (input.names.length === 0) return fail("Choose at least one sub-category to add.");
      if (input.names.length > 1000) return fail("Add at most 1,000 at a time.");
      const taken = new Set(subjects.map((x) => x.name.toLowerCase()));
      const slugs = subjects.map((x) => x.slug);
      const created: Subject[] = [];
      let skipped = 0;
      for (const raw of input.names) {
        const name = raw.trim().replace(/\s+/g, " ");
        const slug = name.length >= 2 && name.length <= 60 && !taken.has(name.toLowerCase()) ? uniqueSlug(slugify(name), slugs) : "";
        if (!slug) {
          skipped++;
          continue;
        }
        taken.add(name.toLowerCase());
        slugs.push(slug);
        created.push({ slug, name, category: input.category, summary: "" }); // the standard line, filled in by buildCatalog
      }
      // Nothing new in this batch (already there, or names too long): not an error, so a long run carries on.
      if (created.length === 0) return ok({ added: 0, skipped });
      set((st) => ({ catalog: { ...st.catalog, subjects: [...st.catalog.subjects, ...created] } }));
      audit("catalog.list_added", "subject_area", input.category, { added: created.length, skipped });
      return ok({ added: created.length, skipped });
    },
    saveCoupon(input) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to manage coupons.");
      if (!r.ok) return r;
      const code = input.code.trim().toUpperCase();
      if (!/^[A-Z0-9]{4,16}$/.test(code)) return fail("Codes are 4–16 letters or numbers.");
      if (get().coupons.some((c) => c.code === code && c.id !== input.id)) return fail("That code already exists.");
      if (input.kind === "percent" && (input.value <= 0 || input.value > 100)) return fail("Percent discounts must be 1–100.");
      if (input.kind === "fixed" && (input.value <= 0 || !Number.isInteger(input.value))) return fail("Enter a fixed discount in cents.");
      // A fixed amount and a minimum are in one currency; a plain percentage code works in any currency.
      if (input.currency !== undefined && !isCurrency(input.currency)) return fail("Choose a currency.");
      if ((input.kind === "fixed" || input.minPurchaseCents > 0) && !input.currency) return fail("Choose the currency for the amount.");
      if (Number.isNaN(new Date(input.expiresAt).getTime())) return fail("Choose an expiry date.");
      const existing = input.id ? get().coupons.find((c) => c.id === input.id) : undefined;
      if (input.id && !existing) return fail("Coupon not found.");
      const coupon: Coupon = { ...input, code, currency: input.kind === "fixed" || input.minPurchaseCents > 0 ? input.currency : undefined, id: existing?.id ?? uid("cpn"), redemptions: existing?.redemptions ?? 0 };
      set((s) => ({ coupons: existing ? s.coupons.map((c) => (c.id === coupon.id ? coupon : c)) : [coupon, ...s.coupons] }));
      audit(existing ? "coupon.update" : "coupon.create", "coupon", coupon.id, { code });
      return ok(coupon);
    },
    logConversationAccess(conversationId, reason) {
      const r = requireStaff(["admin", "support"], "conversations.read_flagged", "You don't have permission to read private conversations.");
      if (!r.ok) return r;
      if (reason.trim().length < 5) return fail("A reason is required to access a private conversation.");
      if (!get().conversations.some((c) => c.id === conversationId)) return fail("Conversation not found.");
      audit("conversation.access", "conversation", conversationId, { reason: reason.trim() });
      // The messages are released only now that the access is on record.
      return ok(get().messages.filter((m) => m.conversationId === conversationId));
    },

    /* ─── Chat safety (staff) ──────────────────────────────── */
    warnChatUser(userId, note) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate chat.");
      if (!r.ok) return r;
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      if (target.role === "admin" || target.role === "support") return fail("Staff accounts can't be warned here.");
      if (note.trim().length < 10) return fail("Write the warning the person will see (at least 10 characters).");
      const at = nowIso();
      const chatModeration = { ...target.chatModeration, warnings: (target.chatModeration?.warnings ?? 0) + 1, lastWarnedAt: at };
      set((s) => ({
        users: s.users.map((u) => (u.id === userId ? { ...u, chatModeration } : u)),
        contactFlags: s.contactFlags.map((f) => (f.userId === userId && f.status === "open" ? { ...f, status: "actioned" as const, reviewedBy: r.data.id, reviewedAt: at } : f)),
      }));
      notify(userId, { type: "security", title: "A warning from TutorLink Trust & Safety", body: note.trim().slice(0, 500), href: "/dashboard/messages" });
      audit("chat.warn", "user", userId, { reason: note.trim(), warnings: chatModeration.warnings });
      return ok(undefined);
    },
    restrictChat(userId, hours, reason) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate chat.");
      if (!r.ok) return r;
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      if (userId === r.data.id) return fail("You can't change your own messaging.");
      if (target.role === "admin" || target.role === "support") return fail("Staff accounts can't be paused here.");
      if (![0, 24, 72, 168, 720].includes(hours)) return fail("Choose how long to pause messaging.");
      if (reason.trim().length < 5) return fail("Add a reason for the audit log.");
      const at = nowIso();
      const warned = { warnings: target.chatModeration?.warnings ?? 0, ...(target.chatModeration?.lastWarnedAt ? { lastWarnedAt: target.chatModeration.lastWarnedAt } : {}) };
      const until = hours ? new Date(Date.now() + hours * 3_600_000).toISOString() : undefined;
      const chatModeration = until ? { ...warned, restrictedUntil: until, restrictionReason: reason.trim().slice(0, 300), restrictedBy: r.data.id } : warned;
      set((s) => ({
        users: s.users.map((u) => (u.id === userId ? { ...u, chatModeration } : u)),
        contactFlags: until ? s.contactFlags.map((f) => (f.userId === userId && f.status === "open" ? { ...f, status: "actioned" as const, reviewedBy: r.data.id, reviewedAt: at } : f)) : s.contactFlags,
      }));
      if (until) notify(userId, { type: "security", title: `Messaging paused until ${formatDateTime(until, target.timezone)}`, body: reason.trim().slice(0, 300), href: "/dashboard/messages" });
      else notify(userId, { type: "security", title: "Messaging is available again", body: "You can send messages on TutorLink again.", href: "/dashboard/messages" });
      audit(until ? "chat.restrict" : "chat.unrestrict", "user", userId, { reason: reason.trim(), ...(hours ? { hours } : {}) });
      return ok(undefined);
    },
    setContactFlagStatus(ids, status) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate chat.");
      if (!r.ok) return r;
      const wanted = new Set(ids);
      const found = get().contactFlags.filter((f) => wanted.has(f.id));
      if (!found.length) return fail("Nothing to update. Those entries no longer exist.");
      const at = nowIso();
      set((s) => ({
        contactFlags: s.contactFlags.map((f) => {
          if (!wanted.has(f.id)) return f;
          return status === "open" ? { ...f, status, reviewedBy: undefined, reviewedAt: undefined } : { ...f, status, reviewedBy: r.data.id, reviewedAt: at };
        }),
      }));
      audit("contact_flag.status", "user", found[0].userId, { status, count: found.length });
      return ok(undefined);
    },
    declineChatUnlock(userId) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate chat.");
      if (!r.ok) return r;
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      const until = pausedUntil(target);
      if (!until || !target.chatModeration?.unlockRequestedAt) return fail("There's no request to answer. The pause may have ended already.");
      const chatModeration = { ...target.chatModeration, unlockRequestedAt: undefined, unlockRequestNote: undefined, unlockDeclinedAt: nowIso() };
      set((s) => ({ users: s.users.map((u) => (u.id === userId ? { ...u, chatModeration } : u)) }));
      notify(userId, { type: "security", title: "Your messaging stays paused", body: `Our team reviewed your request. You can send messages again after ${formatDateTime(until, target.timezone)}.`, href: "/dashboard/messages" });
      audit("chat.unlock_declined", "user", userId);
      return ok(undefined);
    },

    /* ─── Accounts & moderation (staff) ────────────────────── */
    appealContactFlag(note) {
      const r = requireUser();
      if (!r.ok) return r;
      const weekAgo = Date.now() - 7 * 86_400_000;
      const flag = get().contactFlags
        .filter((f) => f.userId === r.data.id && f.status === "open" && f.channel !== "lesson" && new Date(f.createdAt).getTime() > weekAgo)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      if (!flag) return fail("There's nothing recent to review.");
      if (get().safetyAppeals.some((a) => a.flagId === flag.id && a.status === "open")) return fail("You've already asked for a review of this. Our team will look at it.");
      const appeal: SafetyAppeal = { id: uid("apl"), userId: r.data.id, flagId: flag.id, note: maskContactInfo(note.trim()).text.slice(0, 1000), status: "open", createdAt: nowIso() };
      set((s) => ({ safetyAppeals: [appeal, ...s.safetyAppeals] }));
      notifyStaff("reports.moderate", {
        title: `Review asked: ${flag.source === "file" ? "a blocked file" : "a blocked message"}`,
        body: `${r.data.firstName} ${r.data.lastName.charAt(0)}. says it wasn't contact details${appeal.note ? `: "${appeal.note.slice(0, 120)}"` : "."}`,
        href: `/admin/chat-safety?user=${r.data.id}`,
      });
      return ok(appeal);
    },
    decideAppeal(id, accept, note) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to review appeals.");
      if (!r.ok) return r;
      const appeal = get().safetyAppeals.find((a) => a.id === id);
      if (!appeal) return fail("Appeal not found.");
      if (appeal.status !== "open") return fail("This appeal was already decided.");
      if (appeal.userId === r.data.id) return fail("You can't decide your own appeal.");
      const decisionNote = maskContactInfo(note.trim()).text.slice(0, 500) || undefined;
      const at = nowIso();
      set((s) => ({
        safetyAppeals: s.safetyAppeals.map((a) => (a.id === id ? { ...a, status: accept ? "accepted" : "rejected", decidedBy: r.data.id, decidedAt: at, decisionNote } : a)),
        // Accepted: not contact details after all, so it no longer counts (and the same file can be sent).
        contactFlags: accept && appeal.flagId ? s.contactFlags.map((f) => (f.id === appeal.flagId ? { ...f, status: "dismissed", reviewedBy: r.data.id, reviewedAt: at } : f)) : s.contactFlags,
      }));
      const flag = get().contactFlags.find((f) => f.id === appeal.flagId);
      notify(appeal.userId, {
        type: "security",
        title: accept ? "Your review request was accepted" : "Your review request was looked at",
        body: accept
          ? `Our team agreed it wasn't contact details${flag?.source === "file" ? ": you can attach that file again" : ""}.${decisionNote ? ` ${decisionNote}` : ""}`
          : `Our team checked it and it stays blocked.${decisionNote ? ` ${decisionNote}` : ""}`,
        href: "/dashboard/messages",
      });
      audit(accept ? "safety.appeal_accept" : "safety.appeal_reject", "user", appeal.userId, { appeal: id });
      return ok(undefined);
    },
    saveContactSafety(input) {
      const r = requireStaff(["admin"], "settings.manage", "You don't have permission to change the protection settings.");
      if (!r.ok) return r;
      const before = get().contactSafety;
      const next = readContactSafety({ ...before, ...input });
      if (next.muteAt > 0 && next.muteAt < next.strongWarningAt) return fail("Pausing someone's audio should come at or after the stronger warning.");
      if (next.removeAt > 0 && next.muteAt > 0 && next.removeAt <= next.muteAt) return fail("Removing someone from the class should come after their audio is paused.");
      set({ contactSafety: next });
      setContactRules(rulesOf(next));
      const changed = (Object.keys(next) as (keyof ContactSafety)[]).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(before[k]));
      audit("settings.contact_safety", "settings", "contact_safety", { changed: changed.join(", ") });
      return ok(next);
    },
    setStaffAccess(userId, role, permissions) {
      const r = requireStaff(["admin"], "users.write", "Only an administrator with users.write can change staff access.");
      if (!r.ok) return r;
      if (userId === r.data.id) return fail("You can't change your own staff access. Ask another administrator.");
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      if (role !== "none" && target.tutorId) return fail("This account has a tutor profile. Staff need a separate account.");
      if (role !== "none" && target.status !== "active") return fail("Reactivate the account before giving it staff access.");
      const perms = role === "none" ? [] : [...new Set(permissions)].filter((p): p is Permission => ALL_PERMISSIONS.includes(p));
      const adminOnly = role === "support" ? perms.filter((p) => ADMIN_ONLY_PERMISSIONS.includes(p)) : [];
      if (adminOnly.length) return fail(`Only administrators can have ${adminOnly.join(", ")}.`);
      if (role !== "none" && !perms.length) return fail("Choose at least one permission.");
      // Never leave the platform without an administrator who can manage staff.
      const managers = get().users.filter((u) => u.role === "admin" && u.status === "active" && u.permissions?.includes("users.write"));
      const losesManager = target.role === "admin" && target.permissions?.includes("users.write") && !(role === "admin" && perms.includes("users.write"));
      if (losesManager && managers.filter((u) => u.id !== target.id).length === 0) return fail("At least one administrator must keep the users.write permission.");
      const nextRole: Role = role === "none" ? (target.role === "admin" || target.role === "support" ? "student" : target.role) : role;
      set((s) => ({ users: s.users.map((u) => (u.id === userId ? { ...u, role: nextRole, permissions: perms } : u)) }));
      audit("user.staff_access", "user", userId, { role: nextRole, permissions: perms.join(",") });
      notify(userId, {
        type: "security",
        title: role === "none" ? "Your staff access was removed" : `You now have ${role === "admin" ? "administrator" : "support"} access`,
        body: role === "none" ? "Your account is a regular account again." : "Sign out and back in, then open the admin panel. Turn on two-step login in Security.",
        href: role === "none" ? "/dashboard" : "/admin/security",
      });
      return ok(undefined);
    },
    updateUserDetails(userId, patch) {
      const r = requireStaff(["admin", "support"], "users.write", "You don't have permission to edit accounts.");
      if (!r.ok) return r;
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      if ((target.role === "admin" || target.role === "support") && r.data.role !== "admin") return fail("Only an administrator can edit a staff account.");
      const clean = definedOnly({ ...patch, firstName: patch.firstName?.trim(), lastName: patch.lastName?.trim() });
      if (clean.firstName !== undefined && !clean.firstName) return fail("Enter a first name.");
      if (clean.lastName !== undefined && !clean.lastName) return fail("Enter a last name.");
      const badPlace = placeProblem(clean, target);
      if (badPlace) return fail(badPlace);
      set((s) => ({ users: s.users.map((u) => (u.id === userId ? { ...u, ...clean } : u)) }));
      syncTutorRecord(target, clean);
      audit("user.update", "user", userId, { fields: Object.keys(clean).join(",") });
      return ok(undefined);
    },
    deleteAccount(userId, reason) {
      const r = requireStaff(["admin"], "users.write", "Only an administrator with users.write can delete accounts.");
      if (!r.ok) return r;
      if (userId === r.data.id) return fail("You can't delete your own account here.");
      if (reason.trim().length < 5) return fail("Add a reason for the audit log.");
      const target = get().users.find((u) => u.id === userId);
      if (!target) return fail("Account not found.");
      const problem = removalProblem(target, false);
      if (problem) return fail(problem);
      removeAccount(target);
      audit("user.delete", "user", userId, { reason: reason.trim(), email: target.email });
      return ok(undefined);
    },
    setTutorListing(tutorId, patch, reason) {
      const r = requireStaff(["admin", "support"], "users.write", "You don't have permission to change tutor listings.");
      if (!r.ok) return r;
      const t = resolveTutor(get(), tutorId);
      if (!t) return fail("Tutor not found.");
      if (patch.hidden === true && reason.trim().length < 5) return fail("Explain why the profile is hidden — the tutor will see it.");
      if (patch.featured === true && t.hidden && patch.hidden !== false) return fail("Show the profile again before featuring it.");
      const next: Partial<Tutor> = definedOnly({ featured: patch.featured, hidden: patch.hidden });
      if (patch.hidden === true) next.featured = false;
      patchTutor(tutorId, next);
      audit("tutor.listing", "tutor", tutorId, { ...(next as Record<string, boolean>), reason: reason.trim() || null });
      if (patch.hidden !== undefined && patch.hidden !== !!t.hidden) {
        notify(tutorUserId(tutorId), patch.hidden
          ? { type: "verification", title: "Your profile is hidden from search", body: `Our team hid your profile: “${reason.trim()}”. Contact support to resolve it.`, href: "/dashboard/profile" }
          : { type: "verification", title: "Your profile is visible again", body: "Families can find and book you again.", href: "/dashboard/profile" });
      }
      return ok(undefined);
    },
    takeDownRequirement(id, reason) {
      const r = requireStaff(["admin", "support"], "reports.moderate", "You don't have permission to moderate job posts.");
      if (!r.ok) return r;
      if (reason.trim().length < 10) return fail("Explain why the post is taken down (10+ characters) — the family will see it.");
      const req = get().requirements.find((q) => q.id === id);
      if (!req) return fail("Job post not found.");
      if (req.status === "closed" || req.status === "draft") return fail("This post isn't live.");
      const at = nowIso();
      const open = get().applications.filter((a) => a.requirementId === id && !["hired", "rejected", "withdrawn", "closed"].includes(a.status));
      set((s) => ({
        requirements: s.requirements.map((q) => (q.id === id ? { ...q, status: "closed" as const, updatedAt: at } : q)),
        applications: s.applications.map((a) => (open.some((o) => o.id === a.id) ? { ...a, status: "closed" as const, updatedAt: at } : a)),
      }));
      for (const a of open) notify(tutorUserId(a.tutorId), { type: "application", title: "A job you applied to was closed", body: `“${req.title}” is no longer taking applications.`, href: "/dashboard/applications" });
      audit("requirement.takedown", "requirement", id, { reason: reason.trim() });
      notify(req.ownerId, { type: "security", title: "Your job post was taken down", body: `“${req.title}” was closed by our team: ${reason.trim()}`, href: `/dashboard/requirements/${id}` });
      return ok(undefined);
    },
    sendAnnouncement(audience, title, body, href) {
      const r = requireStaff(["admin"], "content.manage", "You don't have permission to send announcements.");
      if (!r.ok) return r;
      if (title.trim().length < 3 || title.trim().length > 120) return fail("Write a title of 3–120 characters.");
      if (body.trim().length < 10 || body.trim().length > 600) return fail("Write a message of 10–600 characters.");
      if (href && !href.startsWith("/")) return fail("Links must point to a page on this site, e.g. /tutors.");
      const roles: Role[] = audience === "students" ? ["student"] : audience === "parents" ? ["parent"] : audience === "tutors" ? ["tutor"] : ["student", "parent", "tutor"];
      const people = get().users.filter((u) => roles.includes(u.role) && u.status === "active");
      for (const u of people) notify(u.id, { type: "announcement", title: title.trim(), body: body.trim(), ...(href ? { href } : {}) });
      audit("announcement.send", "announcement", audience, { title: title.trim(), recipients: people.length });
      return ok(people.length);
    },

    /* ─── Website content ──────────────────────────────────── */
    saveBlogPost(input) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      const title = input.title.trim().replace(/\s+/g, " ");
      if (title.length < 4 || title.length > 140) return fail("Give the post a title of 4–140 characters.");
      if (input.excerpt.trim().length > 400) return fail("Keep the summary under 400 characters.");
      if (!input.author.trim()) return fail("Add the author.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return fail("Choose the publish date.");
      const body = input.body.map((b) => ({ ...(b.h?.trim() ? { h: b.h.trim() } : {}), p: b.p.trim() })).filter((b) => b.p || b.h);
      if (!body.length) return fail("Write the post before saving it.");
      const words = body.reduce((n, b) => n + `${b.h ?? ""} ${b.p}`.split(/\s+/).filter(Boolean).length, 0);
      const existing = input.slug ? get().blogPosts.find((p) => p.slug === input.slug) : undefined;
      if (input.slug && !existing) return fail("That post no longer exists.");
      const slug = existing?.slug ?? uniqueSlug(slugify(title), get().blogPosts.map((p) => p.slug));
      if (!slug) return fail("Use letters or numbers in the title.");
      const post: BlogPostItem = { ...input, slug, title, excerpt: input.excerpt.trim(), author: input.author.trim(), body, readMinutes: Math.max(1, Math.round(words / 220)) };
      set((s) => ({ blogPosts: existing ? s.blogPosts.map((p) => (p.slug === slug ? post : p)) : [post, ...s.blogPosts] }));
      audit(existing ? "content.blog.update" : "content.blog.create", "blog_post", slug, { status: post.status });
      return ok(post);
    },
    deleteBlogPost(slug) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      if (!get().blogPosts.some((p) => p.slug === slug)) return fail("That post no longer exists.");
      set((s) => ({ blogPosts: s.blogPosts.filter((p) => p.slug !== slug) }));
      audit("content.blog.delete", "blog_post", slug);
      return ok(undefined);
    },
    saveFaq(input) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      const q = input.q.trim();
      const a = input.a.trim();
      if (q.length < 5 || q.length > 200) return fail("Write a question of 5–200 characters.");
      if (a.length < 5 || a.length > 2000) return fail("Write an answer of 5–2,000 characters.");
      const existing = input.id ? get().faqs.find((f) => f.id === input.id) : undefined;
      if (input.id && !existing) return fail("That question no longer exists.");
      const faq: FaqItem = { id: existing?.id ?? uid("faq"), audience: input.audience, q, a, published: input.published };
      set((s) => ({ faqs: existing ? s.faqs.map((f) => (f.id === faq.id ? faq : f)) : [...s.faqs, faq] }));
      audit(existing ? "content.faq.update" : "content.faq.create", "faq", faq.id);
      return ok(faq);
    },
    deleteFaq(id) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      if (!get().faqs.some((f) => f.id === id)) return fail("That question no longer exists.");
      set((s) => ({ faqs: s.faqs.filter((f) => f.id !== id) }));
      audit("content.faq.delete", "faq", id);
      return ok(undefined);
    },
    moveFaq(id, direction) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      const audience = get().faqs.find((f) => f.id === id)?.audience;
      const next = swapBy(get().faqs, (f) => f.id, id, direction, (f) => f.audience === audience);
      if (!next) return fail("It's already at the edge.");
      set({ faqs: next });
      return ok(undefined);
    },
    saveTestimonial(input) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      const quote = input.quote.trim();
      const name = input.name.trim();
      if (quote.length < 20 || quote.length > 400) return fail("Write a quote of 20–400 characters.");
      if (name.length < 2 || name.length > 80) return fail("Add who said it (2–80 characters), e.g. \"Parent of a 7th grader\".");
      if (input.published && !input.consentConfirmed) return fail("Confirm you have this customer's permission before publishing their story.");
      if (input.used.href && !input.used.href.startsWith("/")) return fail("Links must point to a page on this site, e.g. /tutors.");
      const existing = input.id ? get().testimonials.find((t) => t.id === input.id) : undefined;
      if (input.id && !existing) return fail("That story no longer exists.");
      const item: TestimonialItem = { ...input, id: existing?.id ?? uid("tst"), quote, name, context: input.context.trim(), used: { label: input.used.label.trim(), href: input.used.href.trim() } };
      set((s) => ({ testimonials: existing ? s.testimonials.map((t) => (t.id === item.id ? item : t)) : [...s.testimonials, item] }));
      audit(existing ? "content.testimonial.update" : "content.testimonial.create", "testimonial", item.id, { published: item.published });
      return ok(item);
    },
    deleteTestimonial(id) {
      const r = requireContentEditor();
      if (!r.ok) return r;
      if (!get().testimonials.some((t) => t.id === id)) return fail("That story no longer exists.");
      set((s) => ({ testimonials: s.testimonials.filter((t) => t.id !== id) }));
      audit("content.testimonial.delete", "testimonial", id);
      return ok(undefined);
    },

    /* ─── Background jobs ──────────────────────────────────── */
    runScheduledJobs() {
      const now = Date.now();
      const AUTO_COMPLETE_AFTER = 24 * 3_600_000; // unreported lessons complete a day after they end
      const disputed = new Set(get().disputes.filter((d) => !["resolved", "rejected"].includes(d.status)).map((d) => d.bookingId));
      const expired: Booking[] = [];
      const completed: Booking[] = [];
      for (const b of get().bookings) {
        const start = new Date(b.startUtc).getTime();
        if (b.status === "pending" && start <= now) expired.push(b);
        else if ((b.status === "confirmed" || b.status === "in_progress") && start + b.durationMin * 60_000 + AUTO_COMPLETE_AFTER <= now && !disputed.has(b.id)) completed.push(b);
      }
      const reminders = sendLessonReminders(now);
      if (!expired.length && !completed.length) return ok(reminders);
      const at = nowIso();
      for (const b of expired) releaseHold(b);
      const expiredIds = new Set(expired.map((b) => b.id));
      const completedIds = new Set(completed.map((b) => b.id));
      set((s) => ({
        bookings: s.bookings.map((b) =>
          expiredIds.has(b.id)
            ? { ...b, status: "cancelled_by_tutor" as const, paymentStatus: b.paymentStatus === "paid" || b.paymentStatus === "authorized" ? ("refunded" as const) : b.paymentStatus, history: [...b.history, { at, by: "system" as const, from: b.status, to: "cancelled_by_tutor" as const, note: `Request expired — the tutor didn't respond before the lesson time. ${b.paymentStatus === "paid" ? "Refunded in full." : "Authorization released."}` }] }
            : completedIds.has(b.id)
              ? { ...b, status: "completed" as const, history: [...b.history, { at, by: "system" as const, from: b.status, to: "completed" as const, note: "Completed automatically — no issue was reported within 24 hours" }] }
              : b,
        ),
        payments: s.payments.map((p) => (p.bookingId && expiredIds.has(p.bookingId) && p.status === "pending" ? { ...p, status: "refunded" as const, description: `${p.description} — authorization released` } : p)),
      }));
      for (const b of expired) refundToWallet(b.id, b.bookerId, b.priceCents - b.discountCents, "Request expired — credits returned");
      // Weekly lessons are paid when booked: one the tutor never accepted is refunded through Razorpay.
      for (const b of expired) if (b.paymentStatus === "paid") refundOnline(b, b.priceCents - b.discountCents, "Refund — request expired");
      for (const b of expired) notify(b.bookerId, { type: "booking_cancelled", title: "Lesson request expired", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(b.bookerId))} — ${b.paymentStatus === "paid" ? "your payment for it is refunded in full" : "you weren't charged"}.`, href: `/dashboard/bookings/${b.id}` });
      for (const b of completed) notify(b.bookerId, { type: "review_request", title: "How was your lesson?", body: `${subjectName(b.subject)} · ${formatDateTime(b.startUtc, tzOf(b.bookerId))}`, href: `/dashboard/bookings/${b.id}` });
      return ok(expired.length + completed.length + reminders);
    },
  };
  return actions;
}

export type ActionName = keyof DomainActions;
