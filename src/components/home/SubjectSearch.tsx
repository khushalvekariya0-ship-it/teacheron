"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, BookOpen, LayoutGrid, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Catalog } from "@/lib/data/catalog";
import { useCatalog } from "@/lib/store/hooks";
import { useSubjectSearch, type SubjectHit } from "@/lib/store/subject-search";
import { Button } from "@/components/ui/Button";

type Option = { key: string; label: string; hint: string; href: string; area?: boolean };

/** Everyday words people type for an area. */
const AREA_ALIASES: Record<string, string> = { math: "math", maths: "math", coding: "computer-science", programming: "computer-science", music: "arts", art: "arts", "study skills": "learning-support" };

/** Areas and popular topics from the catalog; topics themselves come from useSubjectSearch as the visitor types. */
function buildOptions(catalog: Catalog, area?: string) {
  const toOption = (s: SubjectHit): Option => ({ key: s.slug, label: s.name, hint: catalog.categoryBySlug[s.category]?.name ?? "", href: `/tutors?subject=${s.slug}` });
  const areas: Option[] = area ? [] : catalog.categories.map((c) => ({ key: `area:${c.slug}`, label: c.name, hint: "All subjects in this area", href: `/subjects#${c.slug}`, area: true }));
  // Inside one area nothing shows until the visitor types: only a search reveals its topics.
  const popular = area ? [] : catalog.subjects.filter((s) => s.popular).slice(0, 6).map(toOption);
  return { areas, popular, toOption };
}

function match(q: string, hits: SubjectHit[], { areas, popular, toOption }: ReturnType<typeof buildOptions>): Option[] {
  if (!q) return popular;
  const aliased = new Set(q.length >= 2 ? Object.entries(AREA_ALIASES).filter(([word]) => word.startsWith(q)).map(([, slug]) => `area:${slug}`) : []);
  const areaHits = areas.filter((o) => o.label.toLowerCase().includes(q) || aliased.has(o.key));
  return [...areaHits.slice(0, 2), ...hits.map(toOption)].slice(0, 7);
}

/**
 * Big "What do you want to learn?" search: subjects and areas are suggested as you type;
 * anything else (a skill, a tutor's name) becomes a keyword search of the directory.
 */
export function SubjectSearch({
  className,
  hideLabel,
  autoFocus,
  area,
  placeholder,
  compact,
}: {
  className?: string;
  hideLabel?: boolean;
  autoFocus?: boolean;
  /** Only suggest the topics of this area (an area slug). */
  area?: string;
  placeholder?: string;
  /** A smaller box, for menus and side panels. */
  compact?: boolean;
}) {
  const router = useRouter();
  const id = React.useId();
  const [query, setQuery] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);

  const catalog = useCatalog();
  const all = React.useMemo(() => buildOptions(catalog, area), [catalog, area]);
  const q = query.trim().toLowerCase();
  const { hits } = useSubjectSearch(q, { area, limit: 7 });
  const options = React.useMemo(() => match(q, hits, all), [q, hits, all]);
  const showList = open && options.length > 0;
  // A box for one area (on /subjects there is one per area) is named after it, and is not a search
  // landmark of its own: only the site-wide box is.
  const areaName = area ? (catalog.categoryBySlug[area]?.name ?? "these") : undefined;

  const go = (option?: Option) => {
    setOpen(false);
    if (option) return router.push(option.href);
    const exact = hits.find((o) => o.name.toLowerCase() === q);
    if (exact) return router.push(`/tutors?subject=${exact.slug}`);
    if (!q && area) return router.push(`/subjects#${area}`);
    router.push(q ? `/tutors?q=${encodeURIComponent(query.trim())}` : "/tutors");
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i + 1) % options.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i <= 0 ? options.length - 1 : i - 1));
    } else if (e.key === "Escape") {
      setOpen(false);
      setActive(-1);
    }
  };

  return (
    <form
      role={area ? undefined : "search"}
      className={cn("relative", className)}
      onSubmit={(e) => {
        e.preventDefault();
        go(showList && active >= 0 ? options[active] : undefined);
      }}
    >
      <label htmlFor={`${id}-input`} className={cn("mb-2.5 block text-left text-[15px] font-semibold text-ink", hideLabel && "sr-only")}>
        {areaName ? `Search ${areaName} topics` : "What do you want to learn?"}
      </label>
      <div className={cn("flex items-center gap-2 rounded-full border border-line-strong bg-surface p-1.5 shadow-[0_1px_2px_rgb(9_9_11/0.05),0_12px_32px_-14px_rgb(9_9_11/0.18)] transition-[border-color,box-shadow] focus-within:border-brand focus-within:ring-4 focus-within:ring-brand/10", compact && "p-1")}>
        <Search className="ml-3.5 size-5 shrink-0 text-muted" aria-hidden />
        <input
          id={`${id}-input`}
          type="text"
          role="combobox"
          aria-expanded={showList}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `${id}-opt-${active}` : undefined}
          autoComplete="off"
          value={query}
          placeholder={placeholder ?? (hideLabel ? "What do you want to learn?" : "Search subjects, skills or tutors…")}
          autoFocus={autoFocus}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          className={cn("min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-muted", compact ? "h-10 text-[15px]" : "h-12 text-[16px] sm:h-14 sm:text-[17px]")}
        />
        <Button type="submit" variant="brand" size={compact ? "sm" : "lg"} className={cn("shrink-0", compact ? "h-9 px-3.5" : "h-11 px-4 sm:h-12 sm:px-6")}>
          Search
          {areaName && <span className="sr-only"> {areaName} topics</span>}
          <ArrowRight className="hidden sm:block" />
        </Button>
      </div>

      {showList && (
        <ul
          id={`${id}-list`}
          role="listbox"
          aria-label={q ? "Suggestions" : "Popular subjects"}
          className="absolute inset-x-0 top-full z-30 mt-2 overflow-hidden rounded-2xl border border-line bg-surface p-1.5 text-left shadow-xl animate-select-in"
        >
          {!q && !area && (
            <li className="px-3 pb-1 pt-2 text-[12.5px] font-medium text-muted" role="presentation">
              Popular subjects
            </li>
          )}
          {options.map((o, i) => (
            <li
              key={o.key}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              // Keep focus in the input so the list doesn't close before the click lands.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => go(o)}
              onMouseEnter={() => setActive(i)}
              className={cn("flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-[15px] text-ink", i === active && "bg-brand-50")}
            >
              {o.area ? <LayoutGrid className="size-4 shrink-0 text-muted" aria-hidden /> : <BookOpen className="size-4 shrink-0 text-muted" aria-hidden />}
              <span className={cn("min-w-0 flex-1 truncate", i === active && "text-brand")}>{o.label}</span>
              {!area && <span className="hidden shrink-0 text-[12.5px] text-muted sm:inline">{o.hint}</span>}
            </li>
          ))}
        </ul>
      )}
    </form>
  );
}
