import { z } from "zod";
import { backendStatus } from "@/server/env";
import { listErrors, setErrorStatus } from "@/server/error-log";
import { json, readJson, sameOrigin, serverError } from "@/server/http";
import { currentSession } from "@/server/session";
import { hasPermission } from "@/lib/permissions";

/*
 * Admin → Site errors. GET lists them; POST { id, status } marks one fixed, or open again.
 */
export const dynamic = "force-dynamic";

const changeSchema = z.object({ id: z.string().min(1).max(60), status: z.enum(["open", "fixed"]) });
const allowed = async () => hasPermission((await currentSession())?.user, "settings.manage");

export async function GET() {
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    if (!(await allowed())) return json({ error: "You don't have permission to see site errors." }, { status: 403 });
    return json({ errors: await listErrors() });
  } catch (e) {
    return serverError(e, "admin-errors");
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ error: "This request came from another site." }, { status: 403 });
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    if (!(await allowed())) return json({ error: "You don't have permission to change site errors." }, { status: 403 });
    const parsed = changeSchema.safeParse(await readJson(request, 2_000));
    if (!parsed.success) return json({ error: "That change isn't valid." }, { status: 400 });
    if (!(await setErrorStatus(parsed.data.id, parsed.data.status))) return json({ error: "That error is no longer listed." }, { status: 404 });
    return json({ errors: await listErrors() });
  } catch (e) {
    return serverError(e, "admin-errors");
  }
}
