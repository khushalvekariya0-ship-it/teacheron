import "server-only";
import type { AlertFrequency, AppNotification, Requirement, SavedSearch, Tutor } from "@/lib/types";
import { buildCatalog, setLiveCatalog, subjectName } from "@/lib/data/catalog";
import { tutorShortName } from "@/lib/data/tutors";
import { jobFilterPoint, jobMatches, parseJobFilters } from "@/lib/job-search";
import { currencyForCountry } from "@/lib/money";
import { parseTutorSearch, searchTutors } from "@/lib/search";
import { db, duplicateIndex, nowIso, transaction, type Q } from "./db";
import { Loader } from "./load";
import { emailNotifications } from "./notify-email";
import { readListedTutors } from "./public";
import { env } from "./env";
import { SPECS, fromRowWith } from "./tables";

/*
 * Alerts for saved searches: new tutors for a tutor search, new jobs for a job search. Run by the scheduler,
 * and straight after a save that can create a match (ALERT_ACTIONS in src/app/api/actions/route.ts).
 *
 *   - A match is decided by the same filters as the search page, over what everyone can see.
 *   - `search_alerts` (one document per saved search) remembers the ids already told or already there when the
 *     search was saved, so nobody hears about the same tutor or job twice. A tutor who starts to match later
 *     (verified since, a new subject) is news too.
 *   - "instant" tells at once; "daily" and "weekly" tell at most once in that time, with everything new in one
 *     notification, and say nothing when there is no news. "off" only keeps the list up to date, so switching
 *     alerts on later doesn't bring old matches.
 *   - Email copies follow the person's notification settings (src/server/notify-email.ts).
 */

const HOUR = 3_600_000;
/** How long after the last alert the next one may go. A little short of the full time: a daily cron isn't exactly on time. */
const WAIT: Record<Exclude<AlertFrequency, "off">, number> = { instant: 0, daily: 22 * HOUR, weekly: (7 * 24 - 2) * HOUR };
/** Ids kept that don't match any more (a paused job, a tutor who changed), so they aren't news if they come back. */
const KEEP_GONE = 2000;

interface AlertState {
  search_id: string;
  n: number;
  known: string[];
  last_alert_at: string;
}

interface Item {
  id: string;
  /** When it first appeared. */
  at: string;
  name: string;
  href: string;
}

