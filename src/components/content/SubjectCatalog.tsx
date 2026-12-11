"use client";

import * as React from "react";
import Image from "next/image";
import Link from "next/link";
import { BookOpen, LayoutGrid, Monitor } from "lucide-react";
import { Reveal, Stagger, StaggerItem } from "@/components/motion";
import { Section } from "@/components/marketing/Section";
import { SubjectTile } from "@/components/content/SubjectTile";
import { SubjectSearch } from "@/components/home/SubjectSearch";
import { AreaNav } from "@/components/content/AreaNav";
import { CategoryIcon } from "@/components/content/icons";
import { useCatalog, useListedTutors } from "@/lib/store/hooks";
import type { SubjectCategory } from "@/lib/types";
import { formatCount } from "@/lib/format";

/*
 * The live parts of /subjects: counts, the photo mosaic, the area bar and every area with its subjects.
 * They read the catalog edited in Admin → Catalog, so new, renamed and hidden subjects show correctly.
 */

/** Areas that have a photo; the others get a tinted panel with their icon. */
const AREA_PHOTOS = new Set(["math", "science", "english", "test-prep", "languages", "computer-science", "social-studies", "arts", "learning-support"]);
/** Preferred areas for the hero mosaic; any shown area with a photo fills a gap. */
const MOSAIC = ["math", "science", "test-prep", "languages"];

export function CatalogFacts() {
  const { total, categories } = useCatalog();
  if (total === 0) return null;
  const facts = [
    { icon: BookOpen, label: `${formatCount(total)} ${total === 1 ? "topic" : "topics"}` },
    { icon: LayoutGrid, label: `${categories.length} ${categories.length === 1 ? "area" : "areas"}` },
    { icon: Monitor, label: "Online & in person" },
  ];
  return (
    <ul className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-[14.5px] font-medium text-ink-2" aria-label="At a glance">
      {facts.map((f) => (
        <li key={f.label} className="inline-flex items-center gap-2">
          <f.icon className="size-4 text-brand" aria-hidden /> {f.label}
        </li>
      ))}
    </ul>
  );
}

