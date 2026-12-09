"use client";

import * as React from "react";
import { BookOpen, LocateFixed, Loader2, MapPin, Search } from "lucide-react";
import type { TutorSearch } from "@/lib/search";
import { useCatalog, useViewerCountry } from "@/lib/store/hooks";
import { locationLabel, pointLocation } from "@/lib/data/geo";
import { findPlace, looksPostal } from "@/lib/find-place";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { applyPatch } from "./FilterPanel";

const MAX_SUGGESTIONS = 8;
const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").trim();

/** One suggestion: a catalog subject (searched as that subject) or a name from the long list (searched as a keyword). */
type Suggestion = { key: string; name: string; group: string; slug?: string };
type ListEntry = { name: string; group: string; n: string };
/** A place suggestion from /api/geo?kind=suggest. */
type Place = { name: string; detail: string; label: string; kind: "country" | "state" | "city"; lat?: number; lng?: number };

let longList: Promise<ListEntry[]> | null = null;
/** The ~2,700 extra subject names, fetched once, the first time someone uses the box. */
function loadLongList(): Promise<ListEntry[]> {
  longList ??= import("@/lib/data/subject-list")
    .then(({ SUBJECT_LIST }) => SUBJECT_LIST.flatMap(([group, names]) => names.split("|").map((name) => ({ name, group, n: norm(name) }))))
    .catch(() => {
      longList = null;
      return [];
    });
  return longList;
}

