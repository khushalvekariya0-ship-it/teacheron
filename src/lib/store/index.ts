"use client";

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Message, Role, SignInMethods } from "@/lib/types";
import { openCheckout, type CheckoutKind, type CheckoutOrder } from "@/lib/checkout";
import type { DomainActions } from "@/lib/domain/actions";
import { emptyData, fail, ok, type ClientConfig, type Data, type Result } from "@/lib/domain/data";
import { DEFAULT_FLAGS, DEFAULT_POLICY } from "@/lib/data/platform";
import { DEFAULT_SUBJECTS, DEFAULT_SUBJECT_CATEGORIES, buildCatalog, setLiveCatalog } from "@/lib/data/catalog";
import { SITE } from "@/lib/site";
import { setContactRules } from "@/lib/domain/contact";
import { readContactSafety, rulesOf } from "@/lib/safety-settings";

/*
 * The browser's copy of what the signed-in viewer may see, filled from the server (GET /api/state).
 * Every action is sent to the server (POST /api/actions), which checks permissions and business
 * rules inside a database transaction and answers with the result and the refreshed state. Nothing
 * here can change data on its own — the server decides.
 *
 * Only UI preferences (the compare tray) are kept in this browser.
 */

export type { Result } from "@/lib/domain/data";
export { DEFAULT_NOTIFICATION_PREFS, emptyStudentProfile, maskContactInfo, resolveTutor } from "@/lib/domain/data";
export type { CreateBookingInput, TutorOnboardingDraft } from "@/lib/domain/data";

type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<R> : never };
type ServerActions = Async<DomainActions>;

export interface SignUpInput {
  role: Extract<Role, "student" | "parent" | "tutor">;
  firstName: string;
  lastName: string;
  email: string;
  password: string;
  /** ISO country code ("US", "IN"). */
  country?: string;
  zip?: string;
  ageBand?: "18+" | "13-17";
  /** A parent or tutor confirms being 18 or older. */
  adult?: boolean;
  parentEmail?: string;
  /** A student's class or level (Grade value). */
  grade?: string;
  /** A tutor's years of teaching experience. */
  experienceYears?: number;
  next?: string;
}

export interface SignUpOutcome {
  needsConfirmation: boolean;
  /** How the email is confirmed: a 6-digit code typed on the site, or a link from Supabase's email. */
  verifyBy?: "code" | "link";
  email?: string;
  consent?: { sent: boolean; error?: string };
}

