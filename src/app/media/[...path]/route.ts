import { PUBLIC_BUCKET } from "@/server/media";
import { sendFile } from "@/server/serve-file";

/*
 * GET /media/<path> — public files: tutors' profile photos and intro videos (public-media, on disk or in MongoDB). File names are unique, so they can be cached for a year.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function serve(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  return sendFile(request, PUBLIC_BUCKET, path.map((p) => decodeURIComponent(p)).join("/"), { cache: "public, max-age=31536000, immutable" });
}

export const GET = serve;
export const HEAD = serve;
