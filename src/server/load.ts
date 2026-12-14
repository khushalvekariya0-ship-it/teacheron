import "server-only";
import type { Subject, User } from "@/lib/types";
import { buildCatalog, defaultSummary, type Catalog } from "@/lib/data/catalog";
import { emptyData, type Collection, type Data } from "@/lib/domain/data";
import { DEFAULT_FLAGS, DEFAULT_POLICY, readPricing } from "@/lib/data/platform";
import { setContactRules } from "@/lib/domain/contact";
import { readContactSafety, rulesOf } from "@/lib/safety-settings";
import { SITE } from "@/lib/site";
import { sortOf, type Q, type Tx } from "./db";
import { SPECS, keyOf, type Row, type TableSpec } from "./tables";
import { catalogRows } from "./catalog-cache";
import { readTimings } from "./timings";

/*
 * Loads the rows a request needs into a `Data` object. Collections that hold lists are merged by
 * primary key, so loading the same row through two routes (a booking seen as the booker's and as
 * the tutor's) keeps one copy.
 */

type Id = string | null | undefined;
const ids = (list: Id[]) => [...new Set(list.filter((x): x is string => !!x))];

const SPEC_BY_TABLE = new Map(SPECS.map((s) => [s.table, s]));
const spec = (table: string) => SPEC_BY_TABLE.get(table)!;

/** The catalog's rows turned into subjects, once per copy of the rows (they stay the same objects until the catalog changes). */
type ReadyCatalog = { data: Data["catalog"]; built: Catalog };
const ready = new WeakMap<object, ReadyCatalog>();


export class Loader {
  readonly data: Data;
  private worldUsers = new Set<string>();
  private worldTutors = new Set<string>();

  /** The catalog ready for lookups, when it came from memory (null when read fresh, to be edited). */
  builtCatalog: Catalog | null = null;
  /** What was added, in order, so another loader can add the same (see absorb). */
  private readonly added: [string, Row[]][] = [];

  constructor(private readonly tx: Tx) {
    this.data = emptyData({ flags: [], policy: DEFAULT_POLICY, platformFeeBps: SITE.platformFeeBps, catalog: { categories: [], subjects: [] } });
  }

  /** Raw rows of one table, in the table's usual order. */
  async select(table: string, filter: Q = {}, limit?: number): Promise<Row[]> {
    const t0 = Date.now();
    const rows = await this.tx.find<Row>(table, filter, { sort: sortOf(spec(table).order), limit });
    readTimings.push(`${table.replace(/[^a-z_]/g, "")};desc="${rows.length}";dur=${Date.now() - t0}`);
    return rows;
  }

  /** The database handle this loader reads through (for rows that aren't a domain collection, e.g. sign-in history). */
  get db(): Tx {
    return this.tx;
  }

  /** Adds rows to their collection (merging by key). */
  add(table: string, rows: Row[]) {
    this.added.push([table, rows]);
    const s = spec(table);
    const d = this.data as unknown as Record<Collection, unknown>;
    if (s.assemble) {
      d[s.collection] = { ...(d[s.collection] as object), ...(s.assemble(rows) as object) };
      return;
    }
    if (s.collection === "catalog") {
      const part = table === "subjects" ? "subjects" : "categories";
      let loaded = rows.map(s.fromRow!) as Subject[];
      // Thousands of sub-categories carry the standard line: leave it out (buildCatalog puts it back) to keep pages light.
      if (part === "subjects") loaded = loaded.map((x) => (x.summary === defaultSummary(x.name) ? { ...x, summary: "" } : x));
      this.data.catalog = { ...this.data.catalog, [part]: mergeByKey(this.data.catalog[part] as never[], loaded as never[], s, part) };
      return;
    }
    d[s.collection] = mergeByKey(d[s.collection] as never[], rows.map(s.fromRow!) as never[], s, s.collection);
  }

