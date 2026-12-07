import "server-only";
import type { AnyBulkWriteOperation, Document } from "mongodb";
import { ago, db, mdb } from "./db";

/*
 * Tutor stats shown on profiles and cards, and used by the Top tutor badge (src/lib/tutor-badges.ts). Run by
 * the scheduler; both are counted from real data:
 * - lessons completed: lessons that ended as completed (or the student didn't show, which the tutor is paid for);
 * - response time: the median time, over the last 90 days, from a learner's message (the first of a run) to the
 *   tutor's next reply, in whole hours (at least 1). Messages still unanswered count up to now. Fewer than
 *   3 such messages: no figure.
 * Only tutors whose figure changed are written.
 */

const HOUR = 3_600_000;

/** The median (the mean of the two middle values for an even count). */
function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Median reply time in hours per tutor, from the last 90 days of messages. */
async function replyHours(): Promise<Map<string, number[]>> {
  const d = await db();
  const since = ago(90 * 86_400);
  const conversationIds = await d.distinct("messages", "conversation_id", { created_at: { $gt: since } });
  const conversations = await d.find("conversations", { id: { $in: conversationIds } }, { projection: { id: 1, tutor_id: 1 } });
  const tutorOf = new Map(conversations.map((c) => [String(c.id), c.tutor_id as string | null]));

  const now = Date.now();
  const hourAgo = now - HOUR;
  const out = new Map<string, number[]>();
  const add = (tutorId: string, askedAt: number, repliedAt: number | null) => {
    // A message from the last hour that hasn't been answered yet doesn't count against the tutor.
    if (repliedAt === null && askedAt >= hourAgo) return;
    const list = out.get(tutorId) ?? [];
    list.push(((repliedAt ?? now) - askedAt) / HOUR);
    out.set(tutorId, list);
  };

  // Each conversation's messages in order; a learner's message that starts a run waits for the tutor's next message.
  const cursor = (await mdb())
    .collection("messages")
    .find({ created_at: { $gt: since } }, { projection: { _id: 0, conversation_id: 1, sender_id: 1, created_at: 1 } })
    .sort({ conversation_id: 1, created_at: 1 });
  let conversation: string | null = null;
  let prevSender: string | null = null;
  let waiting: { at: number; iso: string }[] = [];
  const flush = () => {
    const tutorId = conversation === null ? null : tutorOf.get(conversation);
    if (tutorId) for (const w of waiting) add(tutorId, w.at, null);
    waiting = [];
  };
  for await (const m of cursor as AsyncIterable<Document>) {
    const cid = String(m.conversation_id);
    if (cid !== conversation) {
      flush();
      conversation = cid;
      prevSender = null;
    }
    const tutorId = tutorOf.get(cid);
    const sender = (m.sender_id as string | null) ?? null;
    const iso = String(m.created_at);
    if (!tutorId) continue;
    if (sender === tutorId) {
      // The tutor's reply answers every waiting message sent before it.
      const at = Date.parse(iso);
      waiting = waiting.filter((w) => {
        if (w.iso < iso) {
          add(tutorId, w.at, at);
          return false;
        }
        return true;
      });
    } else if (sender !== null && (prevSender === null || prevSender === tutorId)) {
      waiting.push({ at: Date.parse(iso), iso });
    }
    prevSender = sender;
  }
  flush();
  return out;
}

export async function refreshTutorStats(): Promise<number> {
  const d = await db();
  const [tutors, lessons, replies] = await Promise.all([
    d.find("tutors", {}, { projection: { id: 1, lessons_completed: 1, response_time_hours: 1 } }),
    d.aggregate<{ _id: string; n: number }>("bookings", [{ $match: { status: { $in: ["completed", "no_show_student"] } } }, { $group: { _id: "$tutor_id", n: { $sum: 1 } } }]),
    replyHours(),
  ]);
  const completed = new Map(lessons.map((l) => [l._id, l.n]));

  const ops: AnyBulkWriteOperation<{ _id: string }>[] = [];
  let changed = 0;
  for (const t of tutors) {
    const id = String(t.id);
    const set: Record<string, number | null> = {};
    const n = completed.get(id) ?? 0;
    if (t.lessons_completed !== n) {
      set.lessons_completed = n;
      changed++;
    }
    const asks = replies.get(id) ?? [];
    const hours = asks.length >= 3 ? Math.max(1, Math.ceil(median(asks))) : null;
    if ((t.response_time_hours ?? null) !== hours) {
      set.response_time_hours = hours;
      changed++;
    }
    if (Object.keys(set).length) ops.push({ updateOne: { filter: { _id: id }, update: { $set: set } } });
  }
  if (ops.length) await (await mdb()).collection<{ _id: string }>("tutors").bulkWrite(ops, { ordered: false });
  return changed;
}
