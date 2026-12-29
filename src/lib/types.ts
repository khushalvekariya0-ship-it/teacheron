/**
 * Domain types shared by every page. Monetary values are always integers in the currency's minor unit
 * ("cents": paise for ₹, cents for $, pence for £), with the currency stored next to them (src/lib/money.ts).
 * Timestamps are ISO-8601 strings in UTC; convert to the viewer's time zone only when rendering.
 */
import type { BookingTerms } from "./data/platform";
import type { Currency } from "./money";

/** The service that took a card / UPI payment ("demo": a test payment, no money moved; PAYMENTS_DEMO=1). */
export type PaymentProvider = "stripe" | "razorpay" | "demo";

export type { Currency };
export type ID = string;
export type Cents = number;
export type ISODate = string;

/* ─── Users & roles ─────────────────────────────────────────────────────────── */

export type Role = "student" | "parent" | "tutor" | "admin" | "support";

/** A Google / Facebook / Apple sign-in connected to the account (Settings → Security). */
export interface SignInMethod {
  id: string;
  provider: string;
  label: string;
  /** The address the provider shared (may differ from the account's email). */
  email: string | null;
  connectedAt: string | null;
  lastUsedAt: string | null;
  /** Why it can't be disconnected: it's the only way to sign in, or the last connected account (Supabase keeps one). */
  locked: null | "only" | "last";
}

/** GET /api/auth/methods: how this account signs in. */
export interface SignInMethods {
  email: string;
  emailVerified: boolean;
  hasPassword: boolean;
  social: SignInMethod[];
  /** Social sign-ins switched on for the site. */
  providers: string[];
  mfa: boolean;
  recoveryCodesLeft: number;
}

export interface User {
  id: ID;
  role: Role;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  /** ISO country code ("US", "IN"); the US when not set. */
  country?: string;
  /** A first-time Google / Facebook / Apple account that hasn't chosen Student, Parent or Tutor yet. */
  needsRole?: boolean;
  city?: string;
  /** The 2-letter code in the US, the state/province name elsewhere. */
  state?: string;
  zip?: string;
  timezone: string;
  createdAt: ISODate;
  emailVerified: boolean;
  mfaEnabled?: boolean;
  /** Links a tutor user to their public profile. */
  tutorId?: ID;
  /** For admins / support: fine-grained permissions. */
  permissions?: Permission[];
  status: "active" | "suspended" | "pending_verification";
  /** Students aged 13–17 need a parent's consent before booking or messaging. Under-13s cannot register. */
  parentalConsent?: { parentEmail: string; status: "pending" | "granted" };
  lastLoginAt?: ISODate;
  /** Chat safety: warnings from Trust & Safety, and a pause on sending messages. */
  chatModeration?: ChatModeration;
}

export interface ChatModeration {
  warnings: number;
  lastWarnedAt?: ISODate;
  /** Messages can't be sent (or new chats started) before this time. */
  restrictedUntil?: ISODate;
  restrictionReason?: string;
  /** Staff account that paused it, or "system" for the automatic pause after repeated attempts. */
  restrictedBy?: ID;
  /** The paused person asked Trust & Safety to unlock messaging (cleared when staff answer or pause again). */
  unlockRequestedAt?: ISODate;
  unlockRequestNote?: string;
  /** Staff said no to the request; no new request until this pause ends. */
  unlockDeclinedAt?: ISODate;
  /** When messages with abusive words were stopped (the last 24 hours); the third opens a report for staff. */
  abuseAt?: ISODate[];
}

export type Permission =
  | "users.read"
  | "users.write"
  | "tutors.verify"
  | "bookings.manage"
  | "payments.read"
  | "payments.refund"
  | "disputes.manage"
  | "reports.moderate"
  | "conversations.read_flagged"
  | "content.manage"
  | "settings.manage"
  | "flags.manage"
  | "audit.read";

export type Gender = "female" | "male" | "non_binary" | "prefer_not";

/**
 * A student's own learning profile (Dashboard → My profile), filled in after sign-up. Private to the
 * student; used to suggest matching tutors. Name, phone and location live on the User.
 */
