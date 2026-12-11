import "server-only";
import type { Row } from "./tables";
import { Tx } from "./db";
import { noteTiming } from "./timings";

/*
 * The subject catalog's raw rows, kept in this server's memory for a few minutes. With 20,000
 * sub-categories, reading them takes long enough that doing it on every page, every /api/state
 * and every action made the site crawl (and builds never finished). Each server instance reads them
 * at most once per TTL; a change made in Admin → Subjects clears this instance's copy at once, and
 * other instances pick it up within the TTL. Actions that edit the catalog always read it fresh.
 */

const TTL_MS = 5 * 60_000;

type CatalogRows = { categories: Row[]; subjects: Row[] };
type CatalogMemo = {
  cached: { at: number; rows: CatalogRows } | null;
  reading: { gen: number; promise: Promise<CatalogRows> } | null;
  /** Raised by rememberCatalog: a read that started before it must not replace the rows it saved. */
  gen: number;
};

/*
 * One copy per server process, on globalThis: Next compiles this file separately for pages and for route
 * handlers, and module variables would give each its own copy, so a change saved through a route (Admin →
 * Subjects) would not reach the copy pages read.
 */
const memo = ((globalThis as unknown as { __tutorlinkCatalog?: CatalogMemo }).__tutorlinkCatalog ??= { cached: null, reading: null, gen: 0 });

async function read(tx: Tx): Promise<CatalogRows> {
  const t0 = Date.now();
  const [categories, subjects] = await Promise.all([
    tx.find<Row>("subject_categories", {}, { sort: { position: 1 } }),
    tx.find<Row>("subjects", {}, { sort: { position: 1 } }),
  ]);
  noteTiming(`catalog;desc="${subjects.length}";dur=${Date.now() - t0}`);
  return { categories, subjects };
}

/** The catalog's rows: from memory when recent, else read once (requests arriving meanwhile share that read). */
export async function catalogRows(tx: Tx, fresh = false): Promise<CatalogRows> {
  if (fresh) return read(tx);
  const { cached, reading, gen } = memo;
  if (cached && Date.now() - cached.at < TTL_MS) return cached.rows;
  let next = reading && reading.gen === gen ? reading.promise : null;
  if (!next) {
    // Read outside any transaction: other requests share this read, and must not depend on one request's session.
    const promise: Promise<CatalogRows> = read(new Tx(tx.db))
      .then((rows) => {
        if (memo.gen === gen) memo.cached = { at: Date.now(), rows };
        return rows;
      })
      .finally(() => {
        if (memo.reading?.promise === promise) memo.reading = null;
      });
    memo.reading = { gen, promise };
    next = promise;
  }
  // An older copy is answered at once while the new one is read; only a brand-new server waits.
  if (cached) {
    next.catch(() => {});
    return cached.rows;
  }
  return next;
}

/** After the catalog is changed and saved: remember the new rows, so the next page doesn't read them again. */
export function rememberCatalog(rows: CatalogRows): void {
  memo.gen++;
  memo.cached = { at: Date.now(), rows };
}
