import "server-only";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { clientConfig, offlineState } from "./offline";
import { buildState } from "./snapshot";

/*
 * What /api/state sends, ready to go: the JSON, its ETag and the same bytes compressed. `next start`
 * compresses pages but not what route handlers answer, so the route sends compressed bytes itself.
 *
 * Visitors (no account) all get the same answer, so each server instance builds theirs at most once every
 * TTL (10 seconds) and hands that copy to every visitor meanwhile, instead of querying the database for each
 * page view. It is compressed once per build, off the request thread, in gzip and in Brotli. A signed-in
 * viewer's own answer is built and compressed for its request (compressFor).
 *
 * A copy is never answered past the TTL. A change made through /api/actions clears its own instance's copy
 * (forgetVisitorState), but on Vercel that route runs in a function of its own, so the instances answering
 * /api/state show a change within the TTL, not at once. A page rendered with newer data than such a copy
 * keeps the job or tutor it was rendered with (JobDetail, useTutor), so a fresh link never reads "not found".
 */

const TTL_MS = 10_000;

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
/** Brotli tuned for JSON that is sent at once: text mode, a middle quality (fast), the size known up front. */
const brotliOptions = (size: number) => ({
  params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    [constants.BROTLI_PARAM_QUALITY]: 5,
    [constants.BROTLI_PARAM_SIZE_HINT]: size,
  },
});

/** Bytes a Response accepts as its body. */
type Bytes = Uint8Array<ArrayBuffer>;

export type StateBody = { etag: string; json: string; gz?: Bytes; br?: Bytes };

/** The weak ETag names the content, whatever the encoding it is sent in. */
export function stateBody(json: string): StateBody {
  return { etag: `W/"${createHash("sha256").update(json).digest("base64url").slice(0, 27)}"`, json };
}

type Entry = StateBody & { at: number };
type Memo = {
  entry: Entry | null;
  building: { gen: number; promise: Promise<Entry> } | null;
  /** Raised by forgetVisitorState: a build that started before it is not kept. */
  gen: number;
  /** The answer without a database, which never changes while the process runs. */
  offline?: Promise<StateBody>;
};

/*
 * One copy per server process. Next compiles this file once for each kind of code that imports it, and
 * module variables would give each compiled copy its own memo, so a forget from one route could miss the
 * copy another route answers from.
 */
const memo = ((globalThis as unknown as { __tutorlinkVisitorState?: Memo }).__tutorlinkVisitorState ??= { entry: null, building: null, gen: 0 });

/** The body with its gzip and Brotli bytes, for an answer many requests share. */
async function withEncodings(body: StateBody): Promise<StateBody> {
  const raw = Buffer.from(body.json);
  const [gz, br] = await Promise.all([gzipAsync(raw, { level: 6 }), brotliAsync(raw, brotliOptions(raw.length))]);
  return { ...body, gz: new Uint8Array(gz), br: new Uint8Array(br) };
}

function build(): Promise<Entry> {
  const startedAt = memo.gen;
  const promise: Promise<Entry> = buildState(null)
    .then(async (state) => {
      const body = await withEncodings(stateBody(JSON.stringify({ state, config: clientConfig(), mfaRequired: false, linkRequired: false })));
      const built: Entry = { ...body, at: Date.now() };
      if (startedAt === memo.gen) memo.entry = built;
      return built;
    })
    .finally(() => {
      if (memo.building?.promise === promise) memo.building = null;
    });
  memo.building = { gen: startedAt, promise };
  return promise;
}

/** The visitor answer: this instance's copy when recent, else built once (requests arriving meanwhile share that build). */
export async function visitorState(): Promise<{ body: StateBody; cached: boolean }> {
  const { entry, building } = memo;
  if (entry && Date.now() - entry.at < TTL_MS) return { body: entry, cached: true };
  const next = building && building.gen === memo.gen ? building.promise : build();
  return { body: await next, cached: false };
}

/**
 * A viewer's own answer, compressed for one request in the encoding its browser takes (Brotli, else gzip).
 * zlib does the work on its thread pool, so other requests carry on meanwhile.
 */
export async function compressFor(body: StateBody, acceptEncoding: string): Promise<StateBody> {
  const raw = Buffer.from(body.json);
  if (raw.length < 1024) return body;
  if (/\bbr\b/.test(acceptEncoding)) return { ...body, br: new Uint8Array(await brotliAsync(raw, brotliOptions(raw.length))) };
  if (/\bgzip\b/.test(acceptEncoding)) return { ...body, gz: new Uint8Array(await gzipAsync(raw, { level: 6 })) };
  return body;
}

/** Without a database everyone gets the site's built-in content (offline.ts): built and compressed once per process. */
export function offlineAnswer(): Promise<StateBody> {
  return (memo.offline ??= withEncodings(stateBody(JSON.stringify({ state: offlineState(), config: clientConfig() }))).catch((e) => {
    memo.offline = undefined;
    throw e;
  }));
}

/** After a change visitors can see: the next visitor request builds a fresh answer. */
export function forgetVisitorState(): void {
  memo.gen++;
  memo.entry = null;
}
