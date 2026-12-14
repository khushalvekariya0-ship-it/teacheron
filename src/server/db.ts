import "server-only";
import { MongoClient, MongoServerError, type ClientSession, type Collection, type Db, type Document, type Filter, type FindOptions, type Sort, type UpdateFilter, type UpdateOptions } from "mongodb";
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
  cache.__tutorlinkMongo ??= MongoClient.connect(env.mongoUri, { maxPoolSize: env.dbPoolMax * 10, serverSelectionTimeoutMS: 10_000, appName: "tutorlink-web" }).catch((e) => {
    cache.__tutorlinkMongo = undefined;
    throw e;
  });
  return cache.__tutorlinkMongo;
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

type FindOpts = { sort?: Sort; limit?: number; projection?: Document; skip?: number };
type Wanted = { table: string; filter: Q; opts: FindOpts; resolve: (rows: Document[]) => void; reject: (e: unknown) => void };

/** Switched off for this server if the database can't answer grouped reads (see Tx.find). */
let groupingWorks = true;
/** The answer didn't fit in one document (16 MB): only that transaction reads one by one. */
const TOO_LARGE = new Set([4568, 10334, 17419, 17420]);

/**
 * A database handle bound to one transaction (or to none). Every call passes the session, so code written
 * against a Tx runs inside the transaction without having to remember `{ session }`.
 */
export class Tx {
  /** Operations inside one transaction must not overlap, so they wait for each other here. */
  private queue: Promise<unknown> = Promise.resolve();

  /** Reads asked for while the transaction is busy, sent together (see find). */
  private group: Wanted[] | null = null;
  /** A grouped read was refused: the transaction is run again without grouping. */
  groupError: unknown = null;

  constructor(
    readonly db: Db,
    readonly session?: ClientSession,
    private readonly grouping = false,
  ) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.session) return fn();
    // Reads asked for after this must also run after it.
    this.group = null;
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  col<T extends Document = Document>(name: string): Collection<T> {
    return this.db.collection<T>(name);
  }

  /**
   * Rows (without `_id`). A transaction can't run reads side by side, and each one is a trip to the database:
   * reads asked for together (Promise.all) are sent as one, with a `$lookup` for each.
   */
  async find<T extends Document = Document>(table: string, filter: Q = {}, opts: FindOpts = {}): Promise<T[]> {
    if (!this.session || !this.grouping) return this.findAlone<T>(table, filter, opts);
    return new Promise<T[]>((resolve, reject) => {
      const wanted: Wanted = { table, filter, opts, resolve: resolve as (rows: Document[]) => void, reject };
      if (this.group) {
        this.group.push(wanted);
        return;
      }
      const group = [wanted];
      void this.serial(async () => {
        // Whatever else is about to ask joins in.
        await new Promise((r) => setImmediate(r));
        if (this.group === group) this.group = null;
        await this.readGroup(group);
      });
      this.group = group;
    });
  }

  private async readGroup(group: Wanted[]): Promise<void> {
    try {
      if (group.length === 1) {
        const [w] = group;
        w.resolve(await this.read(w.table, w.filter, w.opts));
        return;
      }
      const lookups = group.map((w, i) => ({
        $lookup: {
          from: w.table,
          pipeline: [
            { $match: w.filter },
            ...(w.opts.sort && Object.keys(w.opts.sort).length ? [{ $sort: w.opts.sort }] : []),
            ...(w.opts.skip ? [{ $skip: w.opts.skip }] : []),
            ...(w.opts.limit ? [{ $limit: Math.floor(w.opts.limit) }] : []),
            { $project: { _id: 0, ...w.opts.projection } },
          ],
          as: `r${i}`,
        },
      }));
      const [doc] = await this.db.aggregate<Record<string, Document[]>>([{ $documents: [{}] }, ...lookups], { session: this.session }).toArray();
      group.forEach((w, i) => w.resolve(doc[`r${i}`]));
    } catch (e) {
      if (group.length > 1 && !transient(e)) this.groupError = e;
      for (const w of group) w.reject(e);
    }
  }

  private findAlone<T extends Document>(table: string, filter: Q, opts: FindOpts): Promise<T[]> {
    return this.serial(() => this.read<T>(table, filter, opts));
  }

  private async read<T extends Document>(table: string, filter: Q, opts: FindOpts): Promise<T[]> {
    const o: FindOptions = { session: this.session, projection: opts.projection ? { _id: 0, ...opts.projection } : { _id: 0 } };
    let cur = this.db.collection(table).find(filter as Filter<Document>, o);
    if (opts.sort) cur = cur.sort(opts.sort);
    if (opts.skip) cur = cur.skip(opts.skip);
    if (opts.limit) cur = cur.limit(Math.floor(opts.limit));
    return (await cur.toArray()) as unknown as T[];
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
    const ordered = [...new Set(keys)].sort();
    await this.bulkUpdate("locks", ordered.map((k) => ({ filter: { _id: k }, update: { $inc: { n: 1 } }, upsert: true })));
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
  let grouping = groupingWorks;
  for (let i = 1; ; i++) {
    const session = c.startSession();
    const tx = new Tx(database, session, grouping);
    try {
      session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      const result = await fn(tx);
      await commitWithRetry(session);
      return result;
    } catch (e) {
      if (session.inTransaction()) await session.abortTransaction().catch(() => {});
      if (tx.groupError && grouping) {
        grouping = false;
        const code = tx.groupError instanceof MongoServerError ? Number(tx.groupError.code) : 0;
        if (code && !TOO_LARGE.has(code)) groupingWorks = false;
        console.error("[db] grouped reads were refused; reading one by one", code, (tx.groupError as Error)?.message?.slice(0, 200));
        continue;
      }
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
