import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Panel } from "@/components/marketing/Section";
import { GRADE_LABEL, setLiveCatalog, subjectName } from "@/lib/data/catalog";
import { publicCatalog, publishedRequirements, requirementExists } from "@/server/public";
import { truncate } from "@/lib/utils";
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
    title: job.title,
    description: truncate(`${summary}. ${job.objectives}`, 158),
    alternates: { canonical: `/tutor-jobs/${job.id}` },
    openGraph: { title: job.title, description: summary, type: "article" },
  };
}

export default async function TutorJobPage({ params }: Props) {
  const { id } = await params;
  if (!(await publishedRequirements()).some((r) => r.id === id) && !(await requirementExists(id))) notFound();
  return (
    <Panel as="div">
      <JobDetail id={id} />
    </Panel>
  );
}
