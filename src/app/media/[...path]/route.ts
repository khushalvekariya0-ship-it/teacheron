import { PUBLIC_BUCKET } from "@/server/media";
import { sendFile } from "@/server/serve-file";

/*
 * GET /media/<path> — public files: tutors' profile photos and intro videos (public-media, on disk or in MongoDB). File names are unique, so they can be cached for a year.
 */
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function serve(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  const res = await sendFile(request, PUBLIC_BUCKET, path.map((p) => decodeURIComponent(p)).join("/"), { cache: "public, max-age=31536000, immutable" });
  // A CDN in front of the site (Vercel's, for one) caches function responses only when told to. Only whole files: misses and byte ranges stay uncached there.
  // For an hour, not a year: a photo or video its tutor replaced or deleted must stop being served soon after.
  if (res.status === 200) res.headers.set("CDN-Cache-Control", "public, max-age=3600");
  return res;
}

export const GET = serve;
export const HEAD = serve;
