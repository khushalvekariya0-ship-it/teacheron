import { NextResponse } from "next/server";
import { siteOrigin } from "@/server/auth";

/*
 * GET /auth/confirm?token_hash=…&type=…
 * Emailed confirmation and reset links from the old sign-in service pointed here. The site now confirms
 * emails and resets passwords with its own 6-digit codes and reset links, so these old links can't work:
 * the person is sent to the sign-in page (or, for a reset link, to ask for a new reset email) and nothing
 * about their account changes.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const type = new URL(request.url).searchParams.get("type");
  return NextResponse.redirect(new URL(`/login?error=${type === "recovery" ? "reset" : "link"}`, siteOrigin(request)));
}
