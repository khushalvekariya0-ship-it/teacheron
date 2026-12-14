import "server-only";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { Binary } from "mongodb";
import type { Row } from "./tables";
import { Tx, nowIso } from "./db";
import { readTimings } from "./timings";

/*
 * The subject catalog's raw rows. There are about 20,000 sub-categories: reading them one document each
 * took a new server 20 to 40 seconds, and everything that needs the catalog (subject pages, search,
 * /api/state, every save) waited for it. So it is kept in two quicker places:
 *
 *   1. this server's memory, checked against the database every few minutes;
 *   2. one compressed document in the database (`catalog_copy`, _id "rows"), which a new server reads in
 *      a single small round trip instead of the 20,000 documents.
 *
 * `catalog_copy` / "rev" holds a number that goes up with every change to the catalog, in the same
 * transaction as the change (bumpCatalog). The compressed copy says which number it was made from, and is
 * used only while the two agree, so a change made in Admin → Subjects can never be hidden by an old copy.
 * The collections themselves stay the real data; the copy can be deleted at any time and is made again.
 * Rows edited directly in the database (not through the site) are picked up by the daily check.
 */

const TTL_MS = 5 * 60_000;
const CHECK_EVERY_MS = 24 * 3600_000;
const COPY = "catalog_copy";

export type CatalogRows = { categories: Row[]; subjects: Row[] };
let cached: { at: number; rev: number; rows: CatalogRows } | null = null;
let reading: Promise<CatalogRows> | null = null;

type RevDoc = { key: "rev"; n: number };
type RowsDoc = { key: "rows"; rev: number; at: string; data: Binary };

const pack = (rows: CatalogRows) => brotliCompressSync(Buffer.from(JSON.stringify(rows)), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } });

async function currentRev(tx: Tx): Promise<number> {
  return Number((await tx.findOne<RevDoc>(COPY, { _id: "rev" }))?.n ?? 0);
}

/** The catalog from its own collections, one document per row. */
async function readAll(tx: Tx): Promise<CatalogRows> {
  const t0 = Date.now();
  const [categories, subjects] = await Promise.all([
    tx.find<Row>("subject_categories", {}, { sort: { position: 1 } }),
    tx.find<Row>("subjects", {}, { sort: { position: 1 } }),
  ]);
  readTimings.push(`catalog;desc="${subjects.length}";dur=${Date.now() - t0}`);
  return { categories, subjects };
}

async function saveCopy(tx: Tx, rows: CatalogRows, rev: number, data = pack(rows)): Promise<void> {
  await tx.updateOne(COPY, { _id: "rows" }, { $set: { key: "rows", rev, at: nowIso(), data: new Binary(data) } }, { upsert: true });
}

/** The compressed copy when it is up to date, else every row (and then, outside a transaction, a new copy is saved). */
async function read(tx: Tx): Promise<{ rev: number; rows: CatalogRows }> {
  const t0 = Date.now();
  const docs = await tx.find<RevDoc | RowsDoc>(COPY, { _id: { $in: ["rev", "rows"] } });
  // The number is taken before the rows are read: a change made meanwhile leaves this copy out of date, never wrongly current.
  const rev = Number((docs.find((d) => d.key === "rev") as RevDoc | undefined)?.n ?? 0);
  const copy = docs.find((d) => d.key === "rows") as RowsDoc | undefined;
  if (copy && copy.rev === rev) {
    try {
      const rows = JSON.parse(brotliDecompressSync(copy.data.buffer).toString()) as CatalogRows;
      readTimings.push(`catalogcopy;desc="${rows.subjects.length}";dur=${Date.now() - t0}`);
      return { rev, rows };
    } catch (e) {
      console.error("[catalog] the saved copy can't be read; reading every row", (e as Error).message);
    }
  }
  const rows = await readAll(tx);
  if (!tx.session) await saveCopy(tx, rows, rev).catch((e) => console.error("[catalog] couldn't save the copy", (e as Error).message));
  return { rev, rows };
}

/**
 * The catalog's rows: from memory when recent, else read once (requests arriving meanwhile share that read).
 * `fresh`: exactly as they are now, read through `tx` (for actions that edit the catalog).
 */
export async function catalogRows(tx: Tx, fresh = false): Promise<CatalogRows> {
  if (fresh) return (await read(tx)).rows;
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rows;
  // Read outside any transaction: other requests share this read, and must not depend on one request's session.
  reading ??= (async () => {
    const own = new Tx(tx.db);
    // Nothing changed since: keep the rows in memory.
    if (cached && (await currentRev(own)) === cached.rev) {
      cached = { ...cached, at: Date.now() };
      return cached.rows;
    }
    const { rev, rows } = await read(own);
    cached = { at: Date.now(), rev, rows };
    return rows;
  })().finally(() => {
    reading = null;
  });
  // An older copy is answered at once while the new one is read; only a brand-new server waits.
  if (cached) {
    reading.catch(() => {});
    return cached.rows;
  }
  return reading;
}

/** Call in the same transaction as any change to the catalog: saved copies made before it are no longer used. */
export async function bumpCatalog(tx: Tx): Promise<number> {
  const doc = await tx.findOneAndUpdate<RevDoc>(COPY, { _id: "rev" }, { $inc: { n: 1 }, $set: { key: "rev" } }, { upsert: true });
  return Number(doc?.n ?? 0);
}

/** After a change is saved: remember the new rows here, and save the new copy so other servers don't read every row. */
export async function rememberCatalog(tx: Tx, rows: CatalogRows, rev: number): Promise<void> {
  cached = { at: Date.now(), rev, rows };
  await saveCopy(tx, rows, rev).catch((e) => console.error("[catalog] couldn't save the copy", (e as Error).message));
}

/** Once a day (scheduler): makes the copy again from the real rows, in case they were edited directly in the database. */
export async function checkCatalogCopy(tx: Tx): Promise<void> {
  const meta = await tx.findOne<RowsDoc>(COPY, { _id: "rows" }, { projection: { at: 1 } });
  if (meta && Date.now() - new Date(meta.at).getTime() < CHECK_EVERY_MS) return;
  await tx.updateOne(COPY, { _id: "rev" }, { $setOnInsert: { key: "rev", n: 0 } }, { upsert: true });
  const rev = await currentRev(tx);
  const rows = await readAll(tx);
  const data = pack(rows);
  const old = await tx.findOne<RowsDoc>(COPY, { _id: "rows" });
  const same = !!old && old.rev === rev && Buffer.from(old.data.buffer).equals(data);
  if (same || !old) return saveCopy(tx, rows, rev, data);
  // Different rows: a new number tells every server to drop what it remembers. Not when someone changed the
  // catalog while this was reading (the number moved on): these rows are then already out of date.
  if (await tx.updateOne(COPY, { _id: "rev", n: rev }, { $inc: { n: 1 } })) await saveCopy(tx, rows, rev + 1, data);
}
