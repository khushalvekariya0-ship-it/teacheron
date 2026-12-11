import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Panel } from "@/components/marketing/Section";
import { GRADE_LABEL, setLiveCatalog, subjectName } from "@/lib/data/catalog";
import { PublicSeed } from "@/lib/store/seed";
import { publicCatalog, publishedRequirements, requirementExists, seedSubjects } from "@/server/public";
import { truncate } from "@/lib/utils";
import { pageOpenGraph, shortTitle } from "@/lib/seo";
import { JobDetail } from "@/components/jobs/JobDetail";
import { budgetRange, locationLabel, modesLabel } from "@/components/jobs/jobUtils";

type Props = { params: Promise<{ id: string }> };

/** Published jobs come from the database (refreshed at most once a minute); new ones render on demand. */
export const revalidate = 60;

export async function generateStaticParams() {
  return (await publishedRequirements()).map((r) => ({ id: r.id }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const job = (await publishedRequirements()).find((r) => r.id === id);
  setLiveCatalog(await publicCatalog());
  if (!job) {
    return { title: "Tutor job", description: "A tutoring requirement posted on TutorLink.", robots: { index: false } };
  }
  // Public fields only — never the owner's name or contact details.
  const summary = `${subjectName(job.subject)} · ${GRADE_LABEL[job.grade]} · ${modesLabel(job.modes)} · ${locationLabel(job)} · ${budgetRange(job)}`;
  return {
    title: shortTitle(job.title),
    description: truncate(`${summary}. ${job.objectives}`, 158),
    alternates: { canonical: `/tutor-jobs/${job.id}` },
    openGraph: pageOpenGraph({ type: "article", title: job.title, description: summary, url: `/tutor-jobs/${job.id}` }),
  };
}

export default async function TutorJobPage({ params }: Props) {
  const { id } = await params;
  const job = (await publishedRequirements()).find((r) => r.id === id);
  // No job by this id at all: a real 404. (A closed or paused one still renders for the family and the
  // tutors who applied or saved it, once the browser has loaded their data.)
  if (!job && !(await requirementExists(id))) notFound();
  const subjects = await seedSubjects(job ? [job.subject] : []);
  return (
    <Panel as="div">
      {/* The open job is in the server HTML; the browser's store takes over once loaded. */}
      <PublicSeed data={{ requirements: job ? [job] : [], subjects }}>
        <JobDetail id={id} />
      </PublicSeed>
    </Panel>
  );
}
