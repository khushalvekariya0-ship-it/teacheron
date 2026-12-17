import "server-only";
import { cache } from "react";
import type { Requirement, Subject, SubjectCategory, Tutor } from "@/lib/types";
import { DEFAULT_CATALOG, buildCatalog, type Catalog } from "@/lib/data/catalog";
import type { BlogPostItem, FaqItem, TestimonialItem } from "@/lib/domain/data";
import { BLOG_POSTS, FAQS } from "@/lib/data/content";
import { DEFAULT_POLICY, readPricing, type BookingPolicy } from "@/lib/data/platform";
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

/** What stays with the tutor (and staff): their postal code, and their notes on blocked dates and special hours. */
export const withoutPrivateDetails = (t: Tutor): Tutor => ({
  ...t,
  zip: "",
  ...(t.exceptions?.some((e) => e.note) ? { exceptions: t.exceptions.map((e) => ({ date: e.date, type: e.type, ...(e.windows ? { windows: e.windows } : {}) })) } : {}),
});

/** Tutors shown publicly, with rating and review count from published reviews. Throws when the database can't be read. */
export async function readListedTutors(): Promise<Tutor[]> {
  const d = await db();
  // Listed: not hidden, and the tutor's account is active.
  const [active, stats] = await Promise.all([
    d.distinct("users", "tutor_id", { status: "active", tutor_id: { $type: "string" } }),
    d.aggregate<{ _id: string; avg_rating: number; n_reviews: number }>("reviews", [
      { $match: { status: "published" } },
      { $group: { _id: "$tutor_id", avg_rating: { $avg: "$rating" }, n_reviews: { $sum: 1 } } },
    ]),
  ]);
  const rows = await d.find("tutors", { hidden: { $ne: true }, id: { $in: active } }, { sort: { joined_at: 1 } });
  const byTutor = new Map(stats.map((r) => [r._id, r]));
  return rows.map((row) => {
    const r = byTutor.get(row.id as string);
    return {
      ...withoutPrivateDetails(fromRowWith<Tutor>(spec("tutors").cols, row)),
      rating: r?.n_reviews ? Math.round(Number(r.avg_rating) * 10) / 10 : null,
      reviewCount: Number(r?.n_reviews ?? 0),
    };
  });
}

/** The same for pages: none when the database can't be read. */
export const listedTutors = cache(() => safe<Tutor[]>([], readListedTutors));

/** Tutor plans and lead-credit packs with their prices, as set in Admin → Plans & credits. */
export const sitePricing = cache(() => safe(readPricing(undefined, SITE.platformFeeBps), loadPricing));

/** The booking rules as set in Admin → Settings: the pages state the rules that apply, not the built-in ones. */
export const sitePolicy = cache(() =>
  safe<BookingPolicy>(DEFAULT_POLICY, async () => ({ ...DEFAULT_POLICY, ...(((await (await db()).findOne("platform_settings", { key: "booking_policy" }, { projection: { value: 1 } }))?.value as Partial<BookingPolicy> | undefined) ?? {}) })),
);

export const tutorBySlug = cache(async (slug: string): Promise<Tutor | undefined> => (await listedTutors()).find((t) => t.slug === slug || t.id === slug));

/*
 * Whether a page's address points at something in the database, whatever its state. A page answers 404 only
 * when it doesn't: hidden tutors and closed or draft jobs aren't public, but their own people and admins
 * open them by the same links. When the database can't be read the answer is yes, so a short outage never
 * turns real pages into 404s.
 */
export const tutorExists = (slug: string) =>
  safe(true, async () => (await (await db()).findOne("tutors", { $or: [{ slug }, { id: slug }] }, { projection: { id: 1 } })) !== null);

export const requirementExists = (id: string) => safe(true, async () => (await (await db()).findOne("requirements", { id }, { projection: { id: 1 } })) !== null);

export const subjectExists = (slug: string) => safe(true, async () => (await (await db()).findOne("subjects", { slug }, { projection: { slug: 1 } })) !== null);

export const publishedRequirements = cache(() =>
  safe<Requirement[]>([], async () => {
    const rows = await (await db()).find("requirements", { status: "published" }, { sort: { published_at: -1 }, limit: 1000 });
    // The same as other visitors get: not which child it's for, nor the files.
    return rows.map((r) => ({ ...(spec("requirements").fromRow!(r) as Requirement), childId: undefined, attachments: undefined }));
  }),
);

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

/** Built once per copy of the rows: pages are rebuilt often, the catalog rarely changes. */
const builtCatalogs = new WeakMap<object, Catalog>();

/** The subject catalog as edited in Admin → Subjects (the built-in list before a database is connected). */
export const publicCatalog = cache(() =>
  safe(DEFAULT_CATALOG, async () => {
    const rows = await catalogRows(await db());
    const known = builtCatalogs.get(rows);
    if (known) return known;
    const { categories: cats, subjects: subs } = rows;
    const built = buildCatalog(cats.map((r) => spec("subject_categories").fromRow!(r) as SubjectCategory), subs.map((r) => spec("subjects").fromRow!(r) as Subject));
    builtCatalogs.set(rows, built);
    return built;
  }),
);
