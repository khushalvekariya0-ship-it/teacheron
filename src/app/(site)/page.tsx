import type { Metadata } from "next";
import { Hero, Statement, ThreeSteps, SubjectTiles, HowItWorks, GetMatched, FeaturedTutors, WhyTutorLink, Stories, BecomeTutor, HomeFaq, ClosingCta } from "@/components/home/Sections";
import { Programs, LessonModes, Audiences, Resources } from "@/components/home/MoreSections";
import { BentoFeatures } from "@/components/home/BentoFeatures";
import { asVisitorSees, listedTutors, publicCatalog, publishedFaqs, publishedPosts, publishedTestimonials, seedSubjects } from "@/server/public";
import { DEFAULT_SUBJECTS } from "@/lib/data/catalog";
import { SITE } from "@/lib/site";
import { PublicSeed } from "@/lib/store/seed";
import { jsonLdHtml, LOGO, ORGANIZATION_ID, pageOpenGraph } from "@/lib/seo";

/** Figures and content come from the database; the page is rebuilt at most once a minute. */
export const revalidate = 60;

export const metadata: Metadata = {
  title: { absolute: `${SITE.name} — Learn With the Right Tutor. Grow With Every Lesson.` },
  description: SITE.description,
  alternates: { canonical: "/" },
  openGraph: pageOpenGraph({ url: "/" }),
};

export default async function HomePage() {
  const [faqs, testimonials, posts, tutors, catalog] = await Promise.all([publishedFaqs(), publishedTestimonials(), publishedPosts(), listedTutors(), publicCatalog()]);
  /*
   * What the sections show before the browser's store has loaded (and what search engines read): the FAQ,
   * the stories, the newest guides and the featured tutors. Only what's shown, to keep the page light.
   */
  const seed = {
    faqs,
    testimonials,
    blogPosts: [...posts].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3).map((p) => ({ ...p, body: [] })),
    tutors: tutors.filter((t) => t.featured && t.verification.identity === "verified").slice(0, 4).map(asVisitorSees),
  };
  const subjects = await seedSubjects(seed.tutors.flatMap((t) => t.subjects));
  // Built-in subjects an admin hid or removed have no page (it answers 404): their chips search tutors instead.
  const shown = new Set(catalog.subjects.map((s) => s.slug));
  const noPage = DEFAULT_SUBJECTS.filter((s) => !shown.has(s.slug)).map((s) => s.slug);
  const jsonLd = [
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      "@id": ORGANIZATION_ID,
      name: SITE.name,
      url: SITE.url,
      logo: LOGO,
      description: SITE.description,
      areaServed: "US",
    },
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: SITE.name,
      url: SITE.url,
      // No SearchAction: Google retired the sitelinks search box it fed (2024).
      publisher: { "@id": ORGANIZATION_ID },
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: faqs.filter((f) => f.audience !== "tutors").slice(0, 7).map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ];
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={jsonLdHtml(jsonLd)} />
      <PublicSeed data={{ ...seed, subjects }}>
      <Hero />
      <SubjectTiles />
      {/* The rest of this long page is laid out and painted only as it nears the screen (globals.css, "offscreen"). */}
      <div className="offscreen">
        <ThreeSteps />
      </div>
      <div className="offscreen">
        <FeaturedTutors />
      </div>
      <div className="offscreen">
        <Stories />
      </div>
      <div className="offscreen">
        <GetMatched />
      </div>
      <div className="offscreen">
        <HowItWorks />
      </div>
      <div className="offscreen">
        <BentoFeatures />
      </div>
      <div className="offscreen">
        <Statement />
      </div>
      <div className="offscreen">
        <Programs noPage={noPage} />
      </div>
      <div className="offscreen">
        <LessonModes />
      </div>
      <div className="offscreen">
        <WhyTutorLink />
      </div>
      <div className="offscreen">
        <Audiences noPage={noPage} />
      </div>
      <div className="offscreen">
        <BecomeTutor />
      </div>
      <div className="offscreen">
        <Resources />
      </div>
      <div className="offscreen">
        <HomeFaq />
      </div>
      <div className="offscreen">
        <ClosingCta />
      </div>
      </PublicSeed>
    </>
  );
}
