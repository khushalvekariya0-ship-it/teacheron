import type { Metadata } from "next";
import { Suspense } from "react";
import { TutorDirectory, TutorDirectoryView } from "@/components/search/TutorDirectory";
import { SITE } from "@/lib/site";
import { PublicSeed } from "@/lib/store/seed";
import { Panel } from "@/components/marketing/Section";
import { asVisitorSees, listedTutors, seedSubjects } from "@/server/public";
import { pageOpenGraph } from "@/lib/seo";

/** Tutors come from the database; the page is rebuilt at most once a minute. */
export const revalidate = 60;

export const metadata: Metadata = {
  title: "Find a tutor: online and in-person private tutors",
  description: `Search tutors by subject, grade, schedule, budget and location. Online and in-person tutoring across the U.S. on ${SITE.name}.`,
  alternates: { canonical: "/tutors" },
  openGraph: pageOpenGraph({ url: "/tutors" }),
};

export default async function TutorsPage() {
  const tutors = (await listedTutors()).map(asVisitorSees);
  const subjects = await seedSubjects(tutors.flatMap((t) => t.subjects));
  return (
    <>
      <Panel aria-label="Find a tutor">
        {/*
         * The page is prerendered without the address bar's search, so the server renders every tutor
         * (search engines, and the first paint, get the real list); the browser then shows the search.
         */}
        <PublicSeed data={{ tutors, subjects }}>
          <Suspense fallback={<TutorDirectoryView qs="" />}>
            <TutorDirectory />
          </Suspense>
        </PublicSeed>
      </Panel>
    </>
  );
}
