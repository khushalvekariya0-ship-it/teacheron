import { backendStatus } from "@/server/env";
import { json, serverError } from "@/server/http";
import { db } from "@/server/db";
import { catalogRows } from "@/server/catalog-cache";
import { SPECS, type Row } from "@/server/tables";
import { DEFAULT_SUBJECTS, DEFAULT_SUBJECT_CATEGORIES } from "@/lib/data/catalog";
import type { Subject, SubjectCategory } from "@/lib/types";

/*
 * GET /api/subjects?q=…[&area=slug][&limit=n] — topics whose name matches, for search boxes.
 * GET /api/subjects?slugs=a,b — those topics, to name ones a link or saved search points to.
 * Visitors' state carries only part of the catalog (see lightCatalog); this finds the rest.
 */
export const dynamic = "force-dynamic";

const spec = (table: string) => SPECS.find((s) => s.table === table)!;

type Hit = Pick<Subject, "slug" | "name" | "category">;
type Index = { list: (Hit & { lower: string })[]; bySlug: Map<string, Hit> };

/** Built once per copy of the catalog rows (they stay the same object until the catalog changes). */
const indexes = new WeakMap<Row[], Index>();

function toIndex(categories: SubjectCategory[], subjects: Subject[]): Index {
  const shown = new Set(categories.filter((c) => !c.hidden).map((c) => c.slug));
  const list = subjects.filter((s) => !s.hidden && shown.has(s.category)).map((s) => ({ slug: s.slug, name: s.name, category: s.category, lower: s.name.toLowerCase() }));
  return { list, bySlug: new Map(list.map((s) => [s.slug, { slug: s.slug, name: s.name, category: s.category }])) };
}

let fallback: Index | null = null;

async function index(): Promise<Index> {
  if (!backendStatus().database) return (fallback ??= toIndex(DEFAULT_SUBJECT_CATEGORIES, DEFAULT_SUBJECTS));
  const rows = await catalogRows(await db());
  let ix = indexes.get(rows.subjects);
  if (!ix) {
    ix = toIndex(rows.categories.map((r) => spec("subject_categories").fromRow!(r) as SubjectCategory), rows.subjects.map((r) => spec("subjects").fromRow!(r) as Subject));
    indexes.set(rows.subjects, ix);
  }
  return ix;
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const ix = await index();
    const headers = { "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600" };
    const slugs = url.searchParams.get("slugs");
    if (slugs) {
      const subjects = slugs.split(",").slice(0, 100).map((s) => ix.bySlug.get(s)).filter((s): s is Hit => !!s);
      return json({ subjects }, { headers });
    }
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 80);
    const area = url.searchParams.get("area") || undefined;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 100);
    if (q.length < 2 && !area) return json({ subjects: [] }, { headers });
    const pool = area ? ix.list.filter((s) => s.category === area) : ix.list;
    const hits = q
      ? [...pool.filter((s) => s.lower.startsWith(q)), ...pool.filter((s) => !s.lower.startsWith(q) && s.lower.includes(q))]
      : pool;
    return json({ subjects: hits.slice(0, limit).map(({ slug, name, category }) => ({ slug, name, category })), total: hits.length }, { headers });
  } catch (e) {
    return serverError(e, "subjects");
  }
}