interface ClientOnly {
  hydrated: boolean;
  /** The first load of the site's data didn't arrive: pages that need an account offer to try again. */
  loadFailed: boolean;
  setHydrated(): void;
  /** Which backend services are connected (from the server). */
  config: ClientConfig;
  /** Tutors in the compare tray (kept in this browser only). */
  compare: string[];
  toggleCompare(tutorId: string): Result<boolean>;
  clearCompare(): void;
  /** Reloads everything from the server. */
  refresh(): Promise<void>;
  /**
   * Loads the latest messages of one conversation (GET /api/chat?messages=1) and adds the new ones, without
   * reloading everything: the live classroom, when the other side says a message was just saved.
   */
  loadChat(conversationId: string): Promise<void>;
  /**
   * The whole subject catalog, for Admin → Subjects only (everyone's state carries part of it).
   * `edits` is the catalogEdits it was loaded at; a catalog change makes it stale.
   */
  adminCatalog: { edits: number; data: Data["catalog"] } | null;
  /** Counts saves that changed the catalog, so the admin copy knows to reload. */
  catalogEdits: number;
  loadAdminCatalog(): Promise<void>;
  catalogChanged(): void;
  // Sign-in (Supabase Auth through /api/auth)
  /** With two-step login on, `mfaRequired` is true and verifyMfa() must follow. */
  signIn(email: string, password: string): Promise<Result<{ firstName: string; role: Role; mfaRequired?: boolean }> & { code?: string }>;
  /** True when the browser is signed in with a password but still owes a two-step code. */
  mfaRequired: boolean;
  /**
   * Enter a code from the authenticator app: after the password, or to finish setting it up (with factorId);
   * finishing setup also returns the 10 backup codes, shown once.
   */
  verifyMfa(code: string, factorId?: string): Promise<Result<{ firstName: string; role: Role; recoveryCodes?: string[] }>>;
  /** Starts two-step login: returns the QR code and secret to add to an authenticator app. */
  enrollMfa(): Promise<Result<{ factorId: string; qrCode: string; secret: string }>>;
  disableMfa(code: string): Promise<Result>;
  /** New backup codes (confirmed with the app's code); the old ones stop working. */
  newRecoveryCodes(code: string): Promise<Result<{ recoveryCodes: string[] }>>;
  /** Lost phone: a backup code instead of the app's code, after the password. Turns two-step login off. */
  recoverMfa(code: string): Promise<Result<{ firstName?: string; role?: Role; signInAgain?: boolean }>>;
  /** An administrator clears another account's two-step login (lost phone and backup codes). */
  resetStaffMfa(userId: string): Promise<Result>;
  signUp(input: SignUpInput): Promise<Result<SignUpOutcome>>;
  /** Signs out of this browser, or of every device with `everywhere`. */
  logout(everywhere?: boolean): Promise<void>;
  requestPasswordReset(email: string): Promise<Result>;
  /** The 6-digit code from the reset email, swapped for a link token that opens /reset-password. */
  verifyResetCode(email: string, code: string): Promise<Result<{ token: string }>>;
  /** Whether a reset link (its token) still works: "valid", "expired", "used", "replaced" (a newer email was sent) or "invalid". */
  checkResetLink(token: string): Promise<Result<{ status: "valid" | "expired" | "used" | "replaced" | "invalid" }>>;
  /** Sets a new password from a reset link. Afterwards the person signs in with it. */
  resetPassword(token: string, password: string): Promise<Result>;
  changePassword(current: string, next: string): Promise<Result>;
  /** An account made with Google / Facebook / Apple sets its first password (no current one to enter). */
  setPassword(next: string): Promise<Result>;
  /** Disconnects a Google / Facebook / Apple sign-in; answers with the account's sign-in methods. */
  unlinkSignIn(identityId: string): Promise<Result<SignInMethods>>;
  /** Changing the sign-in email: the password (when the account has one), then a code sent to the new address. */
  startEmailChange(email: string, password?: string): Promise<Result<{ email: string }> & { code?: string }>;
  confirmEmailChange(code: string): Promise<Result<{ email: string }>>;
  resendConfirmation(email: string): Promise<Result>;
  /** Checks the 6-digit sign-up code on the server and confirms the email (doesn't sign in). */
  verifyEmail(email: string, code: string, password: string): Promise<Result>;
  /**
   * A Google / Facebook / Apple sign-in attached to an existing account waits for the code emailed to that
   * account (`linkRequired`); confirmLink() enters it, cancelLink() removes that sign-in method instead.
   */
  linkRequired: { provider: string; email: string } | null;
  confirmLink(code: string): Promise<Result<{ mfaRequired?: boolean; role?: Role; needsRole?: boolean }>>;
  resendLinkCode(): Promise<Result>;
  cancelLink(): Promise<Result>;
  /** A first-time social account chooses its role (once). `next` is where its setup continues. */
  completeSignup(input: { role: "student" | "parent" | "tutor"; ageBand?: "18+" | "13-17" | "under13"; parentEmail?: string; adult?: boolean; country: string; zip?: string; grade?: string; experienceYears?: number; terms: true; next?: string }): Promise<Result<{ next: string; consent?: { sent: boolean; error?: string } }> & { deleted?: boolean }>;
  /** A social account without an email adds one: a code goes to it, then finishAddEmail() confirms it. */
  startAddEmail(email: string): Promise<Result>;
  finishAddEmail(code: string): Promise<Result>;
  /** Sends the approval email again; with an address, corrects the parent's email first. */
  resendParentalConsent(parentEmail?: string): Promise<Result>;
  /**
   * Pays with Razorpay (UPI, cards…): the server makes the order for the exact amount, Razorpay's window
   * takes the payment, the server checks it and does what was paid for (books the lesson, adds credits…).
   * `free`: nothing was owed, so do it the normal way. The result's `code` is "cancelled" when the window
   * was closed.
   */
  payOnline(kind: CheckoutKind, payload: Record<string, unknown>): Promise<Result<{ free?: boolean; resultId?: string | null }>>;
}

