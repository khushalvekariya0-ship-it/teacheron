import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Panel } from "@/components/marketing/Section";
import { RequirementWizard } from "@/components/requirements/RequirementWizard";
import { SESSION_COOKIE } from "@/server/session-cookie";
import { pageOpenGraph } from "@/lib/seo";

export const metadata: Metadata = {
  title: "Post a requirement",
  description: "Tell tutors what you need — subject, goals, schedule and budget — and let qualified tutors apply. Free for families; only your city and ZIP are shown.",
  alternates: { canonical: "/post-requirement" },
  openGraph: pageOpenGraph({ url: "/post-requirement" }),
};

export default async function PostRequirementPage() {
  /*
   * Rendered per request: a visitor without a session (and every search engine) gets the introduction in
   * the HTML, a signed-in family the wizard's loading frame. The browser's store has the final say.
   * No Suspense boundary: per request, the wizard's search params are known on the server, and React sends
   * a large boundary's fallback first with the content in a hidden copy (two headings in the HTML).
   */
  const signedIn = (await cookies()).has(SESSION_COOKIE);
  return (
    <Panel as="div">
      <RequirementWizard signedIn={signedIn} />
    </Panel>
  );
}
