import { z } from "zod";
import { contactMessages, setContactStatus } from "@/server/contact";
import { backendStatus } from "@/server/env";
import { json, readJson, sameOrigin, serverError } from "@/server/http";
import { currentSession } from "@/server/session";
import { hasPermission } from "@/lib/permissions";

/*
 * Admin → Messages: what people sent through the contact form.
 * GET lists them; POST { id, status } marks one answered, or waiting again.
 */
export const dynamic = "force-dynamic";

const changeSchema = z.object({ id: z.string().min(1).max(60), status: z.enum(["open", "answered"]) });

async function staff() {
  const user = (await currentSession())?.user;
  return user && hasPermission(user, "reports.moderate") ? user : null;
}

export async function GET() {
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    if (!(await staff())) return json({ error: "You don't have permission to read these messages." }, { status: 403 });
    return json({ messages: await contactMessages() });
  } catch (e) {
    return serverError(e, "admin-messages");
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ error: "This request came from another site." }, { status: 403 });
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    const me = await staff();
    if (!me) return json({ error: "You don't have permission to change these messages." }, { status: 403 });
    const parsed = changeSchema.safeParse(await readJson(request, 2_000));
    if (!parsed.success) return json({ error: "That change isn't valid." }, { status: 400 });
    if (!(await setContactStatus(me.id, parsed.data.id, parsed.data.status))) return json({ error: "That message no longer exists." }, { status: 404 });
    return json({ messages: await contactMessages() });
  } catch (e) {
    return serverError(e, "admin-messages");
  }
}
