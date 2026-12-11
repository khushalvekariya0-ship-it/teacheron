import type { Level, Subject, Tutor } from "@/lib/types";
import { getCatalog, LEVELS } from "@/lib/data/catalog";
import { allMetros, distanceMiles, type Metro } from "@/lib/data/geo";
import type { Currency } from "@/lib/money";
import { rateSummary, type RateSummary } from "@/lib/search";

/*
 * Figures shown on public marketing pages, always computed from the tutors actually listed (passed in
 * by the page: listedTutors() on the server, useListedTutors() in the browser) — nothing is typed in by hand.
 */

export function tutorsForSubject(slug: string, tutors: Tutor[]): Tutor[] {
  return tutors.filter((t) => t.subjects.includes(slug));
}

/** Tutor cards a subject page shows; its server render seeds just these (src/app/(site)/subjects/[slug]/page.tsx). */
export const SUBJECT_PAGE_TUTORS = 8;

/** The figures a subject page shows for the tutors who teach it. */
export interface SubjectFacts {
  count: number;
  /** Hourly rates in the viewer's currency when tutors charge in it, otherwise the one most of them use. */
  range: RateSummary | null;
  freeTrials: number;
  online: number;
  inPerson: number;
  levels: Level[];
}

export function subjectFacts(tutors: Tutor[], currency: Currency): SubjectFacts {
  return {
    count: tutors.length,
    range: rateSummary(tutors, currency),
    freeTrials: tutors.filter((t) => t.trial.enabled && t.trial.priceCents === 0).length,
    online: tutors.filter((t) => t.modes.includes("online")).length,
    inPerson: tutors.filter((t) => t.modes.includes("in_person")).length,
    levels: LEVELS.filter((l) => tutors.some((t) => t.levels.includes(l.value))).map((l) => l.value),
  };
}

export function tutorCountBySubject(tutors: Tutor[]): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(getCatalog().subjects.map((s) => [s.slug, 0]));
  for (const t of tutors) for (const s of t.subjects) if (s in counts) counts[s] += 1;
  return counts;
}

/** Unique tutors who teach at least one subject in a category. */
export function tutorsInCategory(category: string, tutors: Tutor[]): Tutor[] {
  const slugs = new Set(getCatalog().subjects.filter((s) => s.category === category).map((s) => s.slug));
  return tutors.filter((t) => t.subjects.some((s) => slugs.has(s)));
}

export function subjectsInCategory(category: string): Subject[] {
  return getCatalog().subjects.filter((s) => s.category === category);
}

export function categoryName(slug: string): string {
  return getCatalog().categoryBySlug[slug]?.name ?? slug;
}

/** A small, stable number for a string (FNV-1a), to vary an order per page without randomness. */
function hashOf(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * Up to `max` neighbours of a subject in its area: those with tutors first (most tutors first), the rest in
 * an order that differs from page to page, so every topic in an area is linked from some other page.
 */
export function relatedSubjects(subject: Subject, subjects: Subject[], tutors: Tutor[], max = 8): Subject[] {
  const counts: Record<string, number> = {};
  for (const t of tutors) for (const s of t.subjects) counts[s] = (counts[s] ?? 0) + 1;
  const turn = hashOf(subject.slug);
  return subjects
    .filter((s) => s.category === subject.category && s.slug !== subject.slug)
    .map((s) => ({ s, n: counts[s.slug] ?? 0, order: (hashOf(s.slug) ^ turn) >>> 0 }))
    .sort((a, b) => b.n - a.n || a.order - b.order)
    .slice(0, max)
    .map((x) => x.s);
}

/** Subjects with at least one tutor — the only subject pages we ask search engines to index. */
export function indexableSubjects(tutors: Tutor[]): Subject[] {
  const counts = tutorCountBySubject(tutors);
  return getCatalog().subjects.filter((s) => counts[s.slug] > 0);
}

export interface NearbyTutor {
  tutor: Tutor;
  distance: number;
}

/**
 * Tutors who teach in person and whose own service radius covers the metro centroid.
 * Sorted by distance, then lessons completed — never by featured status or plan.
 */
export function inPersonTutorsForMetro(metro: Pick<Metro, "lat" | "lng">, tutors: Tutor[]): NearbyTutor[] {
  return tutors
    .filter((t) => t.modes.includes("in_person") && t.serviceRadiusMiles > 0)
    .map((t) => ({ tutor: t, distance: Math.round(distanceMiles(metro, t) * 10) / 10 }))
    .filter((r) => r.distance <= r.tutor.serviceRadiusMiles)
    .sort((a, b) => a.distance - b.distance || b.tutor.lessonsCompleted - a.tutor.lessonsCompleted || a.tutor.lastName.localeCompare(b.tutor.lastName, "en"));
}

export function onlineTutors(tutors: Tutor[]): Tutor[] {
  return tutors.filter((t) => t.modes.includes("online"));
}

/** Cities (built in, or a tutor's own) with at least one in-person tutor — the only location pages we index. */
export function indexableMetros(tutors: Tutor[]): Metro[] {
  return allMetros(tutors).filter((m) => inPersonTutorsForMetro(m, tutors).length > 0);
}

export function rateRange(tutors: Tutor[]): { min: number; max: number } | null {
  if (!tutors.length) return null;
  const rates = tutors.map((t) => t.hourlyRateCents);
  return { min: Math.min(...rates), max: Math.max(...rates) };
}

/** Median hourly rate in cents (lower middle for even counts, so it is always a real listed rate). */
export function medianRate(tutors: Tutor[]): number {
  const sorted = tutors.map((t) => t.hourlyRateCents).sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

export function trialStats(tutors: Tutor[]): { offering: number; free: number } {
  const offering = tutors.filter((t) => t.trial.enabled);
  return { offering: offering.length, free: offering.filter((t) => t.trial.priceCents === 0).length };
}

/** Stable ordering for public lists that must not favour paid or featured tutors. */
export function neutralOrder(tutors: Tutor[]): Tutor[] {
  return [...tutors].sort((a, b) => b.lessonsCompleted - a.lessonsCompleted || a.lastName.localeCompare(b.lastName, "en"));
}
