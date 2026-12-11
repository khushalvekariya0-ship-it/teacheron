import type { Metadata } from "next";
import { Suspense } from "react";
import { JobsBoard, JobsBoardView } from "@/components/jobs/JobsBoard";
import { PageHero, Panel } from "@/components/marketing/Section";
import { PublicSeed } from "@/lib/store/seed";
import { publishedRequirements, seedSubjects } from "@/server/public";
import { pageOpenGraph } from "@/lib/seo";

/** Published jobs come from the database; the page is rebuilt at most once a minute. */
export const revalidate = 60;

export const metadata: Metadata = {
  title: "Tutor jobs: students and parents looking for a tutor",
  description: "Browse tutoring requirements posted by parents and students across the US. Filter by subject, grade, format, location and budget, then apply with a short note.",
  alternates: { canonical: "/tutor-jobs" },
  openGraph: pageOpenGraph({ url: "/tutor-jobs" }),
};

export default async function TutorJobsPage() {
  const requirements = await publishedRequirements();
  const subjects = await seedSubjects(requirements.map((r) => r.subject));
  return (
    <>
      <PageHero
        size="compact"
        eyebrow="Tutor jobs"
        title="Families looking for a tutor"
        description="Requirements posted by parents and students, with goals, schedule and budget up front. Apply with a short note — phone numbers and emails in messages are hidden automatically."
      />
      <Panel aria-label="Open requirements">
        {/*
         * Prerendered without the address bar's filters: the server renders every open job (search engines
         * and the first paint get the real list); the browser then applies the filters.
         */}
        <PublicSeed data={{ requirements, subjects }}>
          <Suspense fallback={<JobsBoardView qs="" />}>
            <JobsBoard />
          </Suspense>
        </PublicSeed>
      </Panel>
    </>
  );
}
