import { diskPath, PRIVATE_BUCKET, readToken, type DownloadGrant } from "@/server/media";
import { sendFile } from "@/server/serve-file";

/*
 * GET /api/storage/file?token=…&download=name — a private file through a short-lived signed link. The
 * link is made by /api/files (or the classroom) only after checking that the viewer may open the file.
 */
export const dynamic = "force-dynamic";

async function serve(request: Request) {
  const url = new URL(request.url);
  const grant = readToken<DownloadGrant>(url.searchParams.get("token") ?? "");
  if (!grant) return new Response("This link has expired. Open the file again from the site.", { status: 403 });
  const full = diskPath(PRIVATE_BUCKET, grant.p);
  if (!full) return new Response("Not found", { status: 404 });
  const download = url.searchParams.get("download");
  return sendFile(request, full, { cache: "private, no-store", download: download ? download.slice(0, 120) : undefined });
}

export const GET = serve;
export const HEAD = serve;
