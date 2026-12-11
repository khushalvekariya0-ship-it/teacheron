"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Booking, Review, Tutor, User } from "@/lib/types";
import type { Data } from "@/lib/domain/data";
import { useApp, resolveTutor } from "./index";
import { useSeed, type PublicSeedData } from "./seed";
import { isFlagOn } from "@/lib/flags";
import { asCurrency, currencyForCountry, sumByCurrency, type Currency } from "@/lib/money";
import { guessCountry } from "@/lib/location";
import { currentZoneName } from "@/lib/timezones";
import { buildCatalog, type Catalog } from "@/lib/data/catalog";
import type { Pricing } from "@/lib/data/platform";

/*
 * IMPORTANT (zustand v5): a selector passed to `useApp` must return a stable reference — a slice of
 * state or a primitive. Never build new arrays/objects inside the selector; select raw slices and
 * derive with useMemo (as below) or use `useShallow` from "zustand/react/shallow".
 */

export function useHydrated(): boolean {
  return useApp((s) => s.hydrated);
}

export function useSession(): User | null {
  const users = useApp((s) => s.users);
  const id = useApp((s) => s.sessionUserId);
  const hydrated = useHydrated();
  return useMemo(() => (hydrated ? users.find((u) => u.id === id) ?? null : null), [users, id, hydrated]);
}

/**
 * A public list the page was rendered with (see seed.tsx) until the store has loaded — or when it came
 * back without any (the server couldn't be reached) — then the store's own.
 */
function useSeeded<K extends keyof PublicSeedData & keyof Data>(key: K): Data[K] {
  const all = useApp((s) => s[key]) as Data[K];
  const hydrated = useHydrated();
  const seed = useSeed()[key] as Data[K] | undefined;
  return seed && (!hydrated || all.length === 0) ? seed : all;
}

/** All published reviews the viewer can see. */
export function useReviews(): Review[] {
  const all = useSeeded("reviews");
  return useMemo(() => all.filter((r) => r.status === "published"), [all]);
}

/** Website content (Admin → Content): FAQs, testimonials and blog posts, drafts included for content staff. */
export function useFaqs(): Data["faqs"] {
  return useSeeded("faqs");
}
export function useTestimonials(): Data["testimonials"] {
  return useSeeded("testimonials");
}
export function useBlogPosts(): Data["blogPosts"] {
  return useSeeded("blogPosts");
}

/** Jobs the viewer can see: the published job board, plus their own and the ones they applied to or saved. */
export function useRequirements(): Data["requirements"] {
  return useSeeded("requirements");
}

/**
 * The subject catalog as edited in Admin → Catalog: shown areas and subjects in order, plus lookups.
 * Use this in components that list subjects so they update when an admin adds or edits one.
 */
export function useCatalog(): Catalog {
  const raw = useApp((s) => s.catalog);
  return useMemo(() => buildCatalog(raw.categories, raw.subjects, raw.counts), [raw]);
}

/**
 * Whether useTutors() answers with the tutors the server rendered this page with (src/lib/store/seed.tsx):
 * until the store has loaded tutors. A page may seed only the tutors it shows, so figures over "all
 * tutors" come from the server too while this is true.
 */
export function useTutorsFromSeed(): boolean {
  const hydrated = useHydrated();
  const loaded = useApp((s) => s.registeredTutors.length > 0);
  return useSeed().tutors !== undefined && (!hydrated || !loaded);
}

