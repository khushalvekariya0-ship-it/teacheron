import "server-only";
import { MongoClient, MongoServerError, type ClientSession, type Collection, type Db, type Document, type Filter, type FindOptions, type Sort, type UpdateFilter, type UpdateOptions } from "mongodb";
import { attachDatabasePool } from "@vercel/functions";
import { env, NotConfiguredError } from "./env";

/*
 * MongoDB (MONGODB_URI, database MONGODB_DB). One client per server process.
 *
 * Every table of the old Postgres schema is a collection with the same name, and every row is a document
 * with the same snake_case fields, plus `_id` (the row's primary key; for a composite key the parts joined
 * by "\u0000", see keyOf in ./tables.ts). Timestamps are stored as ISO strings in UTC (`toISOString()`),
 * which sort and compare correctly as strings: `{ created_at: { $gt: ago(3600) } }`.
 *
 * Multi-document transactions need a replica set (a single-node one is enough: `replSetName: rs0`).
 */

/** A query filter (MongoDB syntax). */
export type Q = Record<string, unknown>;

const cache = globalThis as unknown as { __tutorlinkMongo?: Promise<MongoClient> };

async function client(): Promise<MongoClient> {
  if (!env.mongoUri) throw new NotConfiguredError("The database");
  cache.__tutorlinkMongo ??= connect(env.mongoUri).catch((e) => {
    cache.__tutorlinkMongo = undefined;
    throw e;
  });
  return cache.__tutorlinkMongo;
}

function connect(uri: string): Promise<MongoClient> {
  // On Vercel, idle sockets close after 5 s and the function instance stays alive until they have,
  // so suspended instances don't hold Atlas connections open. A long-running server keeps them.
  const onVercel = Boolean(process.env.VERCEL);
  const c = new MongoClient(uri, { maxPoolSize: env.dbPoolMax * 5, serverSelectionTimeoutMS: 10_000, appName: "tutorlink-web", ...(onVercel ? { maxIdleTimeMS: 5_000 } : {}) });
  if (onVercel) attachDatabasePool(c);
  return c.connect();
}

export async function mdb(): Promise<Db> {
  return (await client()).db(env.mongoDb);
}

/** ISO time `seconds` from now (negative: in the past), for comparing with stored timestamps. */
export const fromNow = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
/** ISO time `seconds` ago. */
export const ago = (seconds: number) => fromNow(-seconds);
export const nowIso = () => new Date().toISOString();

/** Removes `_id` so a document reads as the old row. */
export function rowOf<T extends Document>(doc: T | null): Omit<T, "_id"> | null {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  void _id;
  return rest;
}

/** "created_at desc, id" → { created_at: -1, id: 1 } */
export function sortOf(order: string): Sort {
  const out: Record<string, 1 | -1> = {};
  for (const part of order.split(",")) {
    const [col, dir] = part.trim().split(/\s+/);
    if (col) out[col] = dir?.toLowerCase() === "desc" ? -1 : 1;
  }
  return out;
}

/**
 * A database handle bound to one transaction (or to none). Every call passes the session, so code written
 * against a Tx runs inside the transaction without having to remember `{ session }`.
 */
export class Tx {
  /** Operations inside one transaction must not overlap, so they wait for each other here. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly db: Db,
    readonly session?: ClientSession,
  ) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.session) return fn();
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  col<T extends Document = Document>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }

  /** Rows (without `_id`). */
  async find<T extends Document = Document>(table: string, filter: Q = {}, opts: { sort?: Sort; limit?: number; projection?: Document; skip?: number } = {}): Promise<T[]> {
    return this.serial(async () => {
      const o: FindOptions = { session: this.session, projection: opts.projection ? { _id: 0, ...opts.projection } : { _id: 0 } };
      let cur = this.db.collection(table).find(filter as Filter<Document>, o);
      if (opts.sort) cur = cur.sort(opts.sort);
      if (opts.skip) cur = cur.skip(opts.skip);
      if (opts.limit) cur = cur.limit(Math.floor(opts.limit));
      return (await cur.toArray()) as unknown as T[];
    });
  }

  async findOne<T extends Document = Document>(table: string, filter: Q, opts: { sort?: Sort; projection?: Document } = {}): Promise<T | null> {
    return this.serial(async () => {
      return (await this.db.collection(table).findOne(filter as Filter<Document>, { session: this.session, sort: opts.sort, projection: opts.projection ? { _id: 0, ...opts.projection } : { _id: 0 } })) as T | null;
    });
  }

  async count(table: string, filter: Q = {}): Promise<number> {
    return this.serial(async () => {
      return this.db.collection(table).countDocuments(filter as Filter<Document>, { session: this.session });
    });
  }

  async insertOne(table: string, doc: Document): Promise<void> {
    return this.serial(async () => {
      await this.db.collection(table).insertOne(doc, { session: this.session });
    });
  }

  async insertMany(table: string, docs: Document[]): Promise<void> {
    return this.serial(async () => {
      if (docs.length) await this.db.collection(table).insertMany(docs, { session: this.session, ordered: true });
    });
  }

  /** Returns the number of documents matched. */
  async updateOne(table: string, filter: Q, update: UpdateFilter<Document> | Document[], opts: Omit<UpdateOptions, "session"> = {}): Promise<number> {
    return this.serial(async () => {
      const r = await this.db.collection(table).updateOne(filter as Filter<Document>, update, { ...opts, session: this.session });
      return r.matchedCount + (r.upsertedCount ?? 0);
    });
  }

