import "server-only";
import { createActions, type ActionName, type DomainActions, type DomainState, type ProviderOp, type VerifiedPayment } from "@/lib/domain/actions";
import { fail, type Data, type Result } from "@/lib/domain/data";
import type { AppNotification } from "@/lib/types";
import { buildCatalog, setLiveCatalog } from "@/lib/data/catalog";
import { cascadeFrom } from "./cascade";
import { db, duplicateIndex, transaction, type Tx } from "./db";
import { env } from "./env";
import { Loader } from "./load";
import { PLANS } from "./plan";
import { bumpCatalog, rememberCatalog, type CatalogRows } from "./catalog-cache";
import { performProviderOps, queueOps, type QueuedOp } from "./payment-ops";
import { SPECS, WRITE_ORDER, keyOf, type Row, type TableSpec } from "./tables";

/*
 * Runs one domain action as a unit of work:
 *   1. load the rows the action needs (./plan.ts) inside a transaction,
 *   2. run the action (src/lib/domain/actions.ts) against them as the signed-in account,
 *   3. compare every collection before and after, and write only the rows that changed.
 * The loader locks the accounts and tutor profiles it loads (Tx.lock), so a concurrent request about the
 * same people makes MongoDB abort one of the two transactions; it is retried from step 1 against fresh
 * rows (src/server/db.ts).
 */

export interface Actor {
  /** The signed-in account (public.users.id); null for the scheduler and public links. */
  userId: string | null;
}

type Snapshot = Map<TableSpec, Map<string, string>>;

/** Every row as it is now. The catalog (20,000 rows) is left out unless the action can change it. */
function snapshot(data: Data, withCatalog: boolean): { rows: Map<TableSpec, Map<string, Row>>; json: Snapshot } {
  const rows = new Map<TableSpec, Map<string, Row>>();
  const json: Snapshot = new Map();
  for (const spec of SPECS) {
    if (spec.collection === "catalog" && !withCatalog) continue;
    const byKey = new Map<string, Row>();
    const j = new Map<string, string>();
    for (const row of spec.rowsOf(data)) {
      const k = keyOf(spec, row);
      byKey.set(k, row);
      j.set(k, JSON.stringify(row));
    }
    rows.set(spec, byKey);
    json.set(spec, j);
  }
  return { rows, json };
}

const tableRank = (t: string) => {
  const i = WRITE_ORDER.indexOf(t);
  return i < 0 ? WRITE_ORDER.length : i;
};

/** Booking statuses that hold the tutor's time (Postgres: the bookings_no_overlap exclusion constraint). */
const LIVE_BOOKING = ["pending", "confirmed", "in_progress"];

/** A rule the database used to enforce, broken by this change. */
class RuleBroken extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function persist(tx: Tx, before: Snapshot, data: Data, withCatalog: boolean) {
  const after = snapshot(data, withCatalog);
  const specs = SPECS.filter((s) => after.rows.has(s)).sort((a, b) => tableRank(a.table) - tableRank(b.table));
  // Deletes children-first, then inserts/updates parents-first (the order the old foreign keys needed).
  for (const spec of [...specs].reverse()) {
    const gone = [...before.get(spec)!.keys()].filter((k) => !after.rows.get(spec)!.has(k));
    if (!gone.length) continue;
    // What used to be the foreign keys' job: rows that belonged to these go too (or lose the link).
    if (spec.key.length === 1) await cascadeFrom(tx, spec.table, gone);
    await tx.deleteMany(spec.table, { _id: { $in: gone } });
  }
  for (const spec of specs) {
    const prev = before.get(spec)!;
    // Rows that already exist are written before new ones: a unique rule is checked row by row, so a lesson
    // moved to a new time (the old row marked moved, a new row added) must free its place first (one trial
    // per student, for instance).
    const changed = [...after.rows.get(spec)!.entries()]
      .filter(([k]) => prev.get(k) !== after.json.get(spec)!.get(k))
      .sort(([a], [b]) => Number(!prev.has(a)) - Number(!prev.has(b)));
    if (!changed.length) continue;
    if (spec.table === "bookings") {
      // Only lessons that newly take a time: a break between lessons the tutor lengthened later must not stop
      // a reminder or a status change of lessons booked before.
      const takesTime = changed.filter(([k, r]) => {
        const json = before.get(spec)!.get(k);
        const old = json ? (JSON.parse(json) as Row) : null;
        return !old || old.start_utc !== r.start_utc || old.duration_min !== r.duration_min || old.tutor_id !== r.tutor_id || !LIVE_BOOKING.includes(String(old.status));
      });
      await checkNoOverlap(tx, takesTime.map(([, r]) => r));
    }
    const ops = changed.map(([k, row]) => {
      const set: Row = {};
      const onInsert: Row = {};
      for (const [c, v] of Object.entries(row)) {
        if (spec.key.includes(c) || spec.insertOnly?.includes(c)) onInsert[c] = v ?? null;
        else set[c] = v ?? null;
      }
      return { filter: { _id: k }, update: { ...(Object.keys(set).length ? { $set: set } : {}), $setOnInsert: onInsert }, upsert: true };
    });
    // In order, up to 1,000 rows in one trip to the database.
    if (ops.length > 1) for (let i = 0; i < ops.length; i += 1000) await tx.bulkUpdate(spec.table, ops.slice(i, i + 1000));
    else await tx.updateOne(spec.table, ops[0].filter, ops[0].update, { upsert: true });
  }
}