/** Every tutor the viewer can see, with ratings computed from published reviews. */
export function useTutors(): Tutor[] {
  const overrides = useApp((s) => s.tutorOverrides);
  const registered = useApp((s) => s.registeredTutors);
  const reviews = useReviews();
  const fromSeed = useTutorsFromSeed();
  const seed = useSeed().tutors;
  return useMemo(() => {
    // Until the store has loaded: the tutors the server rendered this page with (rating and count included).
    if (seed && fromSeed) return seed;
    const byTutor = new Map<string, number[]>();
    for (const r of reviews) byTutor.set(r.tutorId, [...(byTutor.get(r.tutorId) ?? []), r.rating]);
    return registered.map((t) => {
      const merged = resolveTutor({ tutorOverrides: overrides, registeredTutors: registered }, t.id)!;
      const ratings = byTutor.get(t.id) ?? [];
      return {
        ...merged,
        reviewCount: ratings.length,
        rating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null,
      };
    });
  }, [overrides, registered, reviews, fromSeed, seed]);
}

/** Tutors families can discover: everyone except profiles staff have hidden from search. */
export function useListedTutors(): Tutor[] {
  const tutors = useTutors();
  return useMemo(() => tutors.filter((t) => !t.hidden), [tutors]);
}

export function useTutor(idOrSlug: string | undefined): Tutor | undefined {
  const tutors = useTutors();
  // A tutor listed moments ago can be missing from a visitor's store (its copy may be a few seconds older
  // than the page): the tutor the page was rendered with stands in, rather than "not found".
  const seeded = useSeed().tutors;
  return useMemo(() => {
    const match = (t: Tutor) => t.id === idOrSlug || t.slug === idOrSlug;
    return tutors.find(match) ?? seeded?.find(match);
  }, [tutors, seeded, idOrSlug]);
}

/** Feature flag for the current viewer, honoring gradual rollout percentages. */
/**
 * The bookings that block a tutor's times, for calendars and time pickers: the viewer's own bookings plus
 * other people's upcoming lessons, which arrive as busy times only (no names or details).
 */
export function useSlotBookings(): Booking[] {
  const bookings = useApp((s) => s.bookings);
  const busy = useApp((s) => s.tutorBusy);
  return useMemo(
    () =>
      busy?.length
        ? [...bookings, ...busy.map((x, i) => ({ id: `busy_${i}`, tutorId: x.tutorId, startUtc: x.startUtc, durationMin: x.durationMin, status: "confirmed" }) as Booking)]
        : bookings,
    [bookings, busy],
  );
}

export function useFlag(key: string): boolean {
  const flags = useApp((s) => s.flags);
  const userId = useApp((s) => s.sessionUserId);
  return useMemo(() => isFlagOn(flags, key, userId), [flags, key, userId]);
}

export function useCreditBalance(tutorId: string | undefined): number {
  const tx = useApp((s) => s.leadTransactions);
  return useMemo(() => (tutorId ? tx.filter((t) => t.tutorId === tutorId).reduce((a, t) => a + t.delta, 0) : 0), [tx, tutorId]);
}

/** Study Credits in the signed-in learner's wallet, in cents. 0 when signed out. */
/**
 * The viewer's Study Credits in one currency (minor units). Credits are kept per currency; without
 * `currency`, the viewer's own currency (from their country).
 */
export function useWalletBalance(currency?: Currency): number {
  const tx = useApp((s) => s.walletTransactions);
  const me = useSession();
  const want = currency ?? currencyForCountry(me?.country);
  return useMemo(() => (me ? tx.filter((t) => t.userId === me.id && asCurrency(t.currency) === want).reduce((a, t) => a + t.deltaCents, 0) : 0), [tx, me, want]);
}

/** Every currency the viewer holds Study Credits in, with the balance (most often just one). */
export function useWalletBalances(): { currency: Currency; amount: number }[] {
  const tx = useApp((s) => s.walletTransactions);
  const me = useSession();
  return useMemo(() => {
    if (!me) return [];
    const own = currencyForCountry(me.country);
    const sums = sumByCurrency(tx.filter((t) => t.userId === me.id).map((t) => ({ amount: t.deltaCents, currency: t.currency })));
    if (!sums.some((x) => x.currency === own)) sums.unshift({ currency: own, amount: 0 });
    return sums.sort((a, b) => (a.currency === own ? -1 : b.currency === own ? 1 : 0));
  }, [tx, me]);
}

