import "server-only";
import { cache } from "react";
import type { Requirement, Review, Subject, SubjectCategory, Tutor } from "@/lib/types";
import { DEFAULT_CATALOG, buildCatalog } from "@/lib/data/catalog";
import type { BlogPostItem, FaqItem, TestimonialItem } from "@/lib/domain/data";
import { BLOG_POSTS, FAQS } from "@/lib/data/content";
import { readPricing } from "@/lib/data/platform";
import { SITE } from "@/lib/site";
import { db } from "./db";
import { catalogRows } from "./catalog-cache";
import { env } from "./env";
import { loadPricing } from "./pricing";
import { SPECS, fromRowWith } from "./tables";

/*
 * Read-only public data for server-rendered pages (metadata, JSON-LD, sitemap, landing-page figures).
 * The same rules as the browser state apply: only tutors with an active account, only published jobs
 * and published content. Before a database is connected these return the built-in content (and no
 * tutors or jobs), so the site still builds and renders.
 */

const spec = (table: string) => SPECS.find((s) => s.table === table)!;

async function safe<T>(fallback: T, run: () => Promise<T>): Promise<T> {
  if (!env.mongoUri) return fallback;
  try {
    return await run();
  } catch (e) {
    console.error("[public data]", (e as Error).message);
    return fallback;
  }
}

/*
 * Whether a record exists, for telling a real 404 from a page that can't be shown right now. Without a
 * database nothing exists beyond the built-in content; when the database can't be read, assume it exists,
 * so a hiccup never caches a "not found" page (ISR keeps a rendered page for up to a minute).
 */
async function exists(table: string, filter: Record<string, unknown>, key: string): Promise<boolean> {
  if (!env.mongoUri) return false;
  try {
    return !!(await (await db()).findOne(table, filter, { projection: { [key]: 1 } }));
  } catch (e) {
    console.error("[public data]", (e as Error).message);
    return true;
  }
}

/*
 * Every subject, city and profile page (and the sitemap) reads the listed tutors. While `next build`
 * renders its 500-odd pages, they share one copy for up to a minute (requests arriving meanwhile share one
 * read). A running site reads them afresh for each page it renders (once per render: `cache`), as before:
 * pages are rebuilt after a change (revalidatePath, from the actions route), and on Vercel that route runs
 * in a function of its own, so a forget from it could never reach a copy kept by the functions that
 * render the pages: a rebuilt page would show, and cache, tutors as they were before the change.
 *
 * The copy lives on globalThis, one per server process: Next compiles this file separately for pages and
 * for route handlers, and module variables would give each its own copy.
 */
const TUTORS_TTL_MS = 60_000;
type TutorsMemo = {
  copy: { at: number; tutors: Tutor[] } | null;
  read: { gen: number; promise: Promise<Tutor[]> } | null;
  gen: number;
};
const tutorsMemo = ((globalThis as unknown as { __tutorlinkListedTutors?: TutorsMemo }).__tutorlinkListedTutors ??= { copy: null, read: null, gen: 0 });

export function forgetListedTutors(): void {
  tutorsMemo.gen++;
  tutorsMemo.copy = null;
}

async function recentListedTutors(): Promise<Tutor[]> {
  const { copy, read, gen } = tutorsMemo;
  if (copy && Date.now() - copy.at < TUTORS_TTL_MS) return copy.tutors;
  if (read && read.gen === gen) return read.promise;
  const promise: Promise<Tutor[]> = readListedTutors()
    .then((tutors) => {
      if (tutorsMemo.gen === gen) tutorsMemo.copy = { at: Date.now(), tutors };
      return tutors;
    })
    .finally(() => {
      if (tutorsMemo.read?.promise === promise) tutorsMemo.read = null;
    });
  tutorsMemo.read = { gen, promise };
  return promise;
}

/** Tutors shown publicly, with rating and review count from published reviews. */
export const listedTutors = cache(() =>
  safe<Tutor[]>([], process.env.NEXT_PHASE === "phase-production-build" ? recentListedTutors : readListedTutors),
);

type ReviewStats = { _id: string; avg_rating: number; n_reviews: number };
const reviewStats = (match: Record<string, unknown>) => [
  { $match: { status: "published", ...match } },
  { $group: { _id: "$tutor_id", avg_rating: { $avg: "$rating" }, n_reviews: { $sum: 1 } } },
];

function listedTutor(row: Record<string, unknown>, r: ReviewStats | undefined): Tutor {
  return {
    ...fromRowWith<Tutor>(spec("tutors").cols, row),
    rating: r?.n_reviews ? Math.round(Number(r.avg_rating) * 10) / 10 : null,
    reviewCount: Number(r?.n_reviews ?? 0),
  };
}

async function readListedTutors(): Promise<Tutor[]> {
  const d = await db();
  // Listed: not hidden, and the tutor's account is active.
  const [active, stats] = await Promise.all([
    d.distinct("users", "tutor_id", { status: "active", tutor_id: { $type: "string" } }),
    d.aggregate<ReviewStats>("reviews", reviewStats({})),
  ]);
  const rows = await d.find("tutors", { hidden: { $ne: true }, id: { $in: active } }, { sort: { joined_at: 1 } });
  const byTutor = new Map(stats.map((r) => [r._id, r]));
  return rows.map((row) => listedTutor(row, byTutor.get(row.id as string)));
}