const cols = (table: string) => SPECS.find((s) => s.table === table)!.cols;
const rid = () => `ntf_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

const tutorItem = (t: Tutor): Item => ({
  id: t.id, at: t.joinedAt, href: `/tutors/${t.slug}`,
  name: [tutorShortName(t), t.subjects.slice(0, 2).map(subjectName).join(", ")].filter(Boolean).join(" · "),
});
const jobItem = (j: Requirement): Item => ({ id: j.id, at: j.publishedAt ?? j.createdAt, href: `/tutor-jobs/${j.id}`, name: `${j.title} · ${subjectName(j.subject)}` });

function notificationFor(s: SavedSearch, fresh: Item[]): AppNotification {
  const tutors = s.kind === "tutors";
  const one = fresh.length === 1;
  const query = new URLSearchParams(s.query).toString();
  const list = `${tutors ? "/tutors" : "/dashboard/jobs"}${query ? `?${query}` : ""}`;
  const names = fresh.slice(0, 3).map((x) => x.name).join("; ");
  const noun = tutors ? "tutor" : "job";
  return {
    id: rid(), userId: s.userId, type: tutors ? "tutor_match" : "job_match",
    title: one ? `New ${noun} matches your saved search` : `${fresh.length} new ${noun}s match your saved search`,
    body: `${names}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""}. Saved search: “${s.label}”.`,
    href: one ? fresh[0].href : list,
    createdAt: nowIso(), read: false,
  };
}

/** Checks every saved search (or one account's) and sends what is due. Returns how many alerts were made. */
export async function checkSearchAlerts(opts: { userId?: string; origin?: string } = {}): Promise<number> {
  const d = await db();
  const rows = await d.find("saved_searches", opts.userId ? { user_id: opts.userId } : {});
  if (!rows.length) return 0;
  const searches = rows.map((r) => fromRowWith<SavedSearch>(cols("saved_searches"), r));
  const wants = (kind: SavedSearch["kind"]) => searches.some((s) => s.kind === kind);

  const L = new Loader(d);
  const [users, states, tutors, jobs] = await Promise.all([
    d.find("users", { id: { $in: [...new Set(searches.map((s) => s.userId))] }, status: "active" }, { projection: { id: 1, country: 1, tutor_id: 1 } }),
    d.find<AlertState>("search_alerts", { _id: { $in: searches.map((s) => s.id) } } as Q),
    wants("tutors") ? readListedTutors() : [],
    wants("jobs") ? d.find("requirements", { status: "published" }, { sort: { published_at: -1 }, limit: 1000 }).then((list) => list.map((r) => fromRowWith<Requirement>(cols("requirements"), r))) : [],
    L.globals(),
  ]);
  setLiveCatalog(L.builtCatalog ?? buildCatalog(L.data.catalog.categories, L.data.catalog.subjects));
  const userOf = new Map(users.map((u) => [String(u.id), u]));
  const stateOf = new Map(states.map((s) => [s.search_id, s]));

  const now = Date.now();
  const created: AppNotification[] = [];
  for (const s of searches) {
    const user = userOf.get(s.userId);
    if (!user) continue;
    try {
      const n = await checkOne(s, matchesOf(s, user, tutors, jobs, now), stateOf.get(s.id), now);
      if (n) created.push(n);
    } catch (e) {
      console.error("[search-alerts]", s.id, (e as Error).message);
    }
  }
  if (created.length) await emailNotifications(created, opts.origin ?? env.siteUrl);
  return created.length;
}

function matchesOf(s: SavedSearch, user: Record<string, unknown>, tutors: Tutor[], jobs: Requirement[], now: number): Item[] {
  const params = new URLSearchParams(s.query);
  if (s.kind === "tutors") {
    return searchTutors(tutors, parseTutorSearch(params), currencyForCountry(user.country as string | undefined))
      .filter((r) => r.tutor.id !== user.tutor_id)
      .map((r) => tutorItem(r.tutor));
  }
  const filters = parseJobFilters(params);
  // The subject was removed from the catalog: nothing matches (rather than every job).
  if (params.get("subject") && !filters.subject) return [];
  const point = jobFilterPoint(filters);
  return jobs.filter((j) => j.ownerId !== s.userId && jobMatches(j, filters, point, now)).map(jobItem);
}

async function checkOne(s: SavedSearch, matches: Item[], state: AlertState | undefined, now: number): Promise<AppNotification | null> {
  // First look at this search: what was already there when it was saved isn't news.
  const known = new Set(state?.known ?? matches.filter((m) => m.at <= s.createdAt).map((m) => m.id));
  const fresh = matches.filter((m) => !known.has(m.id)).sort((a, b) => b.at.localeCompare(a.at));
  const lastAlert = state?.last_alert_at ?? s.createdAt;
  const due = s.frequency !== "off" && now - new Date(lastAlert).getTime() >= WAIT[s.frequency];
  const alert = due && fresh.length ? notificationFor(s, fresh) : null;
  if (state && !fresh.length) return null;

  // News that isn't due yet stays unknown, so it's in the next alert.
  const told = alert || s.frequency === "off" ? matches.map((m) => m.id) : matches.filter((m) => known.has(m.id)).map((m) => m.id);
  if (state && !alert && s.frequency !== "off") return null;
  const current = new Set(told);
  const next = [...[...known].filter((id) => !current.has(id)).slice(-KEEP_GONE), ...told];

  // The list and the notification are saved together, and only if no other run got there first.
  const saved = await transaction(async (tx) => {
    const set = { known: next, last_alert_at: alert ? alert.createdAt : lastAlert };
    if (state) {
      if (!(await tx.updateOne("search_alerts", { _id: s.id, n: state.n }, { $set: set, $inc: { n: 1 } }))) return false;
    } else {
      // Deleted meanwhile: leave nothing behind.
      if (!(await tx.findOne("saved_searches", { id: s.id }))) return false;
      await tx.insertOne("search_alerts", { _id: s.id, search_id: s.id, n: 1, ...set });
    }
    if (alert) {
      await tx.insertOne("notifications", { _id: alert.id, id: alert.id, user_id: alert.userId, type: alert.type, title: alert.title, body: alert.body, href: alert.href, created_at: alert.createdAt, read: false });
    }
    return true;
  }).catch((e) => {
    if (duplicateIndex(e) !== null) return false;
    throw e;
  });
  return saved ? alert : null;
}