/**
 * The currency to show the viewer for things that aren't a tutor's price (Study Credits, a job budget, price
 * filters): from their country when signed in, otherwise guessed from the device's time zone.
 */
/** Tutor plans and lead-credit packs with their prices (Admin → Plans & credits). */
export function usePricing(): Pricing {
  return useApp((s) => s.pricing);
}

/** The viewer's country: from their account when signed in, otherwise guessed from the device (the US until then). */
export function useViewerCountry(): string {
  const me = useSession();
  const hydrated = useHydrated();
  return me?.country ?? (hydrated ? guessCountry() : "US");
}

export function useViewerCurrency(): Currency {
  const country = useViewerCountry();
  return useMemo(() => currencyForCountry(country), [country]);
}

export function useUnreadNotifications(): number {
  const list = useApp((s) => s.notifications);
  const me = useSession();
  return useMemo(() => (me ? list.filter((n) => n.userId === me.id && !n.read).length : 0), [list, me]);
}

/** Unread messages across the current user's conversations. */
export function useUnreadMessages(): number {
  const convs = useApp((s) => s.conversations);
  const msgs = useApp((s) => s.messages);
  const me = useSession();
  return useMemo(() => {
    if (!me) return 0;
    const mine = convs.filter((c) => c.userId === me.id || (me.tutorId && c.tutorId === me.tutorId));
    const ids = new Set(mine.map((c) => c.id));
    const selfIds = new Set([me.id, me.tutorId].filter(Boolean));
    return msgs.filter((m) => ids.has(m.conversationId) && !selfIds.has(m.senderId) && !m.readAt).length;
  }, [convs, msgs, me]);
}

/** Ticks every `intervalMs` so countdowns and "starts in" labels stay current. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** The viewer's display time zone: their saved preference, else the browser's. */
const noopSubscribe = () => () => {};
/**
 * US-first: signed-out visitors see times in their browser's zone when it's a US zone, otherwise Eastern Time.
 * Signed-in users always get the zone saved on their account (editable in Settings).
 */
/**
 * The visitor's own time zone (any country), by its current name: Chrome in India says "Asia/Calcutta",
 * which is shown as Asia/Kolkata. Only a browser that gives none (or an unknown one) falls back to New York.
 */
let browserTz: string | undefined;
function readBrowserTz(): string {
  // Read once: React asks on every render of every component that shows times, and building Intl formats is slow.
  return (browserTz ??= computeBrowserTz());
}
function computeBrowserTz(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz || tz === "UTC" || tz === "Etc/UTC") return tz || "America/New_York";
    const name = currentZoneName(tz);
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name;
  } catch {
    return "America/New_York";
  }
}

export function useViewerTimezone(): string {
  const me = useSession();
  const browserTz = useSyncExternalStore(noopSubscribe, readBrowserTz, () => "America/New_York");
  return me?.timezone ?? browserTz;
}

/**
 * The whole catalog for Admin → Subjects: loaded from /api/admin/catalog when first needed and again
 * after a catalog change. Until it arrives this is the partial catalog, with `loading` set.
 */
export function useAdminCatalog(): Catalog & { loading: boolean } {
  const light = useCatalog();
  const edits = useApp((s) => s.catalogEdits);
  const admin = useApp((s) => s.adminCatalog);
  const load = useApp((s) => s.loadAdminCatalog);
  const fresh = admin && admin.edits === edits ? admin.data : null;
  useEffect(() => {
    if (!fresh) void load();
  }, [fresh, load]);
  // While a newer copy loads, the previous full one is closer to the truth than the partial catalog.
  const data = fresh ?? admin?.data ?? null;
  return useMemo(() => (data ? { ...buildCatalog(data.categories, data.subjects), loading: !fresh } : { ...light, loading: true }), [data, fresh, light]);
}
