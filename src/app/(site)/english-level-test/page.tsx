import type { Metadata } from "next";
import { PageHero, Section } from "@/components/marketing/Section";
import { EnglishLevelTest } from "@/components/content/EnglishLevelTest";
import { pageOpenGraph } from "@/lib/seo";

export const metadata: Metadata = {
  title: "Free English level test",
  description: "Check your English level in 10 minutes: 24 questions from A1 (beginner) to C2 (proficient), your estimated level and tutors to help next. Free, no sign-up.",
  alternates: { canonical: "/english-level-test" },
  openGraph: pageOpenGraph({ url: "/english-level-test" }),
};

export default function EnglishLevelTestPage() {
  return (
    <>
      <PageHero
        eyebrow="Free English test"
        title="What's your English level?"
        description="24 short questions, from beginner (A1) to proficient (C2). About 10 minutes, free, no sign-up. At the end you'll see your estimated level and English tutors for your next step."
      />
      <Section className="pt-10 sm:pt-12 lg:pt-14">
        <div className="mx-auto max-w-3xl">
          <EnglishLevelTest />
        </div>
      </Section>
    </>
  );
}
