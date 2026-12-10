"use client";

import * as React from "react";
import { ChevronDown, Plus, Search } from "lucide-react";
import { useApp } from "@/lib/store";
import { useCatalog } from "@/lib/store/hooks";
import { pluralize } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Input";
import { toast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/ui/Overlay";

/** Which main subject each group of the long list goes under by default (the admin can pick another). */
const AREA_FOR: [RegExp, string][] = [
  [/raga|music|instrument/i, "music"],
  [/dance/i, "dance"],
  [/^law|legal/i, "law"],
  [/psycholog/i, "psychology"],
  [/comput|programming|tech courses/i, "computer-science"],
  [/engineer|aviation/i, "engineering"],
  [/medic|health/i, "health"],
  [/cooking|baking|cuisine/i, "cooking"],
  [/religion|spiritual|wellness/i, "spirituality"],
  [/software|tools/i, "software"],
  [/certific/i, "certifications"],
  [/sport|martial/i, "sports"],
  [/yoga|fitness/i, "fitness"],
  [/craft/i, "crafts"],
  [/school class|cbse|gseb|state board|international grade|^class/i, "school"],
  [/hobb|game|trade|outdoor/i, "hobbies"],
  [/\bart|design|photo|film/i, "arts"],
  [/language|english and literature/i, "languages"],
  [/^mathematics|maths/i, "math"],
  [/history|social|academic/i, "social-studies"],
  [/physics|chemistry|biology|earth|science|agricultur/i, "science"],
  [/commerce|business|career|economics|finance/i, "business"],
  [/exam|board|grade|degree|test/i, "test-prep"],
  [/education|assignment|more subjects/i, "learning-support"],
];

type Group = { group: string; names: string[] };
const SHOW = 60;

/**
 * Admin → Subjects: the search box's long list (about 9,650 names), grouped, searchable, with what is
 * already a sub-category marked. Any of them can be added to the catalog, one at a time or a whole group.
 */
export function ListSubjectsPanel() {
  const catalog = useCatalog();
  const addList = useApp((s) => s.addListSubjects);
  const [groups, setGroups] = React.useState<Group[] | null>(null);
  const [q, setQ] = React.useState("");
  const [open, setOpen] = React.useState<string | null>(null);
  const [more, setMore] = React.useState(1);
  const [area, setArea] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState<string | null>(null);
  const [confirmAll, setConfirmAll] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);

  React.useEffect(() => {
    void import("@/lib/data/subject-list").then(({ SUBJECT_LIST }) => setGroups(SUBJECT_LIST.map(([group, names]) => ({ group, names: names.split("|") }))));
  }, []);

  const inCatalog = React.useMemo(() => new Set(catalog.allSubjects.map((s) => s.name.toLowerCase())), [catalog]);
  const areaOf = (g: string) => area[g] ?? AREA_FOR.find(([re]) => re.test(g))?.[1] ?? catalog.categories[0]?.slug ?? "";
  const areaOptions = catalog.allCategories.map((c) => ({ value: c.slug, label: c.name }));

  const needle = q.trim().toLowerCase();
  const shown = React.useMemo(
    () => (groups ?? []).map((g) => ({ ...g, names: needle ? g.names.filter((n) => n.toLowerCase().includes(needle)) : g.names })).filter((g) => g.names.length > 0),
    [groups, needle],
  );
  const total = groups?.reduce((n, g) => n + g.names.length, 0) ?? 0;
  const matches = shown.reduce((n, g) => n + g.names.length, 0);

  // Everything not on the site yet, in the groups shown (all of them, or the search's matches).
  const missing = shown.reduce((n, g) => n + g.names.filter((x) => !inCatalog.has(x.toLowerCase())).length, 0);

  /** Every shown group at once, each under the subject picked for it. */
  const addEverything = async () => {
    setConfirmAll(false);
    const byArea = new Map<string, string[]>();
    for (const g of shown) {
      const fresh = g.names.filter((n) => !inCatalog.has(n.toLowerCase()));
      if (fresh.length) byArea.set(areaOf(g.group), [...(byArea.get(areaOf(g.group)) ?? []), ...fresh]);
    }
    if (byArea.size === 0) return toast("They're all on the site already.");
    setBusy("everything");
    const total = [...byArea.values()].reduce((n, x) => n + x.length, 0);
    let added = 0;
    let done = 0;
    setProgress({ done, total });
    for (const [category, names] of byArea) {
      for (let i = 0; i < names.length; i += 500) {
        const res = await addList({ category, names: names.slice(i, i + 500) });
        if (!res.ok) {
          setBusy(null);
          setProgress(null);
          return toast.error(added ? `Added ${added.toLocaleString()}, then: ${res.error} Press the button again to add the rest.` : res.error);
        }
        added += res.data.added;
        done += Math.min(500, names.length - i);
        setProgress({ done, total });
      }
    }
    setBusy(null);
    setProgress(null);
    toast.success(`Added ${pluralize(added, "sub-category", "sub-categories")}`, {
      description: "Tutors can now choose them on their profiles, and they show in the filters.",
    });
  };

  const add = async (key: string, category: string, names: string[]) => {
    const fresh = names.filter((n) => !inCatalog.has(n.toLowerCase()));
    if (fresh.length === 0) return toast("They're all on the site already.");
    setBusy(key);
    let added = 0;
    for (let i = 0; i < fresh.length; i += 500) {
      const res = await addList({ category, names: fresh.slice(i, i + 500) });
      if (!res.ok) {
        setBusy(null);
        return toast.error(res.error);
      }
      added += res.data.added;
    }
    setBusy(null);
    toast.success(`Added ${pluralize(added, "sub-category", "sub-categories")} to ${catalog.categoryBySlug[category]?.name ?? "the subject"}`, {
      description: "Tutors can now choose them on their profiles, and they show in the filters.",
    });
  };

  return (
    <section className="mt-10 rounded-2xl border border-line bg-surface" aria-labelledby="list-heading">
      <div className="flex flex-col gap-3 border-b border-line p-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="list-heading" className="font-heading text-[1.25rem] font-bold tracking-[-0.02em] text-ink">
            Search list {groups && <span className="text-muted">({total.toLocaleString()})</span>}
          </h2>
          <p className="mt-1 max-w-3xl text-[14px] leading-relaxed text-muted">
            Every name the Find a tutor search box suggests. They work in search already; add the ones you want as sub-categories so tutors can choose them on their profiles and they show in the filters. Adding thousands makes every page a little heavier, so add the ones you need.
          </p>
        </div>
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
          <div className="w-full sm:w-72">
            <Input icon={<Search />} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the list…" aria-label="Search the list" />
          </div>
          <Button variant="brand" disabled={!groups || busy !== null || missing === 0} onClick={() => setConfirmAll(true)}>
            <Plus aria-hidden /> {busy === "everything" ? `Adding… ${progress ? `${progress.done.toLocaleString()} / ${progress.total.toLocaleString()}` : ""}` : missing === 0 ? "All on site" : `Add ${needle ? "all matches" : "everything"} (${missing.toLocaleString()})`}
          </Button>
        </div>
      </div>

      {!groups ? (
        <p className="p-5 text-sm text-muted">Loading the list…</p>
      ) : shown.length === 0 ? (
        <p className="p-5 text-sm text-muted">Nothing in the list matches “{q}”.</p>
      ) : (
        <>
          {needle && <p className="px-5 pt-4 text-[13px] text-muted">{matches.toLocaleString()} matches</p>}
          <ul className="divide-y divide-line">
            {shown.map((g) => {
              const isOpen = open === g.group || (!!needle && shown.length <= 3);
              const added = g.names.filter((n) => inCatalog.has(n.toLowerCase())).length;
              const cat = areaOf(g.group);
              const visible = g.names.slice(0, SHOW * more);
              return (
                <li key={g.group}>
                  <div className="flex flex-wrap items-center gap-3 px-5 py-3">
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(isOpen ? null : g.group);
                        setMore(1);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      aria-expanded={isOpen}
                    >
                      <ChevronDown className={cn("size-4 shrink-0 text-muted transition-transform", isOpen && "rotate-180")} aria-hidden />
                      <span className="truncate font-medium text-ink">{g.group}</span>
                      <span className="shrink-0 text-[13px] text-muted">
                        {g.names.length.toLocaleString()}
                        {added > 0 && ` · ${added} on site`}
                      </span>
                    </button>
                    <div className="flex items-center gap-2">
                      <Select value={cat} onChange={(e) => setArea((a) => ({ ...a, [g.group]: e.target.value }))} aria-label={`Subject for ${g.group}`} size="sm" className="w-48" options={areaOptions} />
                      <Button size="sm" variant="secondary" disabled={busy !== null || added === g.names.length} onClick={() => void add(`group:${g.group}`, cat, g.names)}>
                        <Plus aria-hidden /> {busy === `group:${g.group}` ? "Adding…" : `Add ${needle ? "matches" : "all"}`}
                      </Button>
                    </div>
                  </div>
                  {isOpen && (
                    <div className="px-5 pb-4">
                      <div className="flex flex-wrap gap-1.5">
                        {visible.map((n) => {
                          const on = inCatalog.has(n.toLowerCase());
                          return (
                            <button
                              key={n}
                              type="button"
                              disabled={on || busy !== null}
                              onClick={() => void add(`one:${n}`, cat, [n])}
                              title={on ? "Already a sub-category" : `Add to ${catalog.categoryBySlug[cat]?.name ?? ""}`}
                              className={cn(
                                "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[13px] transition-colors",
                                on ? "border-success-200 bg-success-50 text-success" : "border-line text-ink-2 hover:border-brand/40 hover:bg-brand-50 hover:text-brand",
                              )}
                            >
                              {!on && <Plus className="size-3" aria-hidden />}
                              {n}
                            </button>
                          );
                        })}
                      </div>
                      {g.names.length > visible.length && (
                        <Button size="sm" variant="ghost" className="mt-3" onClick={() => setMore((m) => m + 1)}>
                          Show {Math.min(SHOW, g.names.length - visible.length)} more of {(g.names.length - visible.length).toLocaleString()}
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={`Add ${missing.toLocaleString()} sub-categories?`}
        description="Each group goes under the subject chosen beside it. This can take a minute. Adding thousands makes every page a little heavier."
        confirmLabel="Add them all"
        onConfirm={() => void addEverything()}
      />
    </section>
  );
}
