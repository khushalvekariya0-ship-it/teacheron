import { db } from "@/server/db";
import { backendStatus } from "@/server/env";
import { json, serverError } from "@/server/http";
import { Loader } from "@/server/load";
import { currentSession } from "@/server/session";

/*
 * GET /api/chat?id=<conversation> — the newest message's id, whether it was read, and who blocked the chat.
 * An open chat asks this every few seconds and loads /api/state only when the answer differs from what it shows.
 * With &messages=1 (the live classroom, told by the other side that a message was just saved): also the latest
 * messages, as saved (already checked and masked), so the class chat shows them without loading everything.
 * Only for the two people in the conversation.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!id || id.length > 120) return json({ error: "Which conversation?" }, { status: 400 });
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    const me = (await currentSession())?.user;
    if (!me) return json({ error: "Please sign in." }, { status: 401 });
    const d = await db();
    const [chat, last] = await Promise.all([
      d.findOne("conversations", { id }, { projection: { user_id: 1, tutor_id: 1, blocked_by: 1 } }),
      d.findOne("messages", { conversation_id: id }, { sort: { created_at: -1 }, projection: { id: 1, read_at: 1 } }),
    ]);
    if (!chat || (chat.user_id !== me.id && !(me.tutorId && chat.tutor_id === me.tutorId))) return json({ error: "Conversation not found." }, { status: 404 });
    const answer = { lastId: last?.id ?? null, lastRead: !!last?.read_at, blockedBy: chat.blocked_by ?? null };
    if (new URL(request.url).searchParams.get("messages") !== "1") return json(answer);
    // The latest 20, oldest first, made into messages the same way as in /api/state.
    const rows = await d.find("messages", { conversation_id: id }, { sort: { created_at: -1 }, limit: 20 });
    const L = new Loader(d);
    L.add("messages", rows.reverse());
    return json({ ...answer, messages: L.data.messages });
  } catch (e) {
    return serverError(e, "chat");
  }
}