export type AppState = Data & ServerActions & ClientOnly;

export const STORE_KEY = "tutorlink-ui";

const DEFAULTS = {
  flags: DEFAULT_FLAGS,
  policy: DEFAULT_POLICY,
  platformFeeBps: SITE.platformFeeBps,
  catalog: { categories: DEFAULT_SUBJECT_CATEGORIES, subjects: DEFAULT_SUBJECTS },
};

const OFFLINE = "We couldn't reach the server. Check your connection and try again.";

/** Names of the server actions, so each gets a client wrapper. */
const ACTIONS: (keyof DomainActions)[] = [
  "updateMe", "saveStudentProfile", "deleteMyAccount", "toggleFavorite", "saveSearch", "updateSavedSearch", "deleteSavedSearch", "toggleSavedJob",
  "saveRequirementDraft", "publishRequirement", "setRequirementStatus", "deleteRequirement", "applyToJob", "setApplicationStatus", "createBooking",
  "transitionBooking", "rescheduleBooking", "requestReschedule", "answerRescheduleRequest", "suggestRescheduleTime", "answerTutorMove", "acceptWeeklyLessons", "setLessonVideo", "removeLessonVideo", "setLessonRecording", "setMeetingPlace", "validateCoupon", "topUpWallet", "submitReview", "claimFreeTutorSwitch", "respondToReview", "startConversation", "sendMessage",
  "markConversationRead", "toggleBlock", "report", "markNotificationRead", "markAllNotificationsRead", "markSectionRead", "setNotificationPref", "saveChild", "removeChild",
  "addProgressNote", "assignHomework", "submitHomework", "reviewHomework", "setTopicStatus", "addGoal", "updateTutorProfile", "setAvailability",
  "setExceptions", "setBookingRules", "setTrial", "saveOnboarding", "submitOnboarding", "submitVerification", "buyCredits", "changePlan", "savePayoutAccount", "recordPayout", "markPayoutFailed", "openDispute",
  "addDisputeNote", "setDisputeStatus", "resolveDispute", "reviewVerification", "setUserStatus", "setReportStatus", "moderateReview", "setFlag",
  "updatePolicy", "setPlatformFee", "savePlan", "deletePlan", "movePlan", "saveCreditPack", "deleteCreditPack", "saveCoupon", "saveSubjectArea", "deleteSubjectArea", "saveSubject", "deleteSubject", "moveCatalogItem",
  "loadStarterCatalog", "addListSubjects", "logConversationAccess", "contactLearner", "warnChatUser", "restrictChat", "setContactFlagStatus", "requestChatUnlock", "declineChatUnlock", "setStaffAccess", "saveContactSafety", "appealContactFlag", "decideAppeal", "updateUserDetails", "deleteAccount", "setTutorListing", "takeDownRequirement", "sendAnnouncement", "saveBlogPost", "deleteBlogPost", "saveFaq", "deleteFaq", "moveFaq", "saveTestimonial", "deleteTestimonial",
];
/** Actions the scheduler or a public link run; the browser never calls them. */
const SERVER_ONLY = new Set<keyof DomainActions>(["confirmParentalConsent", "runScheduledJobs", "recordContactFlag", "expireVerification", "grantMonthlyCredits", "closeSuspendedAccount", "recordChargeback", "markPaymentFailed", "quoteBooking"]);

async function post(url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return { status: 0, body: null };
  }
}

const statusError = (status: number, body: Record<string, unknown> | null) =>
  typeof body?.error === "string" ? (body.error as string) : status === 429 ? "Too many attempts. Please wait a moment and try again." : OFFLINE;

