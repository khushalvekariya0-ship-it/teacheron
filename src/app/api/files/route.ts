import type { User } from "@/lib/types";
import { hasPermission, isStaff } from "@/lib/permissions";
import { auditDirect } from "@/server/auth";
import { db } from "@/server/db";
import { json, serverError } from "@/server/http";
import { isOwnPrivatePath, signedDownload, storageReady } from "@/server/media";
import { currentSession } from "@/server/session";

/*
 * GET /api/files?path=<kind>/<owner>/<file> → redirect to a 2-minute signed download link.
 * The uploader can always open their file; others only when they can see the record it belongs to
 * (the other person in the conversation or lesson, or staff whose permissions cover it).
 */
export const dynamic = "force-dynamic";

async function mayOpen(me: User, path: string): Promise<boolean> {
  if (isOwnPrivatePath(path, me.id)) return true;
  const kind = path.split("/")[0];
  const d = await db();
  const isParty = (userId: unknown, tutorId: unknown) => userId === me.id || (!!me.tutorId && tutorId === me.tutorId);
  switch (kind) {
    case "verification":
      return hasPermission(me, "tutors.verify");
    case "messages": {
      if (hasPermission(me, "conversations.read_flagged")) return true;
      const ids = await d.distinct("messages", "conversation_id", { "attachment.path": path });
      const rows = await d.find("conversations", { id: { $in: ids } }, { projection: { user_id: 1, tutor_id: 1 } });
      return rows.some((r) => isParty(r.user_id, r.tutor_id));
    }
    case "disputes": {
      if (hasPermission(me, "disputes.manage")) return true;
      // Evidence that shows contact details (staffOnly) opens only for staff and the person who added it (checked above).
      const disputes = await d.find("disputes", { "evidence.path": path }, { projection: { booking_id: 1, evidence: 1 } });
      const bookings = await d.find("bookings", { id: { $in: disputes.map((x) => x.booking_id) } }, { projection: { id: 1, booker_id: 1, tutor_id: 1 } });
      return disputes.some((x) => {
        const b = bookings.find((y) => y.id === x.booking_id);
        return !!b && isParty(b.booker_id, b.tutor_id) && !(x.evidence as { path?: string; staffOnly?: boolean }[]).some((f) => f.path === path && f.staffOnly);
      });
    }
    case "homework": {
      // The learner (or their parent) who handed it in, and the tutor who set it.
      const rows = await d.find("homework", { "submission.filePath": path }, { projection: { learner_id: 1, tutor_id: 1 } });
      const kids = await d.find("children", { id: { $in: rows.map((r) => r.learner_id) } }, { projection: { id: 1, parent_id: 1 } });
      return rows.some((r) => r.learner_id === me.id || kids.some((c) => c.id === r.learner_id && c.parent_id === me.id) || (!!me.tutorId && r.tutor_id === me.tutorId));
    }
    case "requirements":
      // Job attachments are private to the family that posted the job (tutors only see that files exist).
      return hasPermission(me, "users.read");
    default:
      return false;
  }
}

export async function GET(request: Request) {
  const path = new URL(request.url).searchParams.get("path") ?? "";
  if (!storageReady()) return json({ ok: false, error: "File storage isn't connected yet." }, { status: 503 });
  if (!/^[\w-]+\/[\w-]+\/[\w.-]+$/.test(path)) return json({ ok: false, error: "File not found." }, { status: 404 });
  try {
    const session = await currentSession();
    if (!session) return json({ ok: false, error: "Please sign in to open this file." }, { status: 401 });
    if (!(await mayOpen(session.user, path))) return json({ ok: false, error: "You don't have access to this file." }, { status: 403 });
    // Staff opening someone else's private file (ID documents, evidence, attachments) is always on record.
    if (isStaff(session.user) && !isOwnPrivatePath(path, session.user.id)) await auditDirect(session.user.id, "file.view", "file", path, { kind: path.split("/")[0] });
    return Response.redirect(new URL(await signedDownload(path), request.url), 302);
  } catch (e) {
    return serverError(e, "files");
  }
}