  /** Many updates in one round trip, in order (for saving thousands of rows at once). */
  async bulkUpdate(table: string, ops: { filter: Q; update: UpdateFilter<Document>; upsert?: boolean }[]): Promise<void> {
    return this.serial(async () => {
      if (!ops.length) return;
      await this.db.collection(table).bulkWrite(
        ops.map((o) => ({ updateOne: { filter: o.filter as Filter<Document>, update: o.update, upsert: o.upsert } })),
        { session: this.session, ordered: true },
      );
    });
  }

  async updateMany(table: string, filter: Q, update: UpdateFilter<Document> | Document[]): Promise<number> {
    return this.serial(async () => {
      return (await this.db.collection(table).updateMany(filter as Filter<Document>, update, { session: this.session })).matchedCount;
    });
  }

  /** Updates one document and returns it as it is afterwards (or null when none matched). */
  async findOneAndUpdate<T extends Document = Document>(table: string, filter: Q, update: UpdateFilter<Document> | Document[], opts: { upsert?: boolean; sort?: Sort; returnBefore?: boolean } = {}): Promise<T | null> {
    return this.serial(async () => {
      const r = await this.db.collection(table).findOneAndUpdate(filter as Filter<Document>, update, {
        session: this.session, upsert: opts.upsert, sort: opts.sort, returnDocument: opts.returnBefore ? "before" : "after", projection: { _id: 0 },
      });
      return r as T | null;
    });
  }

  async findOneAndDelete<T extends Document = Document>(table: string, filter: Q): Promise<T | null> {
    return this.serial(async () => {
      return (await this.db.collection(table).findOneAndDelete(filter as Filter<Document>, { session: this.session, projection: { _id: 0 } })) as T | null;
    });
  }

  /** Returns the number of documents deleted. */
  async deleteMany(table: string, filter: Q): Promise<number> {
    return this.serial(async () => {
      return (await this.db.collection(table).deleteMany(filter as Filter<Document>, { session: this.session })).deletedCount;
    });
  }

  async deleteOne(table: string, filter: Q): Promise<number> {
    return this.serial(async () => {
      return (await this.db.collection(table).deleteOne(filter as Filter<Document>, { session: this.session })).deletedCount;
    });
  }

  async aggregate<T extends Document = Document>(table: string, pipeline: Document[]): Promise<T[]> {
    return this.serial(async () => {
      return (await this.db.collection(table).aggregate(pipeline, { session: this.session }).toArray()) as T[];
    });
  }

  async distinct(table: string, field: string, filter: Q = {}): Promise<unknown[]> {
    return this.serial(async () => {
      return this.db.collection(table).distinct(field, filter as Filter<Document>, { session: this.session });
    });
  }

  /**
   * Marks these keys as written by this transaction, so two transactions that touch the same key can't both
   * commit: the second one fails with a write conflict and is retried against fresh data. This stands in for
   * Postgres's SERIALIZABLE isolation where an action reads rows and decides from them (the last open slot of
   * a tutor, a credit balance).
   */
  async lock(keys: string[]): Promise<void> {
    // Outside a transaction (read-only page loads) there is nothing to take turns with.
    if (!this.session) return;
    for (const k of [...new Set(keys)].sort()) {
      await this.serial(() => this.db.collection<{ _id: string; n: number }>("locks").updateOne({ _id: k }, { $inc: { n: 1 } }, { upsert: true, session: this.session }));
    }
  }
}

/** The database outside a transaction. */
export async function db(): Promise<Tx> {
  return new Tx(await mdb());
}

/** Error codes that mean "try the whole transaction again". */
const transient = (e: unknown) => e instanceof MongoServerError && (e.hasErrorLabel("TransientTransactionError") || e.code === 112 /* WriteConflict */);

/**
 * Runs `fn` in a transaction (snapshot reads, majority writes) and runs it again when MongoDB reports a
 * conflict with a concurrent transaction, so two requests never act on a stale view of the same data.
 */
export async function transaction<T>(fn: (tx: Tx) => Promise<T>, attempts = 8): Promise<T> {
  const c = await client();
  const database = c.db(env.mongoDb);
  for (let i = 1; ; i++) {
    const session = c.startSession();
    try {
      session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      const result = await fn(new Tx(database, session));
      await commitWithRetry(session);
      return result;
    } catch (e) {
      if (session.inTransaction()) await session.abortTransaction().catch(() => {});
      if (transient(e) && i < attempts) {
        await new Promise((r) => setTimeout(r, 15 * i + Math.random() * 40));
        continue;
      }
      throw e;
    } finally {
      await session.endSession();
    }
  }
}

async function commitWithRetry(session: ClientSession) {
  for (let i = 0; ; i++) {
    try {
      await session.commitTransaction();
      return;
    } catch (e) {
      if (e instanceof MongoServerError && e.hasErrorLabel("UnknownTransactionCommitResult") && i < 3) continue;
      throw e;
    }
  }
}

/** A duplicate key error (a unique index): its index name, else null. */
export function duplicateIndex(e: unknown): string | null {
  if (!(e instanceof MongoServerError) || e.code !== 11000) return null;
  const m = /index: (\S+)/.exec(e.message);
  return m?.[1] ?? "";
}
