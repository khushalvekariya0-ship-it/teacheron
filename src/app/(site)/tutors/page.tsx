import type { Metadata } from "next";
import { Suspense } from "react";
import { TutorDirectory, TutorDirectoryFirstPaint } from "@/components/search/TutorDirectory";
import { setLiveCatalog } from "@/lib/data/catalog";
import { listedTutors, publicCatalog } from "@/server/public";
import { SITE } from "@/lib/site";
import { Panel } from "@/components/marketing/Section";

export const metadata: Metadata = {
  title: "Find a tutor",
  description: `Search tutors by subject, grade, schedule, budget and location. Online and in-person tutoring on ${SITE.name}.`,
  alternates: { canonical: "/tutors" },
};

/** Tutors come from the database and are refreshed at most once a minute. */
export const revalidate = 60;

export default async function TutorsPage() {
  const tutors = await listedTutors();
  setLiveCatalog(await publicCatalog());
  return (
    <>
      <Panel aria-label="Find a tutor">
        {/* The search lives in the address bar, which only the browser knows: the server renders the plain list. */}
        <Suspense fallback={<TutorDirectoryFirstPaint initialTutors={tutors} />}>
          <TutorDirectory initialTutors={tutors} />
        </Suspense>
      </Panel>
    </>
  );
}
