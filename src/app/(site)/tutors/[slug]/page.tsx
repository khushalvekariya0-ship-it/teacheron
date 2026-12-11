import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Panel } from "@/components/marketing/Section";
import { setLiveCatalog, subjectName } from "@/lib/data/catalog";
import { PublicSeed } from "@/lib/store/seed";
import { asVisitorSees, listedTutors, publicCatalog, publishedReviewsFor, seedSubjects, tutorBySlug, tutorProfileExists } from "@/server/public";
import { truncate } from "@/lib/utils";
import { SITE } from "@/lib/site";
import { breadcrumbList, jsonLdHtml, pageOpenGraph, shortTitle } from "@/lib/seo";
import { TutorProfileView } from "@/components/tutor-profile/TutorProfileView";

/** Profiles come from the database and are refreshed at most once a minute; new tutors render on demand. */
export const revalidate = 60;

export async function generateStaticParams() {
  return (await listedTutors()).map((t) => ({ slug: t.slug }));
}

export async function generateMetadata(props: PageProps<"/tutors/[slug]">): Promise<Metadata> {
  const { slug } = await props.params;
  const tutor = await tutorBySlug(slug);
  // Unknown, unlisted or suspended tutors stay out of search indexes.
  if (!tutor) return { title: "Tutor profile", alternates: { canonical: `/tutors/${slug}` }, robots: { index: false } };
  const title = shortTitle(`${tutor.firstName} ${tutor.lastName} — ${tutor.headline}`);
  const description = truncate(tutor.bio.replace(/\s+/g, " "), 158);
  return {
    title,
    description,
    alternates: { canonical: `/tutors/${tutor.slug}` },
    // The profile's own share picture comes from ./opengraph-image.tsx.
    openGraph: pageOpenGraph({ type: "profile", title, description, url: `/tutors/${tutor.slug}`, firstName: tutor.firstName, lastName: tutor.lastName }, { ownImage: true }),
  };
}

export default async function TutorProfilePage(props: PageProps<"/tutors/[slug]">) {
  const { slug } = await props.params;
  const tutor = await tutorBySlug(slug);
  // No profile by this name at all: a real 404. (A hidden profile still renders: its tutor, staff and
  // families already booking them see it once the browser has loaded their data.)
  if (!tutor && !(await tutorProfileExists(slug))) notFound();
  setLiveCatalog(await publicCatalog());
  const reviews = tutor ? await publishedReviewsFor(tutor.id) : [];
  const subjects = await seedSubjects([...(tutor?.subjects ?? []), ...reviews.map((r) => r.subject)]);
  const url = tutor && `${SITE.url}/tutors/${tutor.slug}`;
  // A photo on this site or another https address (the profile shows the same one).
  const photo = tutor?.photoUrl && (/^https:\/\//.test(tutor.photoUrl) ? tutor.photoUrl : tutor.photoUrl.startsWith("/") ? `${SITE.url}${tutor.photoUrl}` : undefined);
  const jsonLd = tutor
    ? [
        {
          "@context": "https://schema.org",
          "@type": "ProfilePage",
          url,
          dateCreated: tutor.joinedAt,
          mainEntity: {
            "@type": "Person",
            "@id": `${url}#person`,
            name: `${tutor.firstName} ${tutor.lastName}`,
            jobTitle: tutor.headline,
            description: truncate(tutor.bio, 300),
            url,
            ...(photo ? { image: photo } : {}),
            knowsAbout: tutor.subjects.map(subjectName),
            knowsLanguage: tutor.languages,
            address: { "@type": "PostalAddress", addressLocality: tutor.city, addressRegion: tutor.state },
          },
        },
        breadcrumbList([
          { name: "Tutors", path: "/tutors" },
          { name: `${tutor.firstName} ${tutor.lastName}`, path: `/tutors/${tutor.slug}` },
        ]),
      ]
    : null;

  return (
    <>
      {jsonLd && <script type="application/ld+json" dangerouslySetInnerHTML={jsonLdHtml(jsonLd)} />}
      <Panel as="div">
        {/* The profile and its reviews are in the server HTML; the browser's store takes over once loaded. */}
        <PublicSeed data={{ tutors: tutor ? [asVisitorSees(tutor)] : [], reviews, subjects }}>
          <TutorProfileView slug={slug} />
        </PublicSeed>
      </Panel>
    </>
  );
}