  /** Adds everything another loader read, after what is already here (so two loaders can read side by side). */
  absorb(other: Loader) {
    for (const [table, rows] of other.added) this.add(table, rows);
    other.worldUsers.forEach((x) => this.worldUsers.add(x));
    other.worldTutors.forEach((x) => this.worldTutors.add(x));
  }

  async load(table: string, filter: Q = {}, limit?: number): Promise<Row[]> {
    const rows = await this.select(table, filter, limit);
    this.add(table, rows);
    return rows;
  }

  /** Feature flags, booking policy, platform fee and the subject catalog — needed by almost every action. */
  async globals(opts: { freshCatalog?: boolean } = {}) {
    const [flags, settings, catalog] = await Promise.all([
      this.select("feature_flags"),
      this.select("platform_settings", { key: { $in: ["booking_policy", "platform_fee_bps", "pricing", "contact_safety"] } }),
      catalogRows(this.tx, opts.freshCatalog),
    ]);
    const known = opts.freshCatalog ? undefined : ready.get(catalog);
    if (known) {
      this.data.catalog = known.data;
      this.builtCatalog = known.built;
    } else {
      this.add("subject_categories", catalog.categories);
      this.add("subjects", catalog.subjects);
      if (!opts.freshCatalog) {
        this.builtCatalog = buildCatalog(this.data.catalog.categories, this.data.catalog.subjects);
        ready.set(catalog, { data: this.data.catalog, built: this.builtCatalog });
      }
    }
    const fromDb = flags.map((r) => spec("feature_flags").fromRow!(r)) as Data["flags"];
    // Flags added in code after the database was seeded show up with their defaults.
    this.data.flags = [...fromDb, ...DEFAULT_FLAGS.filter((f) => !fromDb.some((x) => x.key === f.key))];
    const setting = (key: string) => settings.find((r) => r.key === key)?.value;
    this.data.policy = { ...DEFAULT_POLICY, ...((setting("booking_policy") as object) ?? {}) };
    const fee = setting("platform_fee_bps");
    this.data.platformFeeBps = typeof fee === "number" ? fee : SITE.platformFeeBps;
    this.data.pricing = readPricing(setting("pricing"), this.data.platformFeeBps);
    this.data.contactSafety = readContactSafety(setting("contact_safety"));
    // The contact-detail rules are the same for everyone: every check on this server uses these.
    setContactRules(rulesOf(this.data.contactSafety));
  }

  async users(userIds: Id[]) {
    const list = ids(userIds);
    if (list.length) await this.load("users", { id: { $in: list } });
  }
  async usersByTutor(tutorIds: Id[]) {
    const list = ids(tutorIds);
    if (list.length) await this.load("users", { tutor_id: { $in: list } });
  }
  async tutors(tutorIds: Id[]) {
    const list = ids(tutorIds);
    if (list.length) await this.load("tutors", { id: { $in: list } });
  }
  async byId(table: string, list: Id[], column = "id"): Promise<Row[]> {
    const l = ids(list);
    return l.length ? this.load(table, { [column]: { $in: l } }) : [];
  }