export interface StudentProfile {
  userId: ID;
  /* Basic information */
  age?: number;
  gender?: Gender;
  photoUrl?: string;
  /* Learning requirements */
  grade?: Grade;
  subjects: string[]; // Subject.slug
  goals: string[];
  details?: string;
  learningSupport: string[];
  /* Tutor preferences */
  modes: TeachingMode[];
  travelMiles: number;
  tutorGender: "any" | "female" | "male";
  tutorLanguages: string[];
  tutorCategories: TutorCategory[];
  minExperienceYears: number;
  /* Schedule & availability */
  days: string[]; // "Mon" … "Sun"
  timesOfDay: ("morning" | "afternoon" | "evening")[];
  sessionsPerWeek: number;
  lessonMinutes: number;
  startWhen: "asap" | "this_month" | "exploring";
  /* Budget & payment */
  budgetMinCents: Cents;
  budgetMaxCents: Cents;
  payer: "self" | "parent";
  payMethod: PayMethod;
  /** The student chose a budget (until then the budget above is only a default and isn't used to filter tutors). */
  budgetSet?: boolean;
  /** Furthest setup step saved; completedAt is set when the student finishes setup (two short steps). */
  step: number;
  completedAt?: ISODate;
  updatedAt: ISODate;
}

export interface Child {
  id: ID;
  parentId: ID;
  firstName: string;
  grade: Grade;
  birthYear?: number;
  learningGoals: string[];
  notes?: string;
  subjects: string[];
}

/* ─── Catalog ───────────────────────────────────────────────────────────────── */

export type Grade =
  | "K" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10" | "11" | "12"
  | "college" | "adult";

export type Level = "elementary" | "middle" | "high" | "college" | "adult";

export interface SubjectCategory {
  slug: string;
  name: string;
  description: string;
  /** Hidden areas (and their subjects) stay in the data but don't show on the site. */
  hidden?: boolean;
}

export interface Subject {
  slug: string;
  name: string;
  category: string; // SubjectCategory.slug
  /** Short SEO-ready summary for subject landing pages. */
  summary: string;
  popular?: boolean;
  /** Hidden subjects stay in the data (old bookings keep their name) but don't show on the site. */
  hidden?: boolean;
}

/* ─── Tutors ────────────────────────────────────────────────────────────────── */

export type TeachingMode = "online" | "in_person";

export type VerificationStatus =
  | "not_started"
  | "submitted"
  | "under_review"
  | "verified"
  | "rejected"
  | "expired";

export type VerificationKind = "identity" | "education" | "certification";

export type TutorCategory =
  | "certified_teacher"
  | "subject_expert"
  | "graduate_student"
  | "test_prep_specialist"
  | "learning_specialist";

export interface Education {
  degree: string;
  field: string;
  institution: string;
  year: number;
  verified: boolean;
}

export interface Certification {
  name: string;
  issuer: string;
  year: number;
  verified: boolean;
}

/** A recurring weekly window, expressed in the tutor's own time zone. day: 0 = Sunday. */
export interface WeeklyWindow {
  day: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  start: string; // "HH:mm"
  end: string; // "HH:mm"
}

export interface AvailabilityException {
  date: string; // YYYY-MM-DD in tutor time zone
  type: "blocked" | "custom";
  windows?: { start: string; end: string }[];
  note?: string;
}

export interface BookingRules {
  minNoticeHours: number;
  maxAdvanceDays: number;
  bufferMinutes: number;
  sessionLengths: number[]; // minutes
  requiresApproval: boolean; // false => instant booking
}

export interface TrialConfig {
  enabled: boolean;
  priceCents: Cents; // 0 => free trial
  durationMin: number;
  notes?: string;
}

export interface Tutor {
  id: ID;
  slug: string;
  firstName: string;
  lastName: string;
  headline: string;
  bio: string;
  approach: string;
  subjects: string[]; // Subject.slug
  specialties: string[];
  levels: Level[];
  category: TutorCategory;
  learningSupport: string[];
  /** ISO country code; the US when not set. */
  country?: string;
  city: string;
  state: string;
  zip: string;
  lat: number;
  lng: number;
  serviceRadiusMiles: number;
  timezone: string;
  modes: TeachingMode[];
  /** The currency the tutor charges in (hourly rate, trial price, their bookings and earnings). */
  currency: Currency;
  hourlyRateCents: Cents;
  trial: TrialConfig;
  rules: BookingRules;
  experienceYears: number;
  education: Education[];
  certifications: Certification[];
  languages: string[];
  verification: Record<VerificationKind, VerificationStatus>;
  /** Computed only from reviews attached to completed bookings. null when there are none. */
  rating: number | null;
  reviewCount: number;
  lessonsCompleted: number;
  responseTimeHours: number | null;
  availability: WeeklyWindow[];
  exceptions: AvailabilityException[];
  featured: boolean;
  joinedAt: ISODate;
  /** Tint of the initials tile shown when the tutor has no photo. */
  tone: number;
  /** The tutor's portrait. Sample tutors use credited stock photos; without one, cards show the initials tile. */
  photoUrl?: string;
  /** Short intro clip the tutor uploaded; cards play its first 15 seconds on hover. */
  introVideoUrl?: string;
  /** Hidden from search and the public profile by staff (the tutor still sees and edits it). */
  hidden?: boolean;
}

