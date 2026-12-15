#!/usr/bin/env node
/*
 * Copies the whole live database (accounts, bookings, payments, messages, and uploaded files when they are
 * kept in MongoDB) into a dated folder on this computer. It only reads from the database.
 *
 *   npm run db:backup             make a backup now
 *   npm run db:backup -- --list   show the backups there are
 *
 * Settings are in .env.backup (see docs/BACKUP.md). Each backup is read back and checked before it counts.
 * The newest BACKUP_KEEP (14) are kept and older ones deleted, except when the database has suddenly lost
 * many of its accounts: then nothing is deleted, so the good copies survive.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { MongoClient } from "mongodb";
import { NAME, inspect, safeMessage, settings } from "./backup-common.mjs";

const scheduled = process.argv.includes("--scheduled");
const { uri, db: dbName, dir, keep } = settings;

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};
const mb = (bytes) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 2 : 0)} MB`;
const sizeOf = (folder) => readdirSync(folder).reduce((n, f) => n + statSync(join(folder, f)).size, 0);
const say = (line) => {
  console.log(line);
  try {
    appendFileSync(join(dir, "backup.log"), `${stamp()}  ${line}\n`);
  } catch {}
};
/** Finished backups, newest first. */
const finished = () => (existsSync(dir) ? readdirSync(dir).filter((n) => NAME.test(n) && existsSync(join(dir, n, "manifest.json"))).sort().reverse() : []);
const manifestOf = (name) => JSON.parse(readFileSync(join(dir, name, "manifest.json"), "utf8"));

async function copy(db, session, info, folder) {
  const { name } = info;
  const hash = createHash("sha256");
  let count = 0;
  const cursor = db.collection(name).find({}, { raw: true, session });
  const docs = (async function* () {
    for await (const doc of cursor) {
      hash.update(doc);
      count++;
      yield doc;
    }
  })();
  const file = join(folder, `${encodeURIComponent(name)}.bson.gz`);
  await pipeline(Readable.from(docs, { objectMode: true, highWaterMark: 16 }), createGzip(), createWriteStream(file));
  const sha256 = hash.digest("hex");
  // Read back from the disk: a backup that can't be read is no backup.
  const back = await inspect(file);
  if (back.count !== count || back.sha256 !== sha256) throw new Error(`The copy of ${name} doesn't match what was read`);
  const indexes = (await db.collection(name).listIndexes().toArray()).filter((i) => i.name !== "_id_").map((i) => Object.fromEntries(Object.entries(i).filter(([k]) => k !== "v" && k !== "ns")));
  return { name, file: `${encodeURIComponent(name)}.bson.gz`, count, sha256, indexes };
}

async function backup() {
  if (!uri) throw new Error("BACKUP_MONGODB_URI is empty. Put the live database's connection string in .env.backup (see docs/BACKUP.md).");
  mkdirSync(dir, { recursive: true });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 30_000, appName: "backup" });
  const name = stamp();
  const working = join(dir, `${name}.unfinished`);
  try {
    await client.connect();
    const db = client.db(dbName);
    const list = (await db.listCollections().toArray()).filter((c) => c.type === "collection" && !c.name.startsWith("system.")).sort((a, b) => a.name.localeCompare(b.name));
    if (!list.some((c) => c.name === "users")) throw new Error(`There is no TutorLink data in a database named "${dbName}" on that server. Check BACKUP_MONGODB_DB in .env.backup.`);

    // Everything as it was at one moment, so a booking and its payment always match. Uploaded files' contents
    // never change once stored, so they are copied afterwards, without holding that moment open for long.
    const isContents = (c) => c.name.endsWith(".chunks");
    const run = async (session) => {
      rmSync(working, { recursive: true, force: true });
      mkdirSync(working);
      const out = [];
      for (const c of list.filter((x) => !isContents(x))) out.push(await copy(db, session, c, working));
      return out;
    };
    let collections;
    let oneMoment = true;
    const session = client.startSession({ snapshot: true });
    try {
      collections = await run(session);
    } catch (e) {
      // SnapshotUnavailable, SnapshotTooOld, or a server that doesn't offer it.
      if (![246, 239, 72, 123, 20].includes(e?.code)) throw e;
      oneMoment = false;
      collections = await run(undefined);
    } finally {
      await session.endSession();
    }
    for (const c of list.filter(isContents)) collections.push(await copy(db, undefined, c, working));

    const users = collections.find((c) => c.name === "users").count;
    writeFileSync(join(working, "manifest.json"), JSON.stringify({ format: 1, database: dbName, at: new Date().toISOString(), oneMoment, collections }, null, 2));
    const previous = finished();
    renameSync(working, join(dir, name));
    say(`OK  ${name}: ${collections.length} collections, ${collections.reduce((n, c) => n + c.count, 0)} records, ${users} accounts, ${mb(sizeOf(join(dir, name)))}`);

    // Compared with the largest recent backup, so a second bad day doesn't look normal.
    const most = Math.max(0, ...previous.map((p) => manifestOf(p).collections.find((c) => c.name === "users")?.count ?? 0));
    if (most >= 4 && users < most / 2) {
      throw new Error(`The backup was saved, but the database now has ${users} accounts and an earlier backup has ${most}. If that isn't expected, data was lost. No old backups were deleted.`);
    }
    for (const old of finished().slice(keep)) {
      rmSync(join(dir, old), { recursive: true, force: true });
      say(`    deleted the old backup ${old}`);
    }
  } finally {
    if (NAME.test(name) && existsSync(working)) rmSync(working, { recursive: true, force: true });
    await client.close();
  }
}

if (process.argv.includes("--list")) {
  const all = finished();
  console.log(`${all.length} backup(s) in ${dir}`);
  for (const n of all) {
    const m = manifestOf(n);
    console.log(`  ${n}   ${m.collections.find((c) => c.name === "users")?.count ?? "?"} accounts   ${m.collections.reduce((t, c) => t + c.count, 0)} records   ${mb(sizeOf(join(dir, n)))}`);
  }
} else {
  try {
    await backup();
  } catch (e) {
    const message = safeMessage(e);
    say(`FAILED  ${message}`);
    process.exitCode = 1;
    // Nobody watches a scheduled run, so a failure shows a window.
    if (scheduled && process.platform === "win32") {
      const script = "$s = New-Object -ComObject WScript.Shell; [void]$s.Popup($env:BACKUP_MESSAGE, 0, 'TutorLink backup failed', 48)";
      spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script], { env: { ...process.env, BACKUP_MONGODB_URI: "", BACKUP_MESSAGE: message }, detached: true, stdio: "ignore", windowsHide: true }).unref();
    }
  }
}
