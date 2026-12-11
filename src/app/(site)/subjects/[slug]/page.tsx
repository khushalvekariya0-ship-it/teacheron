import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SubjectPageView } from "@/components/content/SubjectPageView";
import { neutralOrder, relatedSubjects, SUBJECT_PAGE_TUTORS, subjectFacts, tutorsForSubject } from "@/components/content/insights";
import { DEFAULT_SUBJECTS } from "@/lib/data/catalog";
import { DEFAULT_CURRENCY } from "@/lib/money";
import { rateSummary } from "@/lib/search";
import { SITE } from "@/lib/site";
import { breadcrumbList, jsonLdHtml, pageOpenGraph } from "@/lib/seo";
import { PublicSeed } from "@/lib/store/seed";
import { asVisitorSees, listedTutors, publicCatalog, seedSubjects, subjectShown } from "@/server/public";

/** Figures and content come from the database; the page is rebuilt at most once a minute. */
export const revalidate = 60;

type Props = { params: Promise<{ slug: string }> };

/*
 * Built-in subjects are prerendered; subjects added in Admin → Subjects render on demand
 * (dynamicParams stays at its default, true). Names and tutor counts come from the database.
 */
export function generateStaticParams() {
  return DEFAULT_SUBJECTS.map((s) => ({ slug: s.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  // Shown subjects only (bySlug also holds hidden ones): the page returns a 404 for the rest.
  const subject = (await publicCatalog()).subjects.find((s) => s.slug === slug);
  if (!subject) return { title: "Subject", robots: { index: false, follow: true } };
  const count = tutorsForSubject(slug, await listedTutors()).length;
  return {
    title: `${subject.name} tutors: online and in-person lessons`,
    description:
      count > 0
        ? `Compare ${count} ${subject.name} ${count === 1 ? "tutor" : "tutors"} for online and in-person lessons. ${subject.summary} See rates, trials and verified credentials.`
        : `${subject.name} tutoring on ${SITE.name}: ${subject.summary} Post a requirement and tutors who teach it can apply.`,
    alternates: { canonical: `/subjects/${slug}` },
    openGraph: pageOpenGraph({ url: `/subjects/${slug}` }),
    // Thin-content guard: subjects nobody teaches yet stay out of search indexes.
    robots: count === 0 ? { index: false, follow: true } : undefined,
  };
}

export default async function SubjectPage({ params }: Props) {
  const { slug } = await params;
  const [catalog, listed] = await Promise.all([publicCatalog(), listedTutors()]);
  const subject = catalog.subjects.find((s) => s.slug === slug);
  // Unknown, hidden or removed: a real 404. (If the catalog is an older copy, the browser's store decides.)
  if (!subject && !(await subjectShown(slug))) notFound();
  /*
   * In the HTML (for search engines and the first paint): the first tutor cards, as the page's seed, and
   * the figures over all of the subject's tutors, in the currency a visitor's page starts in.
   */
  const tutors = neutralOrder(tutorsForSubject(slug, listed)).map(asVisitorSees);
  const seeded = tutors.slice(0, SUBJECT_PAGE_TUTORS);
  const subjects = await seedSubjects(seeded.flatMap((t) => t.subjects));
  const facts = subjectFacts(tutors, DEFAULT_CURRENCY);
  const related = subject ? relatedSubjects(subject, catalog.subjects, listed) : undefined;
  // Each related subject's count and lowest rate over every listed tutor (the seed holds only this subject's first cards).
  const relatedFigures = related && Object.fromEntries(
    related.map((s) => {
      const teaching = tutorsForSubject(s.slug, listed).map(asVisitorSees);
      return [s.slug, { count: teaching.length, range: rateSummary(teaching, DEFAULT_CURRENCY) }];
    }),
  );
  // The subject's area has no page of its own (only a section of /subjects), so it isn't a level here.
  const jsonLd = subject && breadcrumbList([
    { name: "Subjects", path: "/subjects" },
    { name: subject.name, path: `/subjects/${slug}` },
  ]);

  return (
    <>
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={jsonLdHtml(jsonLd)} />}
      <PublicSeed data={{ tutors: seeded, subjects }}>
        <SubjectPageView
          slug={slug}
          initial={subject}
          initialArea={subject && catalog.categoryBySlug[subject.category]?.name}
          initialFacts={facts}
          initialRelated={related}
          initialRelatedFigures={relatedFigures}
        />
      </PublicSeed>
    </>
  );
}
