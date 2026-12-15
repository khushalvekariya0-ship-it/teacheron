/*
 * Shared by db-backup.mjs and db-restore.mjs: settings from .env.backup, and the backup file format.
 *
 * A backup is a folder named by date and time:
 *   <collection>.bson.gz   every document as raw BSON, gzipped (the format mongodump --gzip writes)
 *   manifest.json          written last: counts, checksums and indexes. A folder without it isn't a finished backup.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(join(root, ".env.backup"))) process.loadEnvFile(join(root, ".env.backup"));

export const settings = {
  uri: (process.env.BACKUP_MONGODB_URI ?? "").trim(),
  db: (process.env.BACKUP_MONGODB_DB ?? "").trim() || "teacheron",
  dir: resolve(root, (process.env.BACKUP_DIR ?? "").trim() || "../tutorlink-backups"),
  keep: Math.max(2, Number(process.env.BACKUP_KEEP) || 14),
};

/** Folder names this tool makes; nothing else in the backup folder is ever touched. */
export const NAME = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;

/** Error text without the connection string's user and password. */
export const safeMessage = (e) => String(e?.message ?? e).replace(/(mongodb(?:\+srv)?:\/\/)[^@\s/]*@/gi, "$1***@");

/** The raw documents of one backup file, one Buffer each. Throws when the file is cut short or damaged. */
export async function* readDocs(file) {
  let rest = Buffer.alloc(0);
  const source = createReadStream(file);
  const gunzip = createGunzip();
  source.on("error", (e) => gunzip.destroy(e));
  for await (const chunk of source.pipe(gunzip)) {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let at = 0;
    while (rest.length - at >= 4) {
      const size = rest.readInt32LE(at);
      if (size < 5 || size > 17 * 1024 * 1024) throw new Error(`${file} is damaged`);
      if (rest.length - at < size) break;
      yield rest.subarray(at, at + size);
      at += size;
    }
    rest = rest.subarray(at);
  }
  if (rest.length) throw new Error(`${file} is cut short`);
}

/** How many documents a backup file holds, and a checksum of them. */
export async function inspect(file) {
  const hash = createHash("sha256");
  let count = 0;
  for await (const doc of readDocs(file)) {
    hash.update(doc);
    count++;
  }
  return { count, sha256: hash.digest("hex") };
}
