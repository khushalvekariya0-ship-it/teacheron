#!/usr/bin/env node
/*
 * Puts a backup made by db-backup.mjs into a NEW database. It never writes into one that already has data,
 * so it can't overwrite anything; the site is then pointed at the new database (see docs/BACKUP.md).
 *
 *   npm run db:restore -- latest --to teacheron_test          into the MongoDB on this computer (.env.local)
 *   npm run db:restore -- latest --to teacheron_2 --live      onto the live server (needs RESTORE_MONGODB_URI)
 *   npm run db:restore -- 2026-12-15_13-00-00 --to ...        a particular backup
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BSON, MongoClient } from "mongodb";
import { NAME, inspect, readDocs, root, safeMessage, settings } from "./backup-common.mjs";

const args = process.argv.slice(2);
const to = args[args.indexOf("--to") + 1];
const which = args[0];
const live = args.includes("--live");

async function restore() {
  if (!which || which.startsWith("--") || !args.includes("--to") || !to) throw new Error("Usage: npm run db:restore -- <backup name | latest> --to <new database name> [--live]");
  if (!/^[A-Za-z0-9_-]{1,38}$/.test(to)) throw new Error("The new database's name can only have letters, numbers, - and _ (38 at most).");
  if (which !== "latest" && !NAME.test(which)) throw new Error(`"${which}" isn't a backup name. See npm run db:backup -- --list`);
  const all = existsSync(settings.dir) ? readdirSync(settings.dir).filter((n) => NAME.test(n) && existsSync(join(settings.dir, n, "manifest.json"))).sort() : [];
  const name = which === "latest" ? all.at(-1) : all.find((n) => n === which);
  if (!name) throw new Error(`No such backup in ${settings.dir}.`);
  if (!live && existsSync(join(root, ".env.local"))) process.loadEnvFile(join(root, ".env.local"));
  const uri = live ? process.env.RESTORE_MONGODB_URI : process.env.MONGODB_URI;
  if (!uri) throw new Error(live ? "RESTORE_MONGODB_URI is empty in .env.backup (a user that may write; the backup user only reads)." : "MONGODB_URI is empty in .env.local.");

  const folder = join(settings.dir, name);
  const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));
  console.log(`Checking backup ${name} (${manifest.collections.length} collections)…`);
  for (const c of manifest.collections) {
    const back = await inspect(join(folder, c.file));
    if (back.count !== c.count || back.sha256 !== c.sha256) throw new Error(`${c.file} is damaged. Use another backup.`);
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 30_000, appName: "restore" });
  try {
    await client.connect();
    const db = client.db(to);
    if ((await db.listCollections({}, { nameOnly: true }).toArray()).length) throw new Error(`The database "${to}" already has data. Choose a new name.`);
    for (const c of manifest.collections) {
      const target = await db.createCollection(c.name);
      let batch = [];
      let bytes = 0;
      const flush = async () => {
        if (batch.length) await target.insertMany(batch, { ordered: false });
        batch = [];
        bytes = 0;
      };
      for await (const raw of readDocs(join(folder, c.file))) {
        // Kept exactly as stored (whole numbers, decimals and dates keep their types).
        batch.push(BSON.deserialize(raw, { promoteValues: false, promoteBuffers: false, bsonRegExp: true }));
        bytes += raw.length;
        if (batch.length >= 1000 || bytes > 8 * 1024 * 1024) await flush();
      }
      await flush();
      if (c.indexes.length) await target.createIndexes(c.indexes);
      const count = await target.countDocuments();
      if (count !== c.count) throw new Error(`${c.name}: ${count} of ${c.count} records restored`);
    }
    console.log(`Restored into the database "${to}": ${manifest.collections.reduce((n, c) => n + c.count, 0)} records, all counts match.`);
  } finally {
    await client.close();
  }
}

try {
  await restore();
} catch (e) {
  console.error(`Restore failed: ${safeMessage(e)}`);
  process.exitCode = 1;
}