/** No two live bookings of one tutor may overlap (buffer included). */
async function checkNoOverlap(tx: Tx, rows: Row[]) {
  const live = rows.filter((r) => LIVE_BOOKING.includes(String(r.status)));
  for (const r of live) {
    const clash = await tx.findOne("bookings", {
      tutor_id: r.tutor_id, id: { $ne: r.id }, status: { $in: LIVE_BOOKING },
      start_utc: { $lt: r.blocked_until }, blocked_until: { $gt: r.start_utc },
    });
    const inBatch = live.some((o) => o !== r && o.tutor_id === r.tutor_id && String(o.start_utc) < String(r.blocked_until) && String(o.blocked_until) > String(r.start_utc));
    if (clash || inBatch) throw new RuleBroken("overlap");
  }
}

/** Database errors that mean "someone else got there first" or a broken rule, with a message people can act on. */
function friendly(e: unknown): string | null {
  if (e instanceof RuleBroken && e.code === "overlap") return "That time was just booked. Please choose another slot.";
  const index = duplicateIndex(e);
  if (index !== null) {
    if (index.includes("one_trial")) return "You've already had a trial with this tutor. Book a regular lesson instead.";
    if (index.includes("one_open_per_booking")) return "There's already an open dispute for this lesson.";
    if (index.includes("one_active_per_tutor")) return "You've already applied to this job.";
    if (index.includes("idempotency")) return "This booking was already made.";
    if (index.includes("name")) return "Something with that name already exists.";
    return "That was just changed by someone else. Please refresh and try again.";
  }
  return null;
}

export interface ActionContext {
  /** A card / UPI payment checked with Razorpay for this action (src/app/api/pay only; never from the browser). */
  payment?: VerifiedPayment;
}

/**
 * `onNotified` receives the notifications the action created, once they're saved (for email copies).
 * Razorpay calls the action asked for (take a held payment, refund) are made once, after saving.
 */
const specOf = (table: string) => SPECS.find((s) => s.table === table)!;

/** Actions that change the subject catalog: they read it fresh, and replace the remembered copy once saved. Only these save catalog rows. */
const CATALOG_ACTIONS = new Set<string>(["saveSubjectArea", "deleteSubjectArea", "saveSubject", "deleteSubject", "moveCatalogItem", "loadStarterCatalog", "addListSubjects"]);

export async function runAction(name: ActionName, args: unknown[], actor: Actor, onNotified?: (list: AppNotification[]) => void, ctx: ActionContext = {}): Promise<Result<unknown>> {
  const plan = PLANS[name];
  if (!plan) return fail("Unknown action.");
  try {
    const editsCatalog = CATALOG_ACTIONS.has(name);
    let catalogAfter: { rows: CatalogRows; rev: number } | null = null;
    const { result, created, ops } = await transaction(async (tx) => {
      const L = new Loader(tx);
      await Promise.all([L.globals({ freshCatalog: editsCatalog }), actor.userId ? L.users([actor.userId]) : null]);
      const me = actor.userId ? (L.data.users.find((u) => u.id === actor.userId) ?? null) : null;
      if (actor.userId && !me) return { result: fail("Your account isn't set up yet. Please sign out and sign in again."), created: [], ops: [] as QueuedOp[] };
      await plan(L, me, args);
      const data = L.data;
      data.sessionUserId = me?.id ?? null;
      setLiveCatalog(L.builtCatalog ?? buildCatalog(data.catalog.categories, data.catalog.subjects));

      const before = snapshot(data, editsCatalog).json;
      const known = new Set(data.notifications.map((n) => n.id));
      const state = data as DomainState;
      const set = (partial: Partial<Data> | ((s: DomainState) => Partial<Data>)) => {
        Object.assign(state, typeof partial === "function" ? partial(state) : partial);
      };
      // A fresh list per attempt: only the attempt that is saved asks for Razorpay calls.
      const providerOps: ProviderOp[] = [];
      const actions = createActions(() => state, set, { paymentsEnabled: env.paymentsEnabled, payment: ctx.payment, providerOps });
      Object.assign(state, actions);
      const run = actions[name] as (...a: unknown[]) => Result<unknown>;
      const result = run(...args);
      await persist(tx, before, data, editsCatalog);
      catalogAfter = editsCatalog && result.ok ? { rev: await bumpCatalog(tx), rows: { categories: specOf("subject_categories").rowsOf(data), subjects: specOf("subjects").rowsOf(data) } } : null;
      return { result, created: result.ok ? data.notifications.filter((n) => !known.has(n.id)) : [], ops: result.ok && providerOps.length ? await queueOps(tx, providerOps) : [] };
    });
    if (catalogAfter) {
      const { rows, rev } = catalogAfter as { rows: CatalogRows; rev: number };
      await rememberCatalog(await db(), rows, rev);
    }
    if (created.length) onNotified?.(created);
    if (ops.length) {
      const { failedCaptures } = await performProviderOps(ops);
      // A held payment that couldn't be taken: the lesson waits for the family to pay again.
      for (const f of failedCaptures) await runAction("markPaymentFailed", [f.bookingId, f.reason], { userId: null }, onNotified);
    }
    return result;
  } catch (e) {
    const message = friendly(e);
    if (message) return fail(message);
    throw e;
  }
}

export type { ActionName, DomainActions };
