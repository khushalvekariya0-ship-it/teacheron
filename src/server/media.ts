import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { GridFSBucket } from "mongodb";
import { mdb } from "./db";
import { env } from "./env";

/*
 * Files on this server's disk (UPLOAD_DIR, "uploads" by default) or, with FILE_STORAGE=mongodb (the default
 * on Vercel, which has no lasting disk), in MongoDB GridFS buckets of the same names. Two folders:
 *   public-media   tutors/<user>/…  profile photos   ·  videos/<user>/…  intro videos   (served at /media/…)
 *   private-files  <kind>/<user>/…  verification documents, message attachments, dispute evidence,
 *                  requirement attachments, classroom boards                    (signed links only)
 * Uploads use short-lived signed upload links issued here after checking who is uploading what; the
 * path always contains the uploader's account id, which is how ownership is checked later.
 */

export const PUBLIC_BUCKET = "public-media";
export const PRIVATE_BUCKET = "private-files";
export type Bucket = typeof PUBLIC_BUCKET | typeof PRIVATE_BUCKET;

export const PRIVATE_KINDS = ["verification", "messages", "disputes", "requirements", "homework"] as const;
export type PrivateKind = (typeof PRIVATE_KINDS)[number];

export const UPLOAD_RULES = {
  video: { bucket: PUBLIC_BUCKET, folder: "videos", maxBytes: 50 * 1024 * 1024, types: ["video/mp4", "video/webm", "video/quicktime"] },
  verification: { bucket: PRIVATE_BUCKET, folder: "verification", maxBytes: 15 * 1024 * 1024, types: ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic"] },
  // Files the other person can open are checked for contact details (src/server/scan.ts), so only types that can be read are allowed.
  messages: { bucket: PRIVATE_BUCKET, folder: "messages", maxBytes: 10 * 1024 * 1024, types: ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  disputes: { bucket: PRIVATE_BUCKET, folder: "disputes", maxBytes: 10 * 1024 * 1024, types: ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  requirements: { bucket: PRIVATE_BUCKET, folder: "requirements", maxBytes: 10 * 1024 * 1024, types: ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  homework: { bucket: PRIVATE_BUCKET, folder: "homework", maxBytes: 10 * 1024 * 1024, types: ["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
} as const;
export type UploadKind = keyof typeof UPLOAD_RULES;

/** Files kept in MongoDB go through one request body, which Vercel caps at 4.5 MB. */
const MONGO_MAX_BYTES = 4 * 1024 * 1024;
export const inMongo = () => env.fileStorage === "mongodb";
const maxBytesFor = (kind: UploadKind) => (inMongo() ? Math.min(UPLOAD_RULES[kind].maxBytes, MONGO_MAX_BYTES) : UPLOAD_RULES[kind].maxBytes);

/* ─── MongoDB (GridFS) ──────────────────────────────────────────────────────── */

const ready = new Set<string>();
async function grid(bucket: Bucket): Promise<GridFSBucket> {
  const db = await mdb();
  if (!ready.has(bucket)) {
    // One file per path: a second upload to the same path is refused, as on disk.
    await db.collection(`${bucket}.files`).createIndex({ filename: 1 }, { unique: true }).catch(() => {});
    ready.add(bucket);
  }
  return new GridFSBucket(db, { bucketName: bucket });
}

export interface StoredFile {
  size: number;
  modified: Date;
  /** The bytes from start to end (inclusive), or the whole file. */
  stream: (start?: number, end?: number) => ReadableStream;
}

/** A stored file's size and a way to read it, or null when there's none. */
export async function openStored(bucket: Bucket, path: string): Promise<StoredFile | null> {
  const full = diskPath(bucket, path);
  if (!full) return null;
  if (!inMongo()) {
    const info = await stat(/*turbopackIgnore: true*/ full).catch(() => null);
    if (!info?.isFile()) return null;
    return {
      size: info.size,
      modified: info.mtime,
      stream: (start, end) => Readable.toWeb(createReadStream(/*turbopackIgnore: true*/ full, start === undefined ? {} : { start, end })) as ReadableStream,
    };
  }
  const g = await grid(bucket);
  const doc = await g.find({ filename: path }).limit(1).next();
  if (!doc) return null;
  return {
    size: doc.length,
    modified: doc.uploadDate,
    // GridFS ends are exclusive.
    stream: (start, end) => Readable.toWeb(g.openDownloadStream(doc._id, start === undefined ? {} : { start, end: (end ?? doc.length - 1) + 1 })) as ReadableStream,
  };
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "application/pdf": "pdf", "text/plain": "txt", "application/msword": "doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};
export const TYPE_BY_EXT: Record<string, string> = Object.fromEntries([...Object.entries(EXT).map(([t, e]) => [e, t]), ["jpeg", "image/jpeg"], ["svg", "image/svg+xml"], ["gif", "image/gif"]]);

const stamp = () => `${Date.now().toString(36)}${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

export const storageReady = () => true;

/* ─── Where files live ──────────────────────────────────────────────────────── */

const root = () => (isAbsolute(env.uploadDir) ? env.uploadDir : join(/* turbopackIgnore: true */ process.cwd(), env.uploadDir));

/** The disk path of a stored file, or null for a path that would leave its folder. */
export function diskPath(bucket: Bucket, path: string): string | null {
  if (!path || path.includes("\0") || path.startsWith("/") || path.includes("\\")) return null;
  const base = join(root(), bucket);
  const full = normalize(join(base, path));
  return full.startsWith(base + sep) ? full : null;
}

export function publicUrl(path: string): string {
  return `/media/${path}`;
}

/** Whether a URL is a file this account uploaded into a public-media folder. */
export function isOwnPublicFile(url: string, folder: "tutors" | "videos", userId: string): boolean {
  return url.startsWith(publicUrl(`${folder}/${userId}/`)) && !url.includes("..");
}

/** Whether a private-files path belongs to this account (`<kind>/<user>/<file>`). */
export function isOwnPrivatePath(path: string, userId: string): boolean {
  const [kind, owner, ...rest] = path.split("/");
  return (PRIVATE_KINDS as readonly string[]).includes(kind) && owner === userId && rest.length === 1 && /^[\w.-]+$/.test(rest[0]);
}

/** Writes a new file (never overwrites one). */
export async function writeFileOnce(bucket: Bucket, path: string, bytes: Uint8Array): Promise<void> {
  const full = diskPath(bucket, path);
  if (!full) throw new Error("Bad file path.");
  if (inMongo()) {
    const g = await grid(bucket);
    if (await g.find({ filename: path }).limit(1).hasNext()) throw Object.assign(new Error("File exists."), { code: "EEXIST" });
    const type = TYPE_BY_EXT[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
    await new Promise<void>((resolve, reject) => {
      const up = g.openUploadStream(path, { metadata: { contentType: type } });
      up.once("finish", () => resolve());
      up.once("error", (e: Error & { code?: unknown }) => reject(e.code === 11000 ? Object.assign(new Error("File exists."), { code: "EEXIST" }) : e));
      up.end(Buffer.from(bytes));
    });
    return;
  }
  await mkdir(dirname(full), { recursive: true });
  const fh = await open(/*turbopackIgnore: true*/ full, "wx");
  try {
    await fh.writeFile(bytes);
  } finally {
    await fh.close();
  }
}

export async function fileExists(bucket: Bucket, path: string): Promise<boolean> {
  const full = diskPath(bucket, path);
  if (full && inMongo()) return (await grid(bucket)).find({ filename: path }).limit(1).hasNext();
  return !!full && (await stat(/*turbopackIgnore: true*/ full).then((s) => s.isFile(), () => false));
}

/** A private file's bytes (for the server's own checks, e.g. src/server/scan.ts). */
export async function readPrivateBytes(path: string): Promise<Buffer> {
  const full = diskPath(PRIVATE_BUCKET, path);
  if (!full) throw new Error("Bad file path.");
  if (inMongo()) {
    const file = await openStored(PRIVATE_BUCKET, path);
    if (!file) throw new Error("No such file.");
    return Buffer.from(await new Response(file.stream()).arrayBuffer());
  }
  return readFile(/*turbopackIgnore: true*/ full);
}

export async function removeFile(bucket: Bucket, path: string): Promise<void> {
  const full = diskPath(bucket, path);
  if (!full) return;
  if (!inMongo()) return void (await rm(full, { force: true }));
  const g = await grid(bucket);
  for (const doc of await g.find({ filename: path }).toArray()) await g.delete(doc._id).catch(() => {});
}

/** The stored files under a folder ("messages/usr_1/"), with their sizes. */
export async function listStored(bucket: Bucket, prefix: string): Promise<{ path: string; size: number; modified: Date }[]> {
  if (inMongo()) {
    const g = await grid(bucket);
    const docs = await g.find({ filename: { $gte: prefix, $lt: `${prefix}\uffff` } }).toArray();
    return docs.map((f) => ({ path: f.filename, size: f.length, modified: f.uploadDate }));
  }
  const dir = diskPath(bucket, prefix.replace(/\/+$/, ""));
  if (!dir) return [];
  const entries = await readdir(/*turbopackIgnore: true*/ dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const base = join(root(), bucket);
  return Promise.all(
    entries.filter((e) => e.isFile()).map(async (e) => {
      const full = join(e.parentPath, e.name);
      const info = await stat(/*turbopackIgnore: true*/ full);
      return { path: full.slice(base.length + 1).split(sep).join("/"), size: info.size, modified: info.mtime };
    }),
  );
}

/** What one account may keep in storage: MongoDB Atlas's free plan has 512 MB for the whole site. */
const accountMaxBytes = () => (inMongo() ? 100 : 1024) * 1024 * 1024;

/* ─── Signed links ──────────────────────────────────────────────────────────── */

let fallbackSecret: Buffer | null = null;
function secret(): Buffer {
  if (env.authSecret.length >= 16) return Buffer.from(env.authSecret);
  if (!fallbackSecret) {
    fallbackSecret = randomBytes(32);
    console.warn("[media] AUTH_SECRET isn't set: upload and download links stop working when the server restarts. Set it in .env.local.");
  }
  return fallbackSecret;
}

/** A signed token for one action on one file until `expires` (ms). */
export function signToken(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const mac = createHmac("sha256", secret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function readToken<T extends { exp: number }>(token: string): T | null {
  const [body, mac] = String(token).split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", secret()).update(body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
    return typeof p.exp === "number" && p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}

export interface UploadGrant {
  b: Bucket;
  p: string;
  t: string;
  max: number;
  exp: number;
}

export interface DownloadGrant {
  p: string;
  exp: number;
}

/* ─── What the rest of the site calls ───────────────────────────────────────── */

/** Stores a profile photo sent as a data URL and returns its public URL. */
export async function storeTutorPhoto(userId: string, dataUrl: string): Promise<string> {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new UploadError("Upload a PNG, JPG or WebP photo.");
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length > 2 * 1024 * 1024) throw new UploadError("That photo is too large. Choose one under 2 MB.");
  const path = `tutors/${userId}/photo-${stamp()}.${EXT[m[1]]}`;
  await writeFileOnce(PUBLIC_BUCKET, path, bytes);
  return publicUrl(path);
}

export class UploadError extends Error {}

/** A one-time link the browser uploads a file to (PUT /api/storage/upload?token=…), valid for 2 hours. */
export async function signedUpload(kind: UploadKind, userId: string, file: { name: string; type: string; size: number }) {
  const rule = UPLOAD_RULES[kind];
  if (!(rule.types as readonly string[]).includes(file.type)) {
    throw new UploadError(kind === "video" ? "Upload an MP4, WebM or MOV video." : kind === "messages" || kind === "homework" || kind === "disputes" ? "Attach a PDF, image (PNG, JPG, WebP), Word (.docx) or text file." : "That file type isn't supported.");
  }
  if (!Number.isFinite(file.size) || file.size <= 0) throw new UploadError("That file is empty.");
  const max = maxBytesFor(kind);
  if (file.size > max) {
    throw new UploadError(kind === "video" ? `Videos must be ${Math.round(max / 1024 / 1024)} MB or smaller here. Paste a YouTube or Vimeo link instead.` : `Files must be ${Math.round(max / 1024 / 1024)} MB or smaller.`);
  }
  const folders = Object.values(UPLOAD_RULES).map((r) => listStored(r.bucket, `${r.folder}/${userId}/`));
  const used = (await Promise.all(folders)).flat().reduce((n, f) => n + f.size, 0);
  if (used + file.size > accountMaxBytes()) throw new UploadError(`Your account has used its ${Math.round(accountMaxBytes() / 1024 / 1024)} MB of file space. Contact support if you need more.`);
  const base = file.name.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "file";
  const path = `${rule.folder}/${userId}/${stamp()}-${base}.${EXT[file.type]}`;
  const token = signToken({ b: rule.bucket, p: path, t: file.type, max, exp: Date.now() + 2 * 3600_000 } satisfies UploadGrant);
  return { bucket: rule.bucket, path, token, publicUrl: rule.bucket === PUBLIC_BUCKET ? publicUrl(path) : null };
}

/** Saves bytes the server already checked into private-files (classroom boards and snapshots). */
export async function storePrivateBytes(path: string, bytes: Buffer, contentType: string): Promise<void> {
  void contentType;
  await writeFileOnce(PRIVATE_BUCKET, path, bytes);
}

/** A unique, sortable file-name stem. */
export const fileStamp = stamp;

/** A short-lived download link for a private file (GET /api/storage/file?token=…). */
export async function signedDownload(path: string, seconds = 120): Promise<string> {
  if (!diskPath(PRIVATE_BUCKET, path)) throw new Error("Bad file path.");
  return `/api/storage/file?token=${encodeURIComponent(signToken({ p: path, exp: Date.now() + seconds * 1000 } satisfies DownloadGrant))}`;
}

/** The private-files path a signed download link points at (null when it isn't one, or has expired). */
export function pathOfSignedDownload(url: string): string | null {
  const m = /[?&]token=([^&]+)/.exec(url);
  return m ? (readToken<DownloadGrant>(decodeURIComponent(m[1]))?.p ?? null) : null;
}

/** Removes a file this account replaced (old photo or video). Failures are logged, not thrown. */
export async function removePublicFile(url: string | undefined) {
  if (!url || !url.startsWith(publicUrl(""))) return;
  const path = url.slice(publicUrl("").length);
  await removeFile(PUBLIC_BUCKET, path).catch((e) => console.warn("[media] couldn't remove", path, (e as Error).message));
}
