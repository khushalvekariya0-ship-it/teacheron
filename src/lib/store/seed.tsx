"use client";

import * as React from "react";
import type { Requirement, Review, Subject, Tutor } from "@/lib/types";
import { defaultSummary, rememberSubjects } from "@/lib/data/catalog";
import type { BlogPostItem, FaqItem, TestimonialItem } from "@/lib/domain/data";

/*
 * Public data a page already had on the server when it rendered (from src/server/public.ts), handed to the
 * browser views until the store has loaded /api/state.
 *
 * Why: the store is empty on the server and on the first paint, so views that read only the store sent
 * skeletons to search engines and AI crawlers (which don't run JavaScript) and to every visitor until
 * /api/state answered. With a seed, the server HTML carries the real tutors, reviews, jobs and answers,
 * and the first client render shows the same thing (no hydration mismatch). Once the store is loaded it
 * takes over, as before.
 *
 * Seeds nest: an inner <PublicSeed> adds to (and overrides) what an outer one provides.
 */

export interface PublicSeedData {
  /** Listed tutors, with rating and review count from published reviews (listedTutors()). */
  tutors?: Tutor[];
  /** Published reviews of the seeded tutors. */
  reviews?: Review[];
  /** Published jobs. */
  requirements?: Requirement[];
  faqs?: FaqItem[];
  testimonials?: TestimonialItem[];
  blogPosts?: BlogPostItem[];
  /** Topics the records above mention that the built-in subject list lacks (seedSubjects()), so they show by name. */
  subjects?: Subject[];
}

const SeedContext = React.createContext<PublicSeedData>({});

export function PublicSeed({ data, children }: { data: PublicSeedData; children: React.ReactNode }) {
  // Before the children render, on the server too, so the names resolve there (subjectName). Topic names
  // are public and the same for everyone, so keeping them in the catalog's lookup is safe on a server.
  if (data.subjects?.length) rememberSubjects(data.subjects.map((s) => (s.summary ? s : { ...s, summary: defaultSummary(s.name) })));
  const parent = React.useContext(SeedContext);
  const value = React.useMemo(() => ({ ...parent, ...data }), [parent, data]);
  return <SeedContext.Provider value={value}>{children}</SeedContext.Provider>;
}

export function useSeed(): PublicSeedData {
  return React.useContext(SeedContext);
}