/** The same rules as readListedTutors, for one tutor (by slug or id). */
async function readListedTutor(slug: string): Promise<Tutor | undefined> {
  const d = await db();
  const row = await d.findOne("tutors", { hidden: { $ne: true }, $or: [{ slug }, { id: slug }] });
  if (!row) return undefined;
  const [active, stats] = await Promise.all([
    d.findOne("users", { status: "active", tutor_id: row.id }, { projection: { tutor_id: 1 } }),
    d.aggregate<ReviewStats>("reviews", reviewStats({ tutor_id: row.id })),
  ]);
  return active ? listedTutor(row, stats[0]) : undefined;
}

/**
 * One listed tutor read from the database now, not from the shared copy that may be a minute old. For
 * output kept much longer than that (the share image is kept for an hour), so it never keeps an old copy.
 */
export const freshListedTutor = cache((slug: string) => safe<Tutor | undefined>(undefined, () => readListedTutor(slug)));

/** Tutor plans and lead-credit packs with their prices, as set in Admin → Plans & credits. */
export const sitePricing = cache(() => safe(readPricing(undefined, SITE.platformFeeBps), loadPricing));

export const tutorBySlug = cache(async (slug: string): Promise<Tutor | undefined> => (await listedTutors()).find((t) => t.slug === slug || t.id === slug));

/**
 * A listed tutor as a signed-out visitor receives it from /api/state (src/server/snapshot.ts): until online
 * payments are connected, trial lessons are free to book, so they show as free. Use this for anything a
 * page hands to the browser (seeds, see src/lib/store/seed.tsx), so the first paint and the loaded page agree.
 */
export function asVisitorSees(t: Tutor): Tutor {
  return !env.paymentsEnabled && t.trial.priceCents ? { ...t, trial: { ...t.trial, priceCents: 0 } } : t;
}

/** Whether any tutor profile has this slug or id, listed or not: an unknown one is a real 404. */
export const tutorProfileExists = cache((slug: string) => exists("tutors", { $or: [{ slug }, { id: slug }] }, "id"));

/** Published reviews of one tutor, newest first (the profile shows them; the store has them all once loaded). */
export const publishedReviewsFor = cache((tutorId: string) =>
  safe<Review[]>([], async () =>
    (await (await db()).find("reviews", { tutor_id: tutorId, status: "published" }, { sort: { created_at: -1 }, limit: 200 })).map((r) => spec("reviews").fromRow!(r) as Review),
  ),
);

export const publishedRequirements = cache(() =>
  safe<Requirement[]>([], async () => {
    const rows = await (await db()).find("requirements", { status: "published" }, { sort: { published_at: -1 }, limit: 1000 });
    return rows.map((r) => spec("requirements").fromRow!(r) as Requirement);
  }),
);

/** Whether a job with this id exists at all (published or not): an unknown one is a real 404. */
export const requirementExists = cache((id: string) => exists("requirements", { id }, "id"));

/** Whether a subject the site shows has this slug (the catalog may be an older copy): an unknown or hidden one is a real 404. */
export const subjectShown = cache((slug: string) => exists("subjects", { slug, hidden: { $ne: true } }, "slug"));

const fallbackFaqs = (): FaqItem[] => FAQS.map((f, i) => ({ id: `faq_${String(i + 1).padStart(2, "0")}`, audience: f.audience, q: f.q, a: f.a, published: true }));
const fallbackPosts = (): BlogPostItem[] => BLOG_POSTS.map((p) => ({ ...p, status: "published" as const }));

export const publishedFaqs = cache(() =>
  safe<FaqItem[]>(fallbackFaqs(), async () => (await (await db()).find("faqs", { published: true }, { sort: { position: 1 } })).map((r) => spec("faqs").fromRow!(r) as FaqItem)),
);

export const publishedPosts = cache(() =>
  safe<BlogPostItem[]>(fallbackPosts(), async () =>
    (await (await db()).find("blog_posts", { status: "published" }, { sort: { published_on: -1 } })).map((r) => spec("blog_posts").fromRow!(r) as BlogPostItem),
  ),
);

export const publishedTestimonials = cache(() =>
  safe<TestimonialItem[]>([], async () =>
    (await (await db()).find("testimonials", { published: true, consent_confirmed: true }, { sort: { position: 1 } })).map((r) => spec("testimonials").fromRow!(r) as TestimonialItem),
  ),
);

/** The subject catalog as edited in Admin → Subjects (the built-in list before a database is connected). */
export const publicCatalog = cache(() =>
  safe(DEFAULT_CATALOG, async () => {
    const { categories: cats, subjects: subs } = await catalogRows(await db());
    return buildCatalog(cats.map((r) => spec("subject_categories").fromRow!(r) as SubjectCategory), subs.map((r) => spec("subjects").fromRow!(r) as Subject));
  }),
);

/**
 * For a page's seed (PublicSeed): the topics its records mention that the built-in subject list lacks, as
 * slug, name and area. Views name subjects from the browser's catalog, which on the server and before the
 * store loads is only the built-in list, so without these a card would show "organic-chemistry-ii".
 */
export async function seedSubjects(slugs: Iterable<string>): Promise<Subject[]> {
  const catalog = await publicCatalog();
  const out: Subject[] = [];
  for (const slug of new Set(slugs)) {
    const s = DEFAULT_CATALOG.bySlug[slug] ? undefined : catalog.bySlug[slug];
    // The summary is left out: the browser fills in the default one (see PublicSeed).
    if (s) out.push({ slug: s.slug, name: s.name, category: s.category, summary: "" });
  }
  return out;
}
