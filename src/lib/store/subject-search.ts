"use client";

import * as React from "react";
import { rememberSubjects, type Catalog } from "@/lib/data/catalog";
import type { Subject } from "@/lib/types";
import { useCatalog } from "./hooks";

/*
 * Topic search for every search box. The catalog in the browser can be partial (visitors get only the
 * topics their pages mention), so a search looks in it first and then asks /api/subjects for the
 * rest, merging both without duplicates. Results the server sends are remembered, so their names
 * show wherever they are picked.
 */

export type SubjectHit = Pick<Subject, "slug" | "name" | "category">;

/** Local matches: names starting with the text first, then names containing it. */
export function localSubjectMatches(catalog: Catalog, q: string, area?: string, limit = 20): SubjectHit[] {
  const needle = q.trim().toLowerCase();
  if (needle.length < 2) return [];
  const pool = area ? catalog.subjects.filter((s) => s.category === area) : catalog.subjects;
  const starts: Subject[] = [];
  const contains: Subject[] = [];
  for (const s of pool) {
    const n = s.name.toLowerCase();
    if (n.startsWith(needle)) starts.push(s);
    else if (n.includes(needle)) contains.push(s);
  }
  return [...starts, ...contains].slice(0, limit);
}

const answers = new Map<string, SubjectHit[]>();

async function fetchHits(q: string, area: string | undefined, limit: number): Promise<SubjectHit[]> {
  const key = `${area ?? ""}|${q}|${limit}`;
  const known = answers.get(key);
  if (known) return known;
  const params = new URLSearchParams({ q, limit: String(limit) });
  if (area) params.set("area", area);
  const res = await fetch(`/api/subjects?${params}`);
  if (!res.ok) return [];
  const { subjects } = (await res.json()) as { subjects: SubjectHit[] };
  answers.set(key, subjects);
  rememberSubjects(subjects.map((s) => ({ ...s, summary: "" })));
  return subjects;
}

/** Topics matching `q` (at least 2 letters), local ones at once and the server's a moment later. */
export function useSubjectSearch(q: string, opts: { area?: string; limit?: number } = {}): { hits: SubjectHit[]; loading: boolean } {
  const catalog = useCatalog();
  const { area, limit = 20 } = opts;
  const needle = q.trim().toLowerCase();
  const local = React.useMemo(() => localSubjectMatches(catalog, needle, area, limit), [catalog, needle, area, limit]);
  const [remote, setRemote] = React.useState<{ key: string; hits: SubjectHit[] } | null>(null);
  const key = `${area ?? ""}|${needle}|${limit}`;
  const wanted = catalog.partial && needle.length >= 2;

  React.useEffect(() => {
    if (!wanted) return;
    let live = true;
    const timer = setTimeout(() => {
      fetchHits(needle, area, limit)
        .then((hits) => live && setRemote({ key, hits }))
        .catch(() => live && setRemote({ key, hits: [] }));
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [wanted, needle, area, limit, key]);

  const fromServer = remote?.key === key ? remote.hits : null;
  const hits = React.useMemo(() => {
    if (!fromServer) return local;
    const seen = new Set<string>();
    // The server's order is the full catalog's order; local-only topics (none, normally) follow.
    return [...fromServer, ...local].filter((s) => (seen.has(s.slug) ? false : (seen.add(s.slug), true))).slice(0, limit);
  }, [fromServer, local, limit]);
  return { hits, loading: wanted && !fromServer };
}
