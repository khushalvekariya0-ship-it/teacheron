"use client";

import Link from "next/link";
import { ArrowRight, Compass, FileText, Search, SearchX, Users } from "lucide-react";
import { Reveal, Stagger, StaggerItem, WordReveal } from "@/components/motion";
import { ArrowLink, CtaBand, Section, SectionHeading } from "@/components/marketing/Section";
import { SubjectTile } from "@/components/content/SubjectTile";
import { CategoryIcon } from "@/components/content/icons";
import { neutralOrder } from "@/components/content/insights";
import { TutorCard } from "@/components/domain/TutorCard";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/States";
import { LEVELS } from "@/lib/data/catalog";
import type { Subject, Tutor } from "@/lib/types";
import { formatRateRange, rateSummary } from "@/lib/search";
import { useCatalog, useHydrated, useListedTutors, useViewerCurrency } from "@/lib/store/hooks";

const SHOW = 8;

/**
 * A subject's landing page, read from the live catalog so subjects an admin adds, renames or hides
 * show correctly. The server renders the built-in subjects (good for search engines); subjects added
 * in Admin → Catalog appear once the page has loaded the catalog.
 */
export function SubjectPageView({ slug, initial, initialTutors }: { slug: string; initial?: Subject; initialTutors?: Tutor[] }) {
  const hydrated = useHydrated();
  const catalog = useCatalog();
  const listed = useListedTutors();
  // The subject's tutors the page was rendered with, until the browser's copy of the data arrives.
  const allTutors = hydrated || !initialTutors ? listed : initialTutors;
  const currency = useViewerCurrency();
  // The browser's catalog may not hold this topic (visitors get part of it); the server sent it along.
  const subject = catalog.subjects.find((s) => s.slug === slug) ?? (catalog.partial ? initial : undefined);

  if (!subject) {
    if (!hydrated) {
      return (
        <div className="container-page py-16" role="status" aria-label="Loading subject">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="mt-8 h-14 w-96 max-w-full" />
          <Skeleton className="mt-5 h-5 w-[32rem] max-w-full" />
        </div>
      );
    }
    return (
      <div className="container-page py-20">
        <div className="rounded-2xl border border-line bg-canvas">
          <EmptyState
            icon={<SearchX />}
            title="This subject isn't available"
            description="It may have been renamed or removed. Browse every subject we cover instead."
            action={
              <Button asChild>
                <Link href="/subjects">Browse subjects</Link>
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  const area = catalog.categoryBySlug[subject.category];
  const areaName = area?.name ?? subject.category;
  const tutors = neutralOrder(allTutors.filter((t) => t.subjects.includes(slug)));
  // Rates in the visitor's currency when tutors charge in it, otherwise the one most of them use.
  const range = rateSummary(tutors, currency);
  const freeTrials = tutors.filter((t) => t.trial.enabled && t.trial.priceCents === 0).length;
  const online = tutors.filter((t) => t.modes.includes("online")).length;
  const inPerson = tutors.filter((t) => t.modes.includes("in_person")).length;
  const levels = LEVELS.filter((l) => tutors.some((t) => t.levels.includes(l.value)));
  // A few neighbours only: an area can hold thousands of topics, and the rest are found by search.
  const related = catalog.subjects.filter((s) => s.category === subject.category && s.slug !== slug).slice(0, 8);
  const searchHref = `/tutors?subject=${slug}`;

  const stats = [
    { k: "Tutors", v: String(tutors.length) },
    { k: "Hourly rates", v: range ? formatRateRange(range) : "—" },
    { k: "Free trials", v: String(freeTrials) },
    { k: "Online · In person", v: `${online} · ${inPerson}` },
  ];

  return (
    <>
      <section className="bg-brand-soft">
        <div className="container-page pb-16 pt-10 sm:pb-20 sm:pt-12 lg:pb-24 lg:pt-14">
          <Reveal>
            <nav aria-label="Breadcrumb">
              <ol className="flex flex-wrap items-center gap-2 text-[13.5px] text-ink/70">
                <li><Link href="/subjects" className="underline-offset-4 hover:text-ink hover:underline">Subjects</Link></li>
                <li aria-hidden>/</li>
                <li><Link href={`/subjects#${subject.category}`} className="underline-offset-4 hover:text-ink hover:underline">{areaName}</Link></li>
                <li aria-hidden>/</li>
                <li aria-current="page" className="font-semibold text-ink">{subject.name}</li>
              </ol>
            </nav>
          </Reveal>
          <div className="mt-8 grid gap-10 lg:grid-cols-[1.3fr_1fr] lg:items-end lg:gap-14">
            <div>
              <Reveal>
                <span className="grid size-12 place-items-center rounded-xl bg-surface text-ink">
                  <CategoryIcon slug={subject.category} className="size-6" />
                </span>
              </Reveal>
              <WordReveal
                text={`${subject.name} tutors`}
                className="mt-6 font-heading text-[2.75rem] font-bold leading-[0.98] tracking-[-0.03em] text-ink sm:text-6xl lg:text-[4.4rem]"
              />
              {subject.summary && (
                <Reveal delay={0.2}>
                  <p className="mt-6 max-w-xl text-lg leading-relaxed text-ink/80 sm:text-xl">{subject.summary}</p>
                </Reveal>
              )}
              <Reveal delay={0.3} className="mt-8 flex flex-wrap gap-3">
                <Button asChild size="lg">
                  <Link href={searchHref}>
                    <Search /> Search {subject.name} tutors
                  </Link>
                </Button>
                <Button asChild size="lg" variant="secondary">
                  <Link href="/concierge">
                    <Compass /> Help me find a tutor
                  </Link>
                </Button>
              </Reveal>
            </div>
            <Reveal delay={0.25}>
              <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-line">
                {stats.map((s) => (
                  <div key={s.k} className="bg-surface p-5 sm:p-6">
                    <dt className="text-[13px] text-muted">{s.k}</dt>
                    <dd className="mt-1.5 font-heading text-2xl font-bold tracking-[-0.03em] tabular-nums text-ink">{s.v}</dd>
                  </div>
                ))}
              </dl>
              {levels.length > 0 && (
                <p className="mt-3 text-[13.5px] text-ink/70">
                  Levels taught: <span className="font-medium text-ink">{levels.map((l) => l.short).join(", ")}</span>
                </p>
              )}
            </Reveal>
          </div>
        </div>
      </section>

      <Section>
        {tutors.length > 0 ? (
          <>
            <SectionHeading
              eyebrow={`${tutors.length} ${tutors.length === 1 ? "tutor" : "tutors"}`}
              title={`Tutors who teach ${subject.name}`}
              description="Ordered by lessons completed. Featured placement and plans don't affect this order."
              action={tutors.length > SHOW ? <ArrowLink href={searchHref}>See all {tutors.length} in search</ArrowLink> : undefined}
            />
            <Stagger className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" stagger={0.07}>
              {tutors.slice(0, SHOW).map((t) => (
                <StaggerItem key={t.id} className="h-full">
                  <TutorCard tutor={t} />
                </StaggerItem>
              ))}
            </Stagger>
            <Reveal className="mt-10 flex flex-wrap gap-3">
              <Button asChild variant="secondary" className="max-sm:h-auto max-sm:min-h-11 max-sm:whitespace-normal max-sm:py-2">
                <Link href={searchHref}>
                  Filter {subject.name} tutors by grade, schedule and budget <ArrowRight />
                </Link>
              </Button>
            </Reveal>
          </>
        ) : (
          <div data-spotlight className="rounded-2xl border border-line bg-canvas">
            <EmptyState
              icon={<Users />}
              title={`No ${subject.name} tutors listed yet`}
              description="Post a requirement and tutors who teach this subject can apply — or describe what you need and we'll suggest tutors in related subjects."
              action={
                <>
                  <Button asChild>
                    <Link href="/post-requirement">
                      <FileText /> Post a requirement
                    </Link>
                  </Button>
                  <Button asChild variant="secondary">
                    <Link href="/concierge">Help me find a tutor</Link>
                  </Button>
                </>
              }
            />
          </div>
        )}
      </Section>

      {related.length > 0 && (
        <Section tone="canvas">
          <SectionHeading eyebrow={areaName} title="Related subjects" action={<ArrowLink href={`/subjects#${subject.category}`}>All {areaName}</ArrowLink>} />
          <Stagger className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" stagger={0.05}>
            {related.map((s) => (
              <StaggerItem key={s.slug} className="h-full">
                <SubjectTile subject={s} />
              </StaggerItem>
            ))}
          </Stagger>
        </Section>
      )}

      <CtaBand
        title={`Find your ${subject.name} tutor.`}
        description="Describe the learner, the goal and your schedule. We'll show a shortlist and explain why each tutor matches."
        primary={{ href: "/concierge", label: "Help me find a tutor" }}
        secondary={{ href: searchHref, label: `Search ${subject.name} tutors` }}
      />
    </>
  );
}
