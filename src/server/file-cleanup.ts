import "server-only";
import { ago, db, nowIso } from "./db";
import { listStored, PRIVATE_BUCKET, PUBLIC_BUCKET, publicUrl, removeFile } from "./media";

/*
 * Keeps file storage tidy: files that were uploaded but never attached to anything, and the files of a
 * deleted account that nobody else needs.
 */

const DAY = 86_400_000;
/** Uploaded this long ago and still attached to nothing (an upload link works for 2 hours; a form is rarely open for days). */
const UNATTACHED_AFTER = 7 * DAY;

/** Where an uploaded file's path or address can be stored. Classroom pictures have their own rules (src/server/classroom.ts). */
const HOLDERS: { table: string; fields: string[] }[] = [
  { table: "messages", fields: ["attachment"] },
  { table: "homework", fields: [] },
  { table: "disputes", fields: ["evidence"] },
  { table: "requirements", fields: ["attachments"] },
  { table: "applications", fields: [] },
  { table: "verification_requests", fields: ["documents"] },
  { table: "onboarding_drafts", fields: [] },
  { table: "tutors", fields: ["photo_url", "intro_video_url"] },
  { table: "contact_flags", fields: [] },
  { table: "safety_appeals", fields: [] },
];

/** Removes uploads that were never attached. Runs at most once a day; a file that is found anywhere is kept. */
export async function removeUnattachedFiles(): Promise<number> {
  const d = await db();
  const key = "file_cleanup";
  await d.updateOne("platform_settings", { _id: key }, { $setOnInsert: { key, value: { lastRunAt: "1970-01-01T00:00:00.000Z" }, updated_at: nowIso() } }, { upsert: true });
  if (!(await d.updateOne("platform_settings", { _id: key, "value.lastRunAt": { $lt: ago(24 * 3600) } }, { $set: { value: { lastRunAt: nowIso() }, updated_at: nowIso() } }))) return 0;

  const before = Date.now() - UNATTACHED_AFTER;
  const old: { bucket: typeof PUBLIC_BUCKET | typeof PRIVATE_BUCKET; path: string; name: string }[] = [];
  for (const [bucket, folder] of [[PUBLIC_BUCKET, "videos"], ...["messages", "homework", "disputes", "requirements", "verification"].map((f) => [PRIVATE_BUCKET, f] as const)] as const) {
    for (const f of await listStored(bucket, `${folder}/`)) if (f.modified.getTime() < before) old.push({ bucket, path: f.path, name: bucket === PUBLIC_BUCKET ? publicUrl(f.path) : f.path });
  }
  if (!old.length) return 0;

  // Every stored text that mentions an upload folder. If any of this can't be read, nothing is removed.
  const used: string[] = [];
  for (const h of HOLDERS) {
    const rows = await d.find(h.table, {}, h.fields.length ? { projection: Object.fromEntries(h.fields.map((f) => [f, 1])) } : {});
    used.push(JSON.stringify(rows));
  }
  const unattached = old.filter((f) => !used.some((text) => text.includes(f.name)));
  for (const f of unattached) await removeFile(f.bucket, f.path);
  if (unattached.length) console.info(`[files] removed ${unattached.length} uploads that were never attached`);
  return unattached.length;
}

/**
 * A deleted account's own files: photo, video, ID documents and job attachments. Files in messages, homework and
 * disputes stay, because they are part of the other person's records too.
 */
export async function removeAccountFiles(userId: string): Promise<void> {
  for (const [bucket, folder] of [[PUBLIC_BUCKET, "tutors"], [PUBLIC_BUCKET, "videos"], [PRIVATE_BUCKET, "verification"], [PRIVATE_BUCKET, "requirements"]] as const) {
    for (const f of await listStored(bucket, `${folder}/${userId}/`)) await removeFile(bucket, f.path);
  }
}
