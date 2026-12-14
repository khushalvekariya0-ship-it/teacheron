import { after } from "next/server";
import { contactSchema, type ContactResponse } from "@/components/content/contact-schema";
import { receiveContactMessage } from "@/server/contact";
import { clientIp, json, rateLimit, readJson, sameOrigin } from "@/server/http";
import { currentSession } from "@/server/session";

/*
 * POST /api/contact — the public contact form. Checked with the same zod schema the form uses, saved for
 * Admin → Messages and emailed to the support address (src/server/contact.ts).
 */
export const dynamic = "force-dynamic";
// The emails go out after the answer, with retries.
export const maxDuration = 60;

const answer = (body: ContactResponse, init?: ResponseInit) => json(body, init);

export async function POST(request: Request) {
  if (!sameOrigin(request)) return answer({ ok: false, error: "This request came from another site." }, { status: 403 });

  const limit = rateLimit(`contact:${clientIp(request)}`, 5, 10 * 60_000);
  if (!limit.ok) {
    return answer(
      { ok: false, error: "Too many messages. Please wait a few minutes before trying again." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  const parsed = contactSchema.safeParse(await readJson(request, 20_000));
  if (!parsed.success) {
    return answer({ ok: false, error: "Please check the highlighted fields.", fieldErrors: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const { website, ...fields } = parsed.data;
  // Honeypot filled in: answer like a success so bots learn nothing, but don't deliver it.
  if (website) return answer({ ok: true, ticketId: "TL-RECEIVED", confirmation: false });

  const session = await currentSession().catch(() => null);
  const received = await receiveContactMessage({ ...fields, userId: session?.user.id });
  if (!received) return answer({ ok: false, error: "We couldn't send your message right now. Please try again shortly." }, { status: 502 });

  after(received.deliver);
  return answer({ ok: true, ticketId: received.ticketId, confirmation: received.confirmation });
}
