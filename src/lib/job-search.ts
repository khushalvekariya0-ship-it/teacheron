import type { Level, Requirement, TeachingMode } from "@/lib/types";
import { LEVELS, getSubject, gradeToLevel, subjectName } from "@/lib/data/catalog";
import { distanceMiles, resolveLocation, type GeoPoint } from "@/lib/data/geo";

/*
 * URL contract and filters for student jobs. Used by the job board, saved searches and job alerts
 * (src/server/search-alerts.ts), so an alert is only ever sent for a job the search itself would show.
 */

export type JobSortKey = "newest" | "budget" | "closest" | "match";
export type PostedWithin = "1" | "3" | "7" | "30";

export interface JobFilters {
  q?: string;
  subject?: string;
  level?: Level;
  mode?: TeachingMode;
  location?: string;
  radius: number;
  minBudget?: number; // whole units
  posted?: PostedWithin;
  sort: JobSortKey;
}

export const RADIUS_CHOICES = [5, 10, 25, 50];
export const DEFAULT_RADIUS = 25;
export const POSTED_OPTIONS: { value: PostedWithin; label: string }[] = [
  { value: "1", label: "Last 24 hours" },
  { value: "3", label: "Last 3 days" },
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
];

export function parseJobFilters(p: URLSearchParams): JobFilters {
  const subject = p.get("subject") ?? undefined;
  const level = p.get("level") as Level | null;
  const mode = p.get("mode");
  const radius = Number(p.get("radius"));
  const minBudget = Number(p.get("minBudget"));
  const posted = p.get("posted") as PostedWithin | null;
  const sort = p.get("sort") as JobSortKey | null;
  return {
    q: p.get("q")?.trim() || undefined,
    subject: subject && getSubject(subject) ? subject : undefined,
    level: level && LEVELS.some((l) => l.value === level) ? level : undefined,
    mode: mode === "online" || mode === "in_person" ? mode : undefined,
    location: p.get("location")?.trim() || undefined,
    radius: RADIUS_CHOICES.includes(radius) ? radius : DEFAULT_RADIUS,
    minBudget: minBudget > 0 ? minBudget : undefined,
    posted: posted && POSTED_OPTIONS.some((o) => o.value === posted) ? posted : undefined,
    sort: sort && ["newest", "budget", "closest", "match"].includes(sort) ? sort : "newest",
  };
}

type JobPlace = Pick<Requirement, "country" | "zip" | "city" | "state" | "lat" | "lng">;

/** The job's approximate position: from its ZIP or city in the US, elsewhere the city's saved map position. */
export function jobPoint(req: JobPlace): GeoPoint | null {
  if (req.country && req.country !== "US") return req.lat != null && req.lng != null ? { lat: req.lat, lng: req.lng, label: req.city } : null;
  if (req.zip) {
    const p = resolveLocation(req.zip);
    if (p) return p;
  }
  return req.city ? resolveLocation(`${req.city}${req.state ? `, ${req.state}` : ""}`) : null;
}

export function jobDistance(req: JobPlace, from: GeoPoint | null): number | null {
  if (!from) return null;
  const p = jobPoint(req);
  return p ? Math.round(distanceMiles(from, p) * 10) / 10 : null;
}

export const jobFilterPoint = (f: JobFilters): GeoPoint | null => (f.location ? resolveLocation(f.location) : null);

/** Whether a job passes the filters. `point` is jobFilterPoint(filters), worked out once for a whole list. */
export function jobMatches(j: Requirement, f: JobFilters, point: GeoPoint | null, now: number): boolean {
  if (f.q) {
    const hay = [j.title, j.objectives, j.details, j.preferences, subjectName(j.subject), j.city, j.state, ...(j.learningSupport ?? [])].join(" ").toLowerCase();
    if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))) return false;
  }
  if (f.subject && j.subject !== f.subject) return false;
  if (f.level && gradeToLevel(j.grade) !== f.level) return false;
  if (f.mode && !j.modes.includes(f.mode)) return false;
  // Online-capable jobs can be taught from anywhere unless the tutor asks for in-person only.
  if (point && (f.mode === "in_person" || !j.modes.includes("online"))) {
    const distance = jobDistance(j, point);
    if (distance == null || distance > f.radius) return false;
  }
  if (f.minBudget && j.budgetMaxCents < f.minBudget * 100) return false;
  if (f.posted && now - new Date(j.publishedAt ?? j.createdAt).getTime() > Number(f.posted) * 86_400_000) return false;
  return true;
}