export function AreaMosaic() {
  const catalog = useCatalog();
  const withPhotos = catalog.categories.filter((c) => AREA_PHOTOS.has(c.slug));
  const picks = [...MOSAIC.map((slug) => withPhotos.find((c) => c.slug === slug)).filter((c): c is SubjectCategory => !!c), ...withPhotos.filter((c) => !MOSAIC.includes(c.slug))].slice(0, 4);
  if (picks.length < 2) return null;
  return (
    <ul className="grid grid-cols-2 gap-3" aria-label="Popular areas">
      {picks.map((c, i) => (
        <li key={c.slug} className={i % 2 ? "translate-y-6" : ""}>
          <a href={`#${c.slug}`} className="group relative block aspect-[4/3.4] overflow-hidden rounded-2xl border border-line bg-canvas shadow-[0_18px_40px_-28px_rgb(15_23_42/0.5)]">
            <Image src={`/images/subject-areas/${c.slug}.jpg`} alt="" fill preload={i < 2} sizes="(min-width: 1024px) 280px, 45vw" className="object-cover transition-transform duration-700 group-hover:scale-105" />
            <span className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-night/80 to-transparent p-4 pt-12">
              <span className="inline-flex items-center gap-2 text-[15px] font-semibold text-white">
                <CategoryIcon slug={c.slug} className="size-4" /> {c.name}
              </span>
              <span className="mt-0.5 block text-[12.5px] text-white/75">{formatCount(catalog.counts[c.slug] ?? 0)} topics</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** `popular`: each area's most-taught subjects, chosen on the server, shown as links under its search. */
export function SubjectAreas({ popular }: { popular?: Record<string, { slug: string; name: string }[]> }) {
  const catalog = useCatalog();
  const tutors = useListedTutors();
  // Tutors teaching anything in each area, counted once per area: worked out once, not per area on every render.
  const tutorsByArea = React.useMemo(() => {
    const areaOf = new Map(catalog.subjects.map((s) => [s.slug, s.category]));
    const counts = new Map<string, number>();
    for (const t of tutors) {
      for (const area of new Set(t.subjects.map((s) => areaOf.get(s)))) if (area) counts.set(area, (counts.get(area) ?? 0) + 1);
    }
    return counts;
  }, [catalog, tutors]);
  if (catalog.categories.length === 0)
    return (
      <Section>
        <div className="rounded-2xl border border-dashed border-line-strong px-6 py-14 text-center">
          <p className="font-heading text-[24px] font-bold tracking-[-0.02em] text-ink">Subjects are coming soon</p>
          <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-muted">
            We&rsquo;re adding the subjects our tutors teach. Meanwhile, post what you need and tutors can apply.
          </p>
        </div>
      </Section>
    );
  return (
    <>
      <AreaNav areas={catalog.categories.map((c) => ({ slug: c.slug, name: c.name }))} />

      <Section>
        <div className="space-y-16 lg:space-y-20">
          {catalog.categories.map((c, i) => {
            const count = catalog.counts[c.slug] ?? 0;
            const tutorCount = tutorsByArea.get(c.slug) ?? 0;
            return (
              <section key={c.slug} id={c.slug} aria-labelledby={`${c.slug}-title`} className="grid scroll-mt-40 gap-6 lg:grid-cols-[340px_minmax(0,1fr)] lg:gap-10">
                {/* Area card */}
                <Reveal className="self-start lg:sticky lg:top-40">
                  <div className="overflow-hidden rounded-2xl border border-line bg-surface">
                    <div className="relative aspect-[16/9] bg-canvas">
                      {AREA_PHOTOS.has(c.slug) ? (
                        <Image src={`/images/subject-areas/${c.slug}.jpg`} alt="" fill sizes="(min-width: 1024px) 340px, 100vw" className="object-cover" />
                      ) : (
                        <div className="absolute inset-0 grid place-items-center bg-brand-soft">
                          <CategoryIcon slug={c.slug} className="size-14 text-brand" />
                        </div>
                      )}
                      <span className="absolute left-3 top-3 rounded-md bg-surface/95 px-2 py-1 font-heading text-[12px] font-bold tabular-nums text-ink shadow-sm">
                        {String(i + 1).padStart(2, "0")}
                      </span>
                    </div>
                    <div className="p-6">
                      <div className="flex items-center gap-3">
                        <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand-gradient text-on-brand">
                          <CategoryIcon slug={c.slug} className="size-5" />
                        </span>
                        <h2 id={`${c.slug}-title`} className="font-heading text-[24px] font-bold leading-tight tracking-[-0.02em] text-ink">
                          {c.name}
                        </h2>
                      </div>
                      {c.description && <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{c.description}</p>}
                      <p className="mt-4 border-t border-line pt-4 text-[13.5px] tabular-nums text-muted">
                        <span className="font-semibold text-ink">{formatCount(count)}</span> topics
                        {tutorCount > 0 && (
                          <>
                            {" · "}
                            <span className="font-semibold text-ink">{tutorCount}</span> {tutorCount === 1 ? "tutor" : "tutors"}
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                </Reveal>

                {/* Topics in this area: found by search only, never listed in full. */}
                {count > 0 ? (
                  <div className="self-start">
                    <SubjectSearch
                      hideLabel
                      area={c.slug}
                      placeholder={`Search ${formatCount(count)} topics in ${c.name}…`}
                    />
                    <p className="mt-3 px-2 text-[13.5px] text-muted">Type a topic to see the tutors who teach it.</p>
                    {popular?.[c.slug]?.length ? (
                      <div className="mt-6 px-2">
                        <h3 className="mono-label text-muted">Most taught in {c.name}</h3>
                        <ul className="mt-3 flex flex-wrap gap-2">
                          {popular[c.slug].map((s) => (
                            <li key={s.slug}>
                              <Link
                                href={`/subjects/${s.slug}`}
                                className="inline-flex rounded-full border border-line bg-surface px-3 py-1.5 text-[13px] font-medium text-ink-2 transition-colors hover:border-brand/40 hover:bg-brand-50 hover:text-brand"
                              >
                                {s.name}
                              </Link>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="self-start rounded-xl border border-dashed border-line-strong p-6 text-[14.5px] text-muted">Subjects for this area are coming soon.</p>
                )}
              </section>
            );
          })}
        </div>
      </Section>
    </>
  );
}

/** A hand-picked set of subject tiles (e.g. the student page's list), skipping any an admin has hidden or removed. */
export function SubjectTileGrid({ slugs, className }: { slugs: string[]; className?: string }) {
  const catalog = useCatalog();
  const picked = slugs.map((slug) => catalog.subjects.find((s) => s.slug === slug)).filter((s) => !!s);
  // None of the hand-picked subjects exist (e.g. the owner built their own list): show the first few instead.
  const shown = picked.length ? picked : catalog.subjects.slice(0, 8);
  if (shown.length === 0) return <p className="text-[15px] text-muted">Subjects are being added. You can already browse tutors and post what you need.</p>;
  return (
    <Stagger className={className} stagger={0.04}>
      {shown.map((s) => (
        <StaggerItem key={s.slug} className="h-full">
          <SubjectTile subject={s} />
        </StaggerItem>
      ))}
    </Stagger>
  );
}

/** Live count of shown subjects or areas, for figures on server-rendered pages. */
export function CatalogCount({ of }: { of: "subjects" | "areas" }) {
  const { total, categories } = useCatalog();
  return <>{of === "subjects" ? formatCount(total) : categories.length}</>;
}