export interface Review {
  id: ID;
  tutorId: ID;
  bookingId: ID;
  authorName: string; // "Jordan L."
  authorRole: "student" | "parent";
  rating: 1 | 2 | 3 | 4 | 5;
  body: string;
  subject: string;
  createdAt: ISODate;
  tutorResponse?: { body: string; createdAt: ISODate };
  status: "published" | "flagged" | "removed";
}

/* ─── Requirements (tutor jobs) & applications ─────────────────────────────── */

export type RequirementStatus = "draft" | "published" | "paused" | "closed";

export interface Requirement {
  id: ID;
  ownerId: ID;
  childId?: ID;
  title: string;
  subject: string; // Subject.slug
  grade: Grade;
  objectives: string;
  modes: TeachingMode[];
  /** ISO country code; the US when not set. */
  country?: string;
  city: string;
  state: string;
  zip: string;
  /** Map position of the city, for jobs outside the US (worked out by the server after publishing). */
  lat?: number;
  lng?: number;
  days: string[]; // "Mon" ...
  timesOfDay: ("morning" | "afternoon" | "evening")[];
  sessionsPerWeek: number;
  /** The poster's currency, for the budget. */
  currency: Currency;
  budgetMinCents: Cents;
  budgetMaxCents: Cents;
  minExperienceYears?: number;
  languages: string[];
  preferences: string;
  details: string;
  /** File metadata only in the preview build; production stores files in S3 via signed uploads. */
  attachments?: { name: string; sizeKb: number; path?: string }[];
  /** Learning-support needs, e.g. "ADHD". */
  learningSupport?: string[];
  status: RequirementStatus;
  /** Applications the viewer can't see (other tutors'), as a number only. Worked out when read, never saved. */
  otherApplicants?: number;
  createdAt: ISODate;
  updatedAt: ISODate;
  publishedAt?: ISODate;
  /** Last completed step of the multi-step form (drafts). */
  draftStep?: number;
}

export type ApplicationStatus =
  | "applied"
  | "viewed"
  | "shortlisted"
  | "contacted"
  | "trial_requested"
  | "hired"
  | "rejected"
  | "withdrawn"
  | "closed";

export interface Application {
  id: ID;
  requirementId: ID;
  tutorId: ID;
  message: string;
  /** In the tutor's currency. */
  proposedRateCents: Cents;
  currency: Currency;
  status: ApplicationStatus;
  createdAt: ISODate;
  updatedAt: ISODate;
}

/* ─── Bookings ──────────────────────────────────────────────────────────────── */

export type BookingType = "trial" | "regular";

export type BookingStatus =
  | "pending"
  | "confirmed"
  | "in_progress"
  | "completed"
  | "cancelled_by_student"
  | "cancelled_by_tutor"
  | "rescheduled"
  | "no_show_student"
  | "no_show_tutor"
  | "payment_failed"
  | "disputed"
  | "refunded";

export type PaymentStatus = "unpaid" | "authorized" | "paid" | "refunded" | "partially_refunded" | "failed";

export interface BookingEvent {
  at: ISODate;
  by: ID | "system";
  from: BookingStatus | null;
  to: BookingStatus;
  note?: string;
  /**
   * A request to move the lesson: asked by the person who booked inside the late window, or another time the
   * tutor suggests in reply. "asked" carries the proposed start; "accepted" / "declined" / "withdrawn" close it.
   * The lesson's own status doesn't change while it's open.
   */
  proposal?: "asked" | "accepted" | "declined" | "withdrawn";
  proposedStartUtc?: ISODate;
  /** On a lesson's first entry: booked as lesson `n` of `of` weekly lessons (same day and time each week). */
  series?: { id: ID; n: number; of: number };
  /** On a lesson's first entry: the tutor moved it on their own, from `previousStartUtc`. */
  movedByTutor?: boolean;
  previousStartUtc?: ISODate;
  /**
   * On a lesson's first entry: the person who booked moved it (or asked to) when cancelling it was already late,
   * counted from this earlier start. Cancelling it afterwards is still a late cancellation (src/lib/booking.ts).
   */
  lateMoveFromUtc?: ISODate;
  /** The person who booked said the tutor's new time works for them. */
  moveAnswer?: "ok";
  /** The learner used their free tutor switch on this trial (src/lib/booking.ts: freeSwitchProblem). */
  tutorSwitch?: true;
}