/** Best matches first: names that start with the text, then a word that does, then anywhere. */
function rank<T>(items: T[], q: string, nameOf: (t: T) => string, limit: number): T[] {
  const starts: T[] = [];
  const words: T[] = [];
  const contains: T[] = [];
  for (const it of items) {
    const n = nameOf(it);
    if (n.startsWith(q)) starts.push(it);
    else if (n.split(/[^a-z0-9+#.]+/).some((w) => w.startsWith(q))) words.push(it);
    else if (n.includes(q)) contains.push(it);
    if (starts.length >= limit) break;
  }
  return [...starts, ...words, ...contains].slice(0, limit);
}

/**
 * The big "what and where" search at the top of /tutors: a subject box that suggests from the whole
 * catalog and the long subject list as you type (Yoga, Reiki, JEE…), a place box with "Use my location",
 * and one Search button. A catalog subject searches as that subject; anything else as a keyword.
 */
export function HeroSearch({ value, onChange }: { value: TutorSearch; onChange: (next: TutorSearch) => void }) {
  const catalog = useCatalog();
  const country = useViewerCountry();
  const listId = React.useId();

  const currentWhat = value.subject ? (catalog.bySlug[value.subject]?.name ?? "") : (value.q ?? "");
  const [what, setWhat] = React.useState(currentWhat);
  const [where, setWhere] = React.useState(locationLabel(value.location));
  const [prev, setPrev] = React.useState(`${currentWhat}|${value.location ?? ""}`);
  if (prev !== `${currentWhat}|${value.location ?? ""}`) {
    setPrev(`${currentWhat}|${value.location ?? ""}`);
    setWhat(currentWhat);
    setWhere(locationLabel(value.location));
  }

  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const [busy, setBusy] = React.useState<"search" | "locate" | null>(null);
  const [error, setError] = React.useState<string>();
  // Coordinates from "Use my location", kept while the box still shows that place.
  const located = React.useRef<{ label: string; location: string } | null>(null);

  // Place suggestions under the location box, from anywhere in the world.
  const placeListId = React.useId();
  const [places, setPlaces] = React.useState<Place[]>([]);
  const [placeOpen, setPlaceOpen] = React.useState(false);
  const [placeActive, setPlaceActive] = React.useState(-1);
  const [placeQuery, setPlaceQuery] = React.useState("");
  React.useEffect(() => {
    const q = placeQuery.trim();
    if (q.length < 2) return;
    const ctrl = new AbortController();
    const ask = async (from: "list" | "map") => {
      const res = await fetch(`/api/geo?kind=suggest&from=${from}&country=${encodeURIComponent(country)}&q=${encodeURIComponent(q)}`, { signal: ctrl.signal });
      return ((await res.json().catch(() => ({}))) as { places?: Place[] }).places ?? [];
    };
    // Built-in places show at once; the map's (any town in the world) join them when they arrive.
    const timer = setTimeout(async () => {
      try {
        const listed = ask("list");
        const mapped = ask("map").catch(() => [] as Place[]);
        const first = await listed;
        setPlaces(first);
        setPlaceActive(-1);
        const more = await mapped;
        if (ctrl.signal.aborted) return;
        const seen = new Set(first.map((p) => p.label.toLowerCase()));
        setPlaces([...first, ...more.filter((p) => !seen.has(p.label.toLowerCase()) && seen.add(p.label.toLowerCase()))].slice(0, 8));
      } catch {
        /* typing on: a newer lookup is coming */
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [placeQuery, country]);
  const shownPlaces = placeQuery.trim().length >= 2 ? places : [];
  const pickPlace = (p: Place) => {
    setWhere(p.label);
    located.current = p.lat !== undefined && p.lng !== undefined ? { label: p.label, location: pointLocation({ lat: p.lat, lng: p.lng, label: p.label }) } : null;
    setPlaceOpen(false);
    setPlaceActive(-1);
    setPlaceQuery("");
  };
  const onPlaceKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!placeOpen || shownPlaces.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setPlaceActive((i) => Math.min(i + 1, shownPlaces.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setPlaceActive((i) => Math.max(i - 1, -1));
    } else if (e.key === "Escape") {
      setPlaceOpen(false);
    } else if (e.key === "Enter" && placeActive >= 0 && shownPlaces[placeActive]) {
      e.preventDefault();
      pickPlace(shownPlaces[placeActive]);
    }
  };

  const [extra, setExtra] = React.useState<ListEntry[]>([]);
  const wantList = () => {
    if (extra.length === 0) void loadLongList().then(setExtra);
  };

  const suggestions = React.useMemo<Suggestion[]>(() => {
    const area = (slug: string) => catalog.categoryBySlug[slug]?.name ?? "";
    const q = norm(what);
    if (!q) return catalog.subjects.filter((s) => s.popular).slice(0, MAX_SUGGESTIONS).map((s) => ({ key: s.slug, name: s.name, group: area(s.category), slug: s.slug }));
    const fromCatalog = rank(catalog.subjects, q, (s) => norm(s.name), MAX_SUGGESTIONS).map((s) => ({ key: s.slug, name: s.name, group: area(s.category), slug: s.slug }));
    if (fromCatalog.length >= MAX_SUGGESTIONS) return fromCatalog;
    const taken = new Set(fromCatalog.map((s) => norm(s.name)));
    const fromList = rank(extra, q, (e) => e.n, MAX_SUGGESTIONS)
      .filter((e) => !taken.has(e.n))
      .map((e) => ({ key: `list:${e.n}`, name: e.name, group: e.group }));
    return [...fromCatalog, ...fromList].slice(0, MAX_SUGGESTIONS);
  }, [what, catalog, extra]);

  const run = async (pickedSlug?: string, pickedName?: string) => {
    setOpen(false);
    setError(undefined);
    const text = (pickedName ?? what).trim();
    const exact = pickedSlug ?? catalog.subjects.find((s) => norm(s.name) === norm(text))?.slug;
    const patch: Partial<TutorSearch> = exact ? { subject: exact, q: undefined } : { subject: undefined, q: text || undefined };

    const place = where.trim();
    if (!place) patch.location = undefined;
    else if (located.current && located.current.label === place) patch.location = located.current.location;
    else if (place !== locationLabel(value.location)) {
      setBusy("search");
      const found = await findPlace(place, country);
      setBusy(null);
      if ("location" in found) patch.location = found.location;
      else {
        setError(
          found.problem === "failed"
            ? "We couldn't look up that place just now. Try again, or leave it empty to see online tutors."
            : looksPostal(place, country)
              ? "We couldn't find that PIN / postal code. Try your city name instead."
              : "We couldn't find that place. Try a city name, e.g. “Rajkot” or “London”.",
        );
        return;
      }
    }
    onChange(applyPatch(value, patch));
  };

  const locate = () => {
    if (!("geolocation" in navigator)) {
      setError("This browser can't share your location. Type your city instead.");
      return;
    }
    setError(undefined);
    setBusy("locate");
    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        const lat = Math.round(coords.latitude * 10_000) / 10_000;
        const lng = Math.round(coords.longitude * 10_000) / 10_000;
        let label = "My location";
        try {
          const res = await fetch(`/api/geo?kind=near&lat=${lat}&lng=${lng}`);
          const data = (await res.json().catch(() => ({}))) as { label?: string | null };
          if (data.label) label = data.label;
        } catch {
          /* keep "My location" */
        }
        located.current = { label, location: pointLocation({ lat, lng, label }) };
        setWhere(label);
        setBusy(null);
      },
      (e) => {
        setBusy(null);
        setError(
          e.code === e.PERMISSION_DENIED
            ? "Location is blocked for this site. Allow it from the icon in the address bar, or type your city."
            : "We couldn't get your location. Type your city instead.",
        );
      },
      { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 },
    );
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => Math.min(i + 1, suggestions.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, -1));
    } else if (e.key === "Escape") {
      setOpen(false);
      setActive(-1);
    } else if (e.key === "Enter" && open && active >= 0 && suggestions[active]) {
      e.preventDefault();
      const pick = suggestions[active];
      setWhat(pick.name);
      setActive(-1);
      void run(pick.slug, pick.name);
    }
  };

  const box = "h-14 w-full rounded-xl border border-line bg-surface pl-11 pr-3 text-[16px] text-ink outline-none transition-shadow placeholder:text-muted focus:border-brand/50 focus:ring-2 focus:ring-brand/25";

  return (
    <section aria-label="Search tutors" className="relative mt-8 rounded-2xl border border-line bg-canvas p-4 shadow-[0_24px_60px_-40px_rgb(15_23_42/0.45)] sm:p-6">
      <div className="absolute inset-0 rounded-2xl bg-dot-grid opacity-40 mask-radial" aria-hidden />
      <p className="relative mb-4 text-center font-heading text-[1.25rem] font-bold tracking-[-0.02em] text-ink sm:text-[1.5rem]">
        Find online teachers and home tutors <span className="text-gradient">for free</span>
      </p>
      <form
        role="search"
        className="relative grid gap-3 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        {/* What */}
        <div className="relative">
          <BookOpen className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" aria-hidden />
          <input
            type="text"
            role="combobox"
            aria-label="Subject or skill"
            aria-expanded={open && suggestions.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            autoComplete="off"
            enterKeyHint="search"
            placeholder="Subject or skill, e.g. Yoga, Maths, Guitar"
            value={what}
            onChange={(e) => {
              setWhat(e.target.value);
              setOpen(true);
              setActive(-1);
              wantList();
            }}
            onFocus={() => {
              setOpen(true);
              wantList();
            }}
            onBlur={() => setTimeout(() => setOpen(false), 120)}
            onKeyDown={onKey}
            className={box}
          />
          {open && suggestions.length > 0 && (
            <ul id={listId} role="listbox" className="absolute inset-x-0 top-[calc(100%+6px)] z-30 max-h-80 overflow-auto rounded-xl border border-line bg-surface p-1.5 shadow-lg">
              {!what.trim() && <li className="px-3 pb-1 pt-1.5 text-[12px] font-semibold uppercase tracking-[0.12em] text-muted">Popular</li>}
              {suggestions.map((s, i) => (
                <li
                  key={s.key}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => {
                    setWhat(s.name);
                    void run(s.slug, s.name);
                  }}
                  className={cn("flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-[15px]", i === active ? "bg-brand-50 text-brand" : "text-ink")}
                >
                  <span className="truncate font-medium">{s.name}</span>
                  <span className="shrink-0 text-[12.5px] text-muted">{s.group}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Where */}
        <div className="relative">
          <MapPin className="pointer-events-none absolute left-4 top-1/2 size-5 -translate-y-1/2 text-muted" aria-hidden />
          <input
            type="text"
            role="combobox"
            aria-label="Location"
            aria-expanded={placeOpen && shownPlaces.length > 0}
            aria-controls={placeListId}
            aria-autocomplete="list"
            aria-activedescendant={placeActive >= 0 ? `${placeListId}-${placeActive}` : undefined}
            autoComplete="off"
            enterKeyHint="search"
            placeholder="City, state or country (empty for online)"
            value={where}
            onChange={(e) => {
              setWhere(e.target.value);
              setPlaceQuery(e.target.value);
              setPlaceOpen(true);
              if (error) setError(undefined);
            }}
            onFocus={() => setPlaceOpen(true)}
            onBlur={() => setTimeout(() => setPlaceOpen(false), 120)}
            onKeyDown={onPlaceKey}
            className={cn(box, "pr-12")}
          />
          {placeOpen && shownPlaces.length > 0 && (
            <ul id={placeListId} role="listbox" className="absolute inset-x-0 top-[calc(100%+6px)] z-30 max-h-80 overflow-auto rounded-xl border border-line bg-surface p-1.5 shadow-lg">
              {shownPlaces.map((p, i) => (
                <li
                  key={`${p.label}-${i}`}
                  id={`${placeListId}-${i}`}
                  role="option"
                  aria-selected={i === placeActive}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setPlaceActive(i)}
                  onClick={() => pickPlace(p)}
                  className={cn("flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-[15px]", i === placeActive ? "bg-brand-50 text-brand" : "text-ink")}
                >
                  <MapPin className="size-4 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 truncate">
                    <span className="font-semibold">{p.name}</span>
                    {p.detail && <span className="ml-1.5 text-[13px] text-muted">{p.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <button
            type="button"
            onClick={locate}
            disabled={busy === "locate"}
            title="Use my location"
            aria-label="Use my location"
            className="absolute right-2 top-1/2 grid size-10 -translate-y-1/2 place-items-center rounded-lg text-ink-2 transition-colors hover:bg-brand-50 hover:text-brand disabled:opacity-60"
          >
            {busy === "locate" ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <LocateFixed className="size-5" aria-hidden />}
          </button>
        </div>

        <Button type="submit" variant="brand" size="lg" className="h-14 px-7 text-[16px]" disabled={busy === "search"}>
          {busy === "search" ? <Loader2 className="animate-spin" /> : <Search />} Search
        </Button>
      </form>
      {error && (
        <p role="alert" className="relative mt-3 text-center text-[14px] text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