/**
 * Fields a person can empty. A form says "empty" with `undefined`, which JSON would leave out, so the server
 * would keep the old value: text is sent as "" and everything else as null.
 */
const CLEARABLE: Partial<Record<keyof DomainActions, { arg: number; text?: string[]; other?: string[] | "all" }>> = {
  updateMe: { arg: 0, text: ["phone", "city", "state", "zip"] },
  updateTutorProfile: { arg: 0, text: ["photoUrl", "introVideoUrl"] },
  saveStudentProfile: { arg: 0, text: ["photoUrl"], other: ["age"] },
  saveChild: { arg: 0, text: ["notes"], other: ["birthYear"] },
  saveRequirementDraft: { arg: 0, other: ["minExperienceYears"] },
  saveOnboarding: { arg: 1, other: "all" },
};

function withCleared(name: keyof DomainActions, args: unknown[]): unknown[] {
  const rule = CLEARABLE[name];
  const value = rule && args[rule.arg];
  if (!rule || !value || typeof value !== "object") return args;
  const next = Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, v !== undefined ? v : rule.text?.includes(k) ? "" : rule.other === "all" || rule.other?.includes(k) ? null : v]),
  );
  return args.map((a, i) => (i === rule.arg ? next : a));
}

/** Saves that change the subject catalog (the server's list is in engine.ts). */
const CATALOG_ACTIONS = new Set<string>(["saveSubjectArea", "deleteSubjectArea", "saveSubject", "deleteSubject", "moveCatalogItem", "loadStarterCatalog", "addListSubjects"]);
const adminCatalogLoads = new Map<number, Promise<void>>();

