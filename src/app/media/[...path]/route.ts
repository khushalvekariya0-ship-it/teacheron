import { diskPath, PUBLIC_BUCKET } from "@/server/media";
import { sendFile } from "@/server/serve-file";

/*
 * GET /media/<path> — public files: tutors' profile photos and intro videos (public-media on this
 * server's disk). File names are unique, so they can be cached for a year.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function serve(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  const full = diskPath(PUBLIC_BUCKET, path.map((p) => decodeURIComponent(p)).join("/"));
  if (!full) return new Response("Not found", { status: 404 });
  return sendFile(request, full, { cache: "public, max-age=31536000, immutable" });
}

export const GET = serve;
export const HEAD = serve;
