import { z } from "zod";
import { backendStatus } from "@/server/env";
import { saveError } from "@/server/error-log";
import { clientIp, json, rateLimit, readJson, sameOrigin, tooMany } from "@/server/http";
import { isNoise } from "@/lib/site-errors";

/*
 * POST /api/errors { name, message, stack?, digest?, path }: an error in someone's browser, for Admin → Site errors.
 * Open to visitors, so it is rate limited and always answers the same.
 */
export const dynamic = "force-dynamic";

const schema = z.object({ name: z.string().max(200), message: z.string().min(1).max(500), stack: z.string().max(3000).optional(), digest: z.string().max(100).optional(), path: z.string().max(300) });

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ ok: false }, { status: 403 });
  const limit = rateLimit(`error:${clientIp(request)}`, 20, 10 * 60_000);
  if (!limit.ok) return tooMany(limit.retryAfterSec);
  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return json({ ok: false }, { status: 400 });
  const { path, ...e } = parsed.data;
  if (backendStatus().database && !isNoise(e.name, e.message, e.stack)) await saveError({ source: "browser", where: path.split(/[?#]/)[0], ...e });
  return json({ ok: true });
}