export const useApp = create<AppState>()(
  persist(
    (set, get) => {
      /*
       * Answers can arrive out of order, and with a distant database a save takes a second or two.
       *   - A save's answer always includes that save, so it's shown, and it outranks every background
       *     refresh that started before it arrived (unless a newer save's answer is already shown).
       *   - A background refresh is shown only if no save is on its way: it may have read the database
       *     before that save landed, and showing it would briefly undo what the person just did.
       *   - Otherwise the newest request wins.
       */
      let requested = 0;
      let applied = 0;
      let lastSave = 0;
      let saving = 0;
      let askedAgain = false;
      let loaded = false;
      const apply = (seq: number, body: Record<string, unknown> | null, isSave = false) => {
        // Everything goes out as one store update, and a value equal to the one shown keeps its old
        // object: only the parts of the page whose data really changed render again.
        const patch: Record<string, unknown> = {};
        const current = get() as unknown as Record<string, unknown>;
        const put = (key: string, value: unknown) => {
          const was = current[key];
          if (was !== value && (typeof value !== "object" || value === null || JSON.stringify(was) !== JSON.stringify(value))) patch[key] = value;
        };
        const send = () => {
          if (Object.keys(patch).length) set(patch as Partial<AppState>);
        };
        if (body?.config) put("config", body.config as ClientConfig);
        if (body && "mfaRequired" in body) put("mfaRequired", body.mfaRequired === true);
        if (body && "linkRequired" in body) put("linkRequired", (body.linkRequired as { provider: string; email: string } | null) ?? null);
        if (!body?.state) return send();
        if (isSave) {
          if (seq < lastSave) return send(); // an older save answered after a newer one
          lastSave = seq;
          applied = ++requested;
        } else {
          if (saving > 0 || seq < applied) return send();
          applied = seq;
        }
        const state = body.state as Data;
        // The page checks messages and speech with the same rules as the server.
        if (state.contactSafety) setContactRules(rulesOf(readContactSafety(state.contactSafety)));
        loaded = true;
        for (const [key, value] of Object.entries(state)) put(key, value);
        put("hydrated", true);
        put("loadFailed", false);
        send();
      };
      const inflight = new Map<string, Promise<unknown>>();

      const call = (name: keyof DomainActions, given: unknown[]): Promise<unknown> => {
        const args = withCleared(name, given);
        const key = `${name}:${JSON.stringify(args)}`;
        const running = inflight.get(key);
        if (running) return running; // a double click sends one request
        const seq = ++requested;
        saving++;
        const p = post("/api/actions", { action: name, args }).then(({ status, body }) => {
          apply(seq, body, true);
          const result = (body?.result as Result<unknown> | undefined) ?? fail(statusError(status, body));
          if (CATALOG_ACTIONS.has(name) && result.ok) set((s) => ({ catalogEdits: s.catalogEdits + 1 }));
          if (name === "logConversationAccess" && result.ok) {
            const released = result.data as Message[];
            set((s) => ({ messages: [...s.messages.filter((m) => !released.some((r) => r.id === m.id)), ...released] }));
          }
          return result;
        });
        inflight.set(key, p);
        void p.finally(() => {
          inflight.delete(key);
          saving--;
        });
        return p;
      };

      const serverActions = Object.fromEntries(
        ACTIONS.filter((a) => !SERVER_ONLY.has(a)).map((name) => [name, (...args: unknown[]) => call(name, args)]),
      ) as unknown as ServerActions;

      const auth = async <T,>(op: string, body: unknown): Promise<Result<T> & { code?: string }> => {
        const seq = ++requested;
        saving++;
        try {
          const { status, body: res } = await post(`/api/auth/${op}`, body);
          if (!res?.ok) return { ...fail(statusError(status, res)), ...(typeof res?.code === "string" ? { code: res.code } : {}) };
          apply(seq, res, true);
          return ok(res as T);
        } finally {
          saving--;
        }
      };

      return {
        ...emptyData(DEFAULTS),
        ...serverActions,
        hydrated: false,
        loadFailed: false,
        setHydrated: () => set({ hydrated: true }),
        adminCatalog: null,
        catalogEdits: 0,
        catalogChanged: () => set((s) => ({ catalogEdits: s.catalogEdits + 1 })),
        async loadAdminCatalog() {
          const edits = get().catalogEdits;
          const pending = adminCatalogLoads.get(edits);
          if (pending) return pending;
          const p = fetch("/api/admin/catalog", { cache: "no-store", credentials: "same-origin" })
            .then(async (res) => {
              if (!res.ok) return;
              const data = (await res.json()) as Data["catalog"];
              if (get().catalogEdits === edits) set({ adminCatalog: { edits, data } });
            })
            .catch(() => {})
            .finally(() => adminCatalogLoads.delete(edits));
          adminCatalogLoads.set(edits, p);
          return p;
        },
        config: { configured: true, paymentsEnabled: false, paymentProvider: null, uploads: true, email: true },
        mfaRequired: false,
        linkRequired: null,
        compare: [],
        toggleCompare(tutorId) {
          const list = get().compare;
          if (list.includes(tutorId)) {
            set({ compare: list.filter((x) => x !== tutorId) });
            return ok(false);
          }
          if (list.length >= 3) return fail("You can compare up to 3 tutors. Remove one to add another.");
          set({ compare: [...list, tutorId] });
          return ok(true);
        },
        clearCompare: () => set({ compare: [] }),
        async refresh() {
          const seq = ++requested;
          try {
            const res = await fetch("/api/state", { cache: "no-store", credentials: "same-origin" });
            const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
            apply(seq, body);
            if (res.ok && body) loaded = true;
            // A server that just started answered with a kept copy while it reads a new one: ask once more.
            if (body?.stale === true && !askedAgain) {
              askedAgain = true;
              setTimeout(() => void get().refresh(), 4000);
            }
          } catch {
            /* offline: keep what's shown */
          }
          set({ hydrated: true, loadFailed: !loaded });
        },
        async loadChat(conversationId) {
          try {
            const res = await fetch(`/api/chat?id=${encodeURIComponent(conversationId)}&messages=1`, { cache: "no-store", credentials: "same-origin" });
            if (!res.ok) return;
            const body = (await res.json().catch(() => null)) as { messages?: Message[] } | null;
            const fresh = (body?.messages ?? []).filter((m) => m.conversationId === conversationId);
            if (!fresh.length) return;
            // Saved copies replace what's shown (same id), new ones are added, in the order they were sent.
            set((s) => {
              const ids = new Set(fresh.map((m) => m.id));
              return { messages: [...s.messages.filter((m) => !ids.has(m.id)), ...fresh].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
            });
          } catch {
            /* offline: the next full refresh brings it */
          }
        },

        async signIn(email, password) {
          const r = await auth<{ user: { firstName: string; role: Role }; mfaRequired?: boolean }>("sign-in", { email, password });
          if (r.ok) set({ mfaRequired: !!r.data.mfaRequired, linkRequired: (r.data as { linkRequired?: { provider: string; email: string } }).linkRequired ?? null });
          return r.ok ? ok({ ...r.data.user, mfaRequired: !!r.data.mfaRequired }) : r;
        },
        async verifyMfa(code, factorId) {
          const r = await auth<{ user: { firstName: string; role: Role }; recoveryCodes?: string[] }>("mfa-verify", { code, factorId });
          if (r.ok) set({ mfaRequired: false });
          return r.ok ? ok({ ...r.data.user, recoveryCodes: r.data.recoveryCodes }) : r;
        },
        async newRecoveryCodes(code) {
          const r = await auth<{ recoveryCodes: string[] }>("mfa-new-codes", { code });
          return r.ok ? ok({ recoveryCodes: r.data.recoveryCodes }) : r;
        },
        async recoverMfa(code) {
          const r = await auth<{ user?: { firstName: string; role: Role }; signInAgain?: boolean }>("mfa-recover", { code });
          if (r.ok) set({ mfaRequired: false });
          return r.ok ? ok({ firstName: r.data.user?.firstName, role: r.data.user?.role, signInAgain: !!r.data.signInAgain }) : r;
        },
        async enrollMfa() {
          const r = await auth<{ factorId: string; qrCode: string; secret: string }>("mfa-enroll", {});
          return r.ok ? ok({ factorId: r.data.factorId, qrCode: r.data.qrCode, secret: r.data.secret }) : r;
        },
        disableMfa: async (code) => {
          const r = await auth("mfa-disable", { code });
          return r.ok ? ok(undefined) : r;
        },
        resetStaffMfa: async (userId) => {
          const r = await auth("mfa-reset", { userId });
          return r.ok ? ok(undefined) : r;
        },
        async signUp(input) {
          const timezone = (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone;
            } catch {
              return undefined;
            }
          })();
          const r = await auth<SignUpOutcome>("sign-up", { ...input, timezone });
          return r.ok ? ok({ needsConfirmation: !!r.data.needsConfirmation, verifyBy: r.data.verifyBy, email: r.data.email, consent: r.data.consent }) : r;
        },
        async logout(everywhere) {
          await auth("sign-out", { scope: everywhere === true ? "global" : "local" });
          set({ compare: [], mfaRequired: false, linkRequired: null });
        },
        requestPasswordReset: async (email) => {
          const r = await auth("forgot", { email });
          return r.ok ? ok(undefined) : r;
        },
        async verifyResetCode(email, code) {
          const r = await auth<{ token: string }>("reset-code", { email, code });
          return r.ok ? ok({ token: r.data.token }) : r;
        },
        async checkResetLink(token) {
          const r = await auth<{ status: "valid" | "expired" | "used" | "replaced" | "invalid" }>("reset-check", { token });
          return r.ok ? ok({ status: r.data.status }) : r;
        },
        async resetPassword(token, password) {
          const r = await auth("reset", { token, password });
          return r.ok ? ok(undefined) : r;
        },
        changePassword: async (current, next) => {
          const r = await auth("password", { current, next });
          return r.ok ? ok(undefined) : r;
        },
        setPassword: async (next) => {
          const r = await auth("password", { next });
          return r.ok ? ok(undefined) : r;
        },
        async unlinkSignIn(identityId) {
          const r = await auth<SignInMethods>("unlink", { identityId });
          return r.ok ? ok(r.data) : r;
        },
        async startEmailChange(email, password) {
          const r = await auth<{ email: string }>("change-email", { email, password });
          return r.ok ? ok({ email: r.data.email }) : r;
        },
        async confirmEmailChange(code) {
          const r = await auth<{ email: string }>("change-email-verify", { code });
          return r.ok ? ok({ email: r.data.email }) : r;
        },
        resendConfirmation: async (email) => {
          const r = await auth("resend", { email });
          return r.ok ? ok(undefined) : r;
        },
        verifyEmail: async (email, code, password) => {
          const r = await auth("verify-email", { email, code, password });
          return r.ok ? ok(undefined) : r;
        },
        confirmLink: async (code) => {
          const r = await auth<{ mfaRequired?: boolean; user?: { role: Role; needsRole?: boolean } }>("link-verify", { code });
          if (!r.ok) return r;
          set({ linkRequired: null, mfaRequired: !!r.data.mfaRequired });
          return ok({ mfaRequired: !!r.data.mfaRequired, role: r.data.user?.role, needsRole: r.data.user?.needsRole });
        },
        resendLinkCode: async () => {
          const r = await auth("link-resend", {});
          return r.ok ? ok(undefined) : r;
        },
        cancelLink: async () => {
          const r = await auth("link-cancel", {});
          if (r.ok) set({ linkRequired: null });
          return r.ok ? ok(undefined) : r;
        },
        completeSignup: async (input) => {
          const timezone = (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone;
            } catch {
              return undefined;
            }
          })();
          const r = await auth<{ next: string; consent?: { sent: boolean; error?: string }; deleted?: boolean }>("complete-signup", { ...input, timezone });
          return r.ok ? ok({ next: r.data.next, consent: r.data.consent }) : r;
        },
        startAddEmail: async (email) => {
          const r = await auth("add-email", { email });
          return r.ok ? ok(undefined) : r;
        },
        finishAddEmail: async (code) => {
          const r = await auth("add-email-verify", { code });
          return r.ok ? ok(undefined) : r;
        },
        resendParentalConsent: async (parentEmail) => {
          const r = await auth("consent", { parentEmail });
          return r.ok ? ok(undefined) : r;
        },
        async payOnline(kind, payload) {
          const start = await post("/api/pay/start", { kind, payload });
          const sr = start.body?.result as Result<CheckoutOrder | { free: true }> | undefined;
          if (!sr) return fail(statusError(start.status, start.body));
          if (!sr.ok) return sr;
          if ("free" in sr.data) return ok({ free: true });
          const order = sr.data;
          const paid = await openCheckout(order);
          if (!paid.ok) return { ...fail(paid.error), code: "cancelled" };
          const seq = ++requested;
          saving++;
          try {
            const { status, body } = await post("/api/pay/finish", { orderId: order.orderId, paymentId: paid.paymentId, signature: paid.signature });
            apply(seq, body, true);
            const r = body?.result as Result<{ resultId: string | null }> | undefined;
            if (!r) return fail(statusError(status, body));
            return r.ok ? ok({ resultId: r.data.resultId }) : r;
          } finally {
            saving--;
          }
        },
      };
    },
    {
      name: STORE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
      skipHydration: true,
      partialize: (s) => ({ compare: s.compare }) as unknown as AppState,
      merge: (persisted, current) => ({ ...current, compare: ((persisted as Partial<AppState> | undefined)?.compare ?? []).slice(0, 3) }),
    },
  ),
);

/* The catalog registry that plain modules read (getCatalog / subjectName) follows the store. */
const syncCatalog = (c: Data["catalog"]) => setLiveCatalog(buildCatalog(c.categories, c.subjects, c.counts));
syncCatalog(useApp.getState().catalog);
useApp.subscribe((state, prev) => {
  if (state.catalog !== prev.catalog) syncCatalog(state.catalog);
});
