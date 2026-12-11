import { indexableMetros, indexableSubjects } from "@/components/content/insights";
import { setLiveCatalog } from "@/lib/data/catalog";
import { metroLabel } from "@/lib/data/geo";
import { SITE } from "@/lib/site";
import { listedTutors, publicCatalog, publishedFaqs, publishedPosts } from "@/server/public";

/*
 * /llms.txt (llmstxt.org): a plain-text map of the site for AI assistants and answer engines: what
 * TutorLink is, its main pages, guides, subjects and the public FAQ, each with a link. Only pages that
 * are in the sitemap are listed. Rebuilt from the database at most once an hour, like the sitemap.
 */
export const revalidate = 3600;

const link = (title: string, path: string, note?: string) => `- [${title}](${SITE.url}${path === "/" ? "" : path})${note ? `: ${note}` : ""}`;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export async function GET() {
  const [tutors, posts, faqs, catalog] = await Promise.all([listedTutors(), publishedPosts(), publishedFaqs(), publicCatalog()]);
  setLiveCatalog(catalog);
  const subjects = indexableSubjects(tutors);
  const metros = indexableMetros(tutors);

  const lines = [
    `# ${SITE.name}`,
    "",
    `> ${SITE.description}`,
    "",
    `${SITE.name} is a tutoring marketplace. Families and students search and compare tutors, message them on the site, book a lesson (often a trial first) and pay per lesson, with no subscription. Tutors create a profile, get verified and apply to tutoring requirements that families post.`,
    "",
    "## Find a tutor",
    link("Find a tutor", "/tutors", "search tutors by subject, grade, schedule, budget and location, online or in person"),
    link("Help me find a tutor", "/concierge", "describe what you need and get a shortlist of matching tutors, no account required"),
    link("Browse subjects", "/subjects", "every subject area tutors teach on the site"),
    link("Tutors by city", "/locations", "in-person tutors by city, and online tutors available anywhere"),
    link("Post a requirement", "/post-requirement", "describe what you need and let tutors apply"),
    link("Free English level test", "/english-level-test", "24 questions from A1 to C2 with an estimated level"),
    "",
    "## How it works",
    link("How it works", "/how-it-works", "searching, messaging, booking, payments and how tutor matching is scored"),
    link("Pricing", "/pricing", "what families pay per lesson, and tutor plans, commission and job credits"),
    link("Trust & safety", "/trust-safety", "tutor verification, honest reviews, protected messaging and safeguarding minors"),
    link("Safety guidelines", "/safety", "practical safety advice for families and tutors"),
    link("For parents", "/for-parents", "parent accounts, child profiles, attendance, homework and progress notes"),
    link("For students", "/for-students", "finding a tutor for a specific course or exam"),
    link("Frequently asked questions", "/faq"),
    "",
    "## For tutors",
    link("Become a tutor", "/become-a-tutor", "plans, commission, verification and requirements"),
    link("Tutor jobs", "/tutor-jobs", "tutoring requirements posted by families and students"),
  ];

  if (posts.length > 0) {
    lines.push("", "## Guides");
    for (const p of [...posts].sort((a, b) => b.date.localeCompare(a.date))) lines.push(link(p.title, `/blog/${p.slug}`, oneLine(p.excerpt)));
  }
  if (subjects.length > 0) {
    lines.push("", "## Subjects");
    for (const s of subjects) lines.push(link(`${s.name} tutors`, `/subjects/${s.slug}`, oneLine(s.summary)));
  }
  if (metros.length > 0) {
    lines.push("", "## Cities with in-person tutors");
    for (const m of metros) lines.push(link(`Tutors in ${metroLabel(m)}`, `/locations/${m.slug}`));
  }
  const publicFaqs = faqs.filter((f) => f.published);
  if (publicFaqs.length > 0) {
    lines.push("", "## Frequently asked questions", "");
    for (const f of publicFaqs) lines.push(`### ${oneLine(f.q)}`, "", oneLine(f.a), "");
  }
  lines.push(
    "",
    "## Optional",
    link("About", "/about"),
    link("Contact", "/contact"),
    link("Privacy Policy", "/privacy"),
    link("Terms of Service", "/terms"),
    "",
  );

  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
