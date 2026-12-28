import { after } from "next/server";
import { readToken, writeFileOnce, type UploadGrant } from "@/server/media";
import { json, sameOrigin } from "@/server/http";
import { checkStoredFile } from "@/server/scan";
import { fileProblem } from "@/server/file-safety";
import { noteError } from "@/server/error-log";

/*
 * PUT /api/storage/upload?token=… with the file as the body. The token comes from POST /api/uploads,
 * which checks who is uploading what; it allows exactly one file, of one type and size limit, at one
 * path, for two hours. A file is never overwritten, and one that isn't what it says or could be harmful
 * (src/server/file-safety.ts) is never stored.
 */
export const dynamic = "force-dynamic";

export async function PUT(request: Request) {
  if (!sameOrigin(request)) return json({ ok: false, error: "This request came from another site." }, { status: 403 });
  const grant = readToken<UploadGrant>(new URL(request.url).searchParams.get("token") ?? "");
  if (!grant) return json({ ok: false, error: "This upload link has expired. Please try again." }, { status: 403 });
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim();
  if (type !== grant.t) return json({ ok: false, error: "That file type isn't supported." }, { status: 415 });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > grant.max) return json({ ok: false, error: "That file is too large." }, { status: 413 });
  if (!request.body) return json({ ok: false, error: "That file is empty." }, { status: 400 });
  // Read with a running size check, so a body larger than the limit is stopped early.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > grant.max) {
      await reader.cancel().catch(() => {});
      return json({ ok: false, error: "That file is too large." }, { status: 413 });
    }
    chunks.push(value);
  }
  if (!size) return json({ ok: false, error: "That file is empty." }, { status: 400 });
  const bytes = Buffer.concat(chunks);
  const problem = await fileProblem(bytes, grant.t);
  if (problem) return json({ ok: false, error: problem }, { status: 422 });
  try {
    await writeFileOnce(grant.b, grant.p, bytes);
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST") return json({ ok: false, error: "This upload was already used." }, { status: 409 });
    console.error("[storage/upload]", (e as Error).message);
    noteError("storage/upload", e);
    return json({ ok: false, error: "The upload didn't finish. Please try again." }, { status: 500 });
  }
  // Homework files are read for contact details before the tutor gets them. That takes a few seconds, so it starts
  // now, while the student is still writing; submitting uses (or waits for) this result.
  if (grant.p.startsWith("homework/")) after(() => checkStoredFile(grant.p).then(() => {}));
  return json({ ok: true, path: grant.p });
}