export interface Booking {
  id: ID;
  tutorId: ID;
  /** The account that booked and pays (student or parent). */
  bookerId: ID;
  /** When a parent books for a child. */
  childId?: ID;
  subject: string;
  type: BookingType;
  status: BookingStatus;
  startUtc: ISODate;
  durationMin: number;
  mode: TeachingMode;
  /** The tutor's currency when booked; every amount below and the booking's payments use it. */
  currency: Currency;
  priceCents: Cents;
  platformFeeCents: Cents;
  discountCents: Cents;
  paymentStatus: PaymentStatus;
  meetingUrl?: string;
  /** The tutor's Zoom / Google Meet invite link for this online lesson (src/lib/video-link.ts). */
  videoLink?: string;
  videoPasscode?: string;
  /** A Zoom cloud recording or Google Drive link the tutor adds after the lesson. */
  recordingUrl?: string;
  locationNote?: string;
  notes?: string;
  rescheduledFromId?: ID;
  /** How many times this lesson has been moved (carried across the reschedule chain). */
  rescheduleCount?: number;
  /** The policy it was booked under (see termsOf in src/lib/booking.ts). Missing on lessons from before this was kept. */
  policySnapshot?: BookingTerms;
  reviewId?: ID;
  idempotencyKey: string;
  history: BookingEvent[];
  createdAt: ISODate;
  /** When the day-before / hour-before reminders went out (each is sent once). */
  reminded24hAt?: ISODate;
  reminded1hAt?: ISODate;
}

/* ─── Messaging ─────────────────────────────────────────────────────────────── */

export interface Conversation {
  id: ID;
  tutorId: ID;
  userId: ID; // student or parent account
  childId?: ID;
  subject?: string;
  createdAt: ISODate;
  lastMessageAt: ISODate;
  blockedBy?: ID;
  reported?: boolean;
  /** About a minor: a parent's conversation about their child, or a 13–17 student's own (their parent has no account). */
  involvesMinor: boolean;
}

export interface Message {
  id: ID;
  conversationId: ID;
  /** Student/parent messages carry the user id; tutor messages carry the tutor id (Conversation.tutorId). */
  senderId: ID;
  body: string;
  createdAt: ISODate;
  readAt?: ISODate;
  /** `path` is where the file is kept in private storage (open it through /api/files). */
  attachment?: { name: string; sizeKb: number; path?: string };
  /** Set when contact details were detected and masked. */
  moderation?: "contact_info_masked" | "flagged";
}

/* ─── Notifications ─────────────────────────────────────────────────────────── */

export type NotificationType =
  | "message"
  | "application"
  | "application_status"
  | "job_match"
  | "tutor_match"
  | "booking_request"
  | "booking_confirmed"
  | "booking_cancelled"
  | "booking_rescheduled"
  | "reminder"
  | "payment"
  | "refund"
  | "payout"
  | "verification"
  | "review_request"
  | "homework"
  | "progress"
  | "security"
  | "announcement"
  /** An in-app alert to staff about something new in their section (never emailed). */
  | "staff";

export interface AppNotification {
  id: ID;
  userId: ID;
  type: NotificationType;
  title: string;
  body: string;
  href?: string;
  createdAt: ISODate;
  read: boolean;
}

export type Channel = "in_app" | "email" | "sms";

export type NotificationPrefs = Record<
  "messages" | "bookings" | "reminders" | "payments" | "jobs" | "progress" | "marketing",
  Record<Channel, boolean>
>;

/* ─── Saved searches ────────────────────────────────────────────────────────── */

export type AlertFrequency = "instant" | "daily" | "weekly" | "off";

export interface SavedSearch {
  id: ID;
  userId: ID;
  kind: "tutors" | "jobs";
  label: string;
  query: Record<string, string>;
  frequency: AlertFrequency;
  createdAt: ISODate;
}

/* ─── Learning ──────────────────────────────────────────────────────────────── */

