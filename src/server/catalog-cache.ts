import "server-only";
import type { Row } from "./tables";
import { Tx } from "./db";
import { readTimings } from "./timings";

/*
 * The subject catalog's raw rows, kept in this server's memory for a few minutes. With 20,000
 * sub-categories, reading them takes long enough that doing it on every page, every /api/state
 * and every action made the site crawl (and builds never finished). Each server instance reads them
 * at most once per TTL; a change made in Admin → Subjects clears this instance's copy at once, and
 * other instances pick it up within the TTL. Actions that edit the catalog always read it fresh.
 */

const TTL_MS = 5 * 60_000;

type CatalogRows = { categories: Row[]; subjects: Row[] };
let cached: { at: number; rows: CatalogRows } | null = null;
let reading: Promise<CatalogRows> | null = null;

async function read(tx: Tx): Promise<CatalogRows> {
  const t0 = Date.now();
  const [categories, subjects] = await Promise.all([
    tx.find<Row>("subject_categories", {}, { sort: { position: 1 } }),
    tx.find<Row>("subjects", {}, { sort: { position: 1 } }),
  ]);
  readTimings.push(`catalog;desc="${subjects.length}";dur=${Date.now() - t0}`);
  return { categories, subjects };
}

/** The catalog's rows: from memory when recent, else read once (requests arriving meanwhile share that read). */
export async function catalogRows(tx: Tx, fresh = false): Promise<CatalogRows> {
  if (fresh) {
    const rows = await read(tx);
    return rows;
  }
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rows;
  // Read outside any transaction: other requests share this read, and must not depend on one request's session.
  reading ??= read(new Tx(tx.db))
    .then((rows) => {
      cached = { at: Date.now(), rows };
      return rows;
    })
    .finally(() => {
      reading = null;
    });
  // An older copy is answered at once while the new one is read; only a brand-new server waits.
  if (cached) {
    reading.catch(() => {});
    return cached.rows;
  }
  return reading;
}

/** After the catalog is changed and saved: remember the new rows, so the next page doesn't read them again. */
export function rememberCatalog(rows: CatalogRows): void {
  cached = { at: Date.now(), rows };
}