  /**
   * Everything that belongs to these accounts and tutor profiles: their bookings (both sides),
   * conversations, requirements and applications, learning records, money ledgers, drafts and
   * preferences. Messages, notifications and the audit log are loaded separately when needed.
   */
  async world(userIdsIn: Id[], tutorIdsIn: Id[] = []) {
    const userIds = ids(userIdsIn).filter((x) => !this.worldUsers.has(x));
    const tutorIds = ids(tutorIdsIn).filter((x) => !this.worldTutors.has(x));
    if (!userIds.length && !tutorIds.length) return;
    // Accounts first: a tutor's account brings in its profile and vice versa.
    const people = await this.load("users", { $or: [{ id: { $in: userIds } }, { tutor_id: { $in: tutorIds } }] });
    const u = ids([...userIds, ...people.map((p) => p.id as string)]);
    const t = ids([...tutorIds, ...people.map((p) => p.tutor_id as string | null)]);
    u.forEach((x) => this.worldUsers.add(x));
    t.forEach((x) => this.worldTutors.add(x));
    // Two requests that act on the same people's records take turns (see Tx.lock).
    await this.tx.lock([...u.map((x) => `user:${x}`), ...t.map((x) => `tutor:${x}`)]);

    const [children, requirements, bookings] = await Promise.all([
      this.load("children", { parent_id: { $in: u } }),
      this.load("requirements", { owner_id: { $in: u } }),
      this.load("bookings", { $or: [{ booker_id: { $in: u } }, { tutor_id: { $in: t } }] }),
      this.load("tutors", { id: { $in: t } }),
      this.load("student_profiles", { user_id: { $in: u } }),
      this.load("notification_prefs", { user_id: { $in: u } }),
      this.load("onboarding_drafts", { user_id: { $in: u } }),
      this.load("favorites", { user_id: { $in: u } }),
      this.load("saved_jobs", { user_id: { $in: u } }),
      this.load("saved_searches", { user_id: { $in: u } }),
      this.load("subscriptions", { tutor_id: { $in: t } }),
      this.load("lead_transactions", { tutor_id: { $in: t } }),
      this.load("verification_requests", { tutor_id: { $in: t } }),
      this.load("payouts", { tutor_id: { $in: t } }),
      this.load("payout_accounts", { tutor_id: { $in: t } }),
      this.load("conversations", { $or: [{ user_id: { $in: u } }, { tutor_id: { $in: t } }] }),
      this.load("wallet_transactions", { user_id: { $in: u } }),
      this.load("reports", { reporter_id: { $in: u } }),
    ]);
    const learners = ids([...u, ...children.map((c) => c.id as string)]);
    const reqIds = requirements.map((r) => r.id as string);
    const bookingIds = bookings.map((b) => b.id as string);
    await Promise.all([
      this.load("applications", { $or: [{ tutor_id: { $in: t } }, { requirement_id: { $in: reqIds } }] }),
      this.load("reviews", { $or: [{ tutor_id: { $in: t } }, { booking_id: { $in: bookingIds } }] }),
      this.load("disputes", { $or: [{ booking_id: { $in: bookingIds } }, { opened_by: { $in: u } }] }),
      this.load("payments", { $or: [{ user_id: { $in: u } }, { booking_id: { $in: bookingIds } }] }),
      this.load("learning_goals", { $or: [{ tutor_id: { $in: t } }, { learner_id: { $in: learners } }] }),
      this.load("progress_notes", { $or: [{ tutor_id: { $in: t } }, { learner_id: { $in: learners } }] }),
      this.load("homework", { $or: [{ tutor_id: { $in: t } }, { learner_id: { $in: learners } }] }),
    ]);
  }

  /** The signed-in account's own world. */
  async self(me: User | null) {
    if (me) await this.world([me.id], [me.tutorId]);
  }

  /** A booking plus the worlds of both people in it. */
  async bookingParticipants(bookingId: Id, me: User | null) {
    const [b] = await this.byId("bookings", [bookingId]);
    await this.world([me?.id, b?.booker_id as string], [me?.tutorId, b?.tutor_id as string]);
  }
}

function mergeByKey<T>(current: T[], incoming: T[], s: TableSpec, label: string): T[] {
  if (!incoming.length) return current;
  const keyFields = s.key.map((k) => Object.entries(s.cols).find(([, [col]]) => col === k)?.[0] ?? k);
  const k = (x: T) => keyFields.map((f) => String((x as Record<string, unknown>)[f])).join("\u0000");
  const seen = new Set(current.map(k));
  const out = [...current];
  for (const x of incoming) {
    const key = k(x);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(x);
    }
  }
  void label;
  return out;
}

export { keyOf };