export interface LearningGoal {
  id: ID;
  learnerId: ID; // user id or child id
  tutorId: ID;
  subject: string;
  title: string;
  topics: { name: string; status: "not_started" | "in_progress" | "completed" }[];
  targetDate?: string;
  createdAt: ISODate;
}

export interface ProgressNote {
  id: ID;
  learnerId: ID;
  tutorId: ID;
  bookingId?: ID;
  body: string;
  rating?: 1 | 2 | 3 | 4 | 5; // understanding / confidence
  createdAt: ISODate;
}

export interface Homework {
  id: ID;
  learnerId: ID;
  tutorId: ID;
  subject: string;
  title: string;
  instructions: string;
  dueDate: string;
  status: "assigned" | "submitted" | "reviewed" | "overdue";
  /** `filePath` is where an attached file is kept in private storage. */
  submission?: { body: string; fileName?: string; filePath?: string; submittedAt: ISODate };
  feedback?: { body: string; grade?: string; at: ISODate };
  createdAt: ISODate;
}

/* ─── Money ─────────────────────────────────────────────────────────────────── */

/** How a learner pays at checkout. "wallet" spends the Study Credits held on their account. */
export type PayMethod = "card" | "upi" | "wallet";

/** One movement on a learner wallet: + for a top-up or a refund, − for a lesson. Amounts are cents (1 credit = 1 cent). */
export interface WalletTransaction {
  id: ID;
  userId: ID;
  deltaCents: Cents;
  /** Study Credits are kept per currency (normally just the learner's own). */
  currency: Currency;
  /** credit = platform credit given by TutorLink (tutor no-show, dispute decision). */
  kind: "top_up" | "lesson" | "refund" | "credit";
  description: string;
  bookingId?: ID;
  createdAt: ISODate;
}

export interface Payment {
  id: ID;
  bookingId?: ID;
  userId: ID;
  kind: "booking" | "subscription" | "lead_credits" | "study_credits";
  amountCents: Cents;
  currency: Currency;
  status: "succeeded" | "pending" | "failed" | "refunded" | "partially_refunded";
  description: string;
  createdAt: ISODate;
  method: string; // "Visa •••• 4242"
  /** Set for card / UPI payments taken through Stripe or Razorpay (refund rows carry the refund id too). */
  provider?: PaymentProvider;
  providerPaymentId?: string;
  providerOrderId?: string;
  providerRefundId?: string;
}

/** How a tutor is paid: a UPI ID, an Indian bank account (number + IFSC), or written instructions (other countries). */
export type PayoutMethod = "upi" | "bank" | "other";

export interface Payout {
  id: ID;
  tutorId: ID;
  amountCents: Cents;
  currency: Currency;
  status: "scheduled" | "in_transit" | "paid" | "failed";
  /** The day the money was sent (YYYY-MM-DD). */
  arrivalDate: string;
  createdAt: ISODate;
  /** Payouts sent by hand and recorded by staff: how it was sent, the bank / UPI reference and a note. */
  method?: PayoutMethod;
  reference?: string;
  note?: string;
  /** Why it was marked as not received (returned by the bank, wrong details…). */
  failureReason?: string;
  recordedBy?: ID;
}

/** Where a tutor wants their earnings sent. Only the tutor and staff who handle payments see it. */
export interface PayoutAccount {
  tutorId: ID;
  method: PayoutMethod;
  /** The name on the account. */
  accountHolder: string;
  upiId?: string;
  accountNumber?: string;
  ifsc?: string;
  bankName?: string;
  /** "other": how to pay them (PayPal email, IBAN and SWIFT…). */
  details?: string;
  updatedAt: ISODate;
}

export interface LeadTransaction {
  id: ID;
  tutorId: ID;
  delta: number; // + purchase, - spend
  reason: string;
  createdAt: ISODate;
}

/* ─── Trust & safety ────────────────────────────────────────────────────────── */

export interface Report {
  id: ID;
  reporterId: ID;
  targetType: "user" | "tutor" | "message" | "review" | "requirement";
  targetId: ID;
  reason: string;
  details: string;
  /** A reported message: its conversation, who wrote it and its text, kept so staff can see what was reported. */
  conversationId?: ID;
  senderId?: ID;
  quote?: string;
  status: "open" | "reviewing" | "actioned" | "dismissed";
  createdAt: ISODate;
}

/**
 * A message, note or file that was stopped because it contained contact details (Admin → Chat safety).
 * Only a masked excerpt is kept: the phone number, email or handle itself is never stored.
 */
/** A temporary restriction in a live class: the person's audio doesn't reach the others until endsAt. */
export interface ClassRestriction {
  id: ID;
  bookingId: ID;
  userId: ID;
  kind: "audio";
  reason: string;
  startsAt: ISODate;
  endsAt: ISODate;
  /** Lifted early by staff, or ended ("system"). */
  liftedAt?: ISODate;
  liftedBy?: string;
  createdAt: ISODate;
}

/** "This wasn't contact details": asking staff to review a catch or a class restriction. */
export interface SafetyAppeal {
  id: ID;
  userId: ID;
  flagId?: ID;
  restrictionId?: ID;
  note: string;
  status: "open" | "accepted" | "rejected";
  decidedBy?: ID;
  decidedAt?: ISODate;
  decisionNote?: string;
  createdAt: ISODate;
}

export interface ContactFlag {
  id: ID;
  /** Who tried to send it. */
  userId: ID;
  channel: "chat" | "homework" | "lesson" | "profile";
  /** text / file; in the live classroom: speech (said out loud), board (drawn on the whiteboard), screen (on a shared screen). */
  source: "text" | "file" | "speech" | "board" | "screen" | "camera";
  /** The conversation, homework or tutor profile it was meant for. */
  contextId?: ID;
  /** The person who would have received it (user id, or tutor id for a tutor). */
  recipientId?: ID;
  kinds: ("phone" | "email" | "social" | "link" | "request" | "address")[];
  excerpt: string;
  fileName?: string;
  /** How it was found: the built-in rules (text), OCR, a QR code, Gemini, or speech recognition. */
  detector?: "rules" | "ocr" | "qr" | "ai" | "speech";
  /** A blocked file's SHA-256: once staff accept an appeal (status dismissed), the same file can be sent. */
  fileHash?: string;
  /** dismissed = not contact details after all (a false positive); it no longer counts. */
  status: "open" | "actioned" | "dismissed";
  reviewedBy?: ID;
  reviewedAt?: ISODate;
  createdAt: ISODate;
}

export type DisputeStatus =
  | "open"
  | "under_review"
  | "awaiting_information"
  | "resolved"
  | "rejected"
  | "escalated";

export interface Dispute {
  id: ID;
  bookingId: ID;
  openedBy: ID;
  reason:
    | "missed_session"
    | "tutor_no_show"
    | "student_no_show"
    | "service_issue"
    | "payment_issue"
    | "refund_issue"
    | "other";
  details: string;
  /** `staffOnly`: the file shows contact details, so only staff (and the uploader) can open it. */
  evidence: { name: string; sizeKb: number; path?: string; staffOnly?: boolean }[];
  status: DisputeStatus;
  resolution?: { outcome: "full_refund" | "partial_refund" | "credit" | "no_refund"; amountCents: Cents; note: string };
  adminNotes: { by: ID; body: string; at: ISODate }[];
  createdAt: ISODate;
  updatedAt: ISODate;
}

export interface VerificationRequest {
  id: ID;
  tutorId: ID;
  kind: VerificationKind;
  status: VerificationStatus;
  documents: { name: string; sizeKb: number; path?: string }[];
  submittedAt: ISODate;
  reviewedBy?: ID;
  reviewedAt?: ISODate;
  note?: string;
  expiresAt?: ISODate;
}

export interface AuditLog {
  id: ID;
  actorId: ID;
  action: string; // "booking.transition", "verification.approve" ...
  targetType: string;
  targetId: ID;
  meta?: Record<string, string | number | boolean | null>;
  createdAt: ISODate;
}

export interface FeatureFlag {
  key: string;
  label: string;
  description: string;
  enabled: boolean;
  rolloutPercent: number; // 0-100
}

export interface Coupon {
  id: ID;
  code: string;
  kind: "percent" | "fixed";
  value: number; // percent (0-100) or cents
  /** A fixed amount (and the minimum) is in this currency; percentage codes without one work in any currency. */
  currency?: Currency;
  minPurchaseCents: Cents;
  maxRedemptions: number;
  redemptions: number;
  expiresAt: ISODate;
  firstBookingOnly: boolean;
  active: boolean;
}

export interface Subscription {
  /** A plan id from Admin → Plans & credits ("free" is Starter). */
  plan: string;
  status: "active" | "past_due" | "canceled";
  renewsAt?: ISODate;
}
