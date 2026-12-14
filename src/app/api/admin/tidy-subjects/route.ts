import { backendStatus } from "@/server/env";
import { json, sameOrigin, serverError } from "@/server/http";
import { authState } from "@/server/session";
import { db } from "@/server/db";
import { bumpCatalog, catalogRows, rememberCatalog } from "@/server/catalog-cache";
import { hasPermission } from "@/lib/permissions";
import { defaultSummary } from "@/lib/data/catalog";
import { SUBJECT_LIST } from "@/lib/data/subject-list";
import { areaByName, areaForGroup, CLOSE_AREAS } from "@/lib/data/subject-areas";

/*
 * Admin → Subjects → "Fix misplaced sub-categories".
 * GET lists the sub-categories that sit in the wrong main subject and where each would go; POST moves them.
 * A topic's place comes from words in its name (Guitar → Music) or else from the group of the long list
 * it was added from. Hand-written topics (with their own summary) are never moved.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Move = { slug: string; name: string; from: string; to: string };

/** Each name of the long list → the main subject its group goes under. */
let byListGroup: Map<string, string> | null = null;
function listArea(name: string): string | undefined {
  if (!byListGroup) {
    byListGroup = new Map();
    for (const [group, names] of SUBJECT_LIST) {
      const area = areaForGroup(group);
      if (!area) continue;
      for (const n of names.split("|")) if (!byListGroup.has(n.toLowerCase())) byListGroup.set(n.toLowerCase(), area);
    }
  }
  return byListGroup.get(name.toLowerCase());
}

async function findMoves(): Promise<Move[]> {
  const { categories, subjects } = await catalogRows(await db(), true);
  const areas = new Set(categories.map((c) => String(c.slug)));
  const moves: Move[] = [];
  for (const row of subjects) {
    const name = String(row.name);
    const from = String(row.category);
    const summary = String(row.summary ?? "");
    if (summary && summary !== defaultSummary(name)) continue;
    const to = areaByName(name) ?? listArea(name);
    if (!to || to === from || !areas.has(to)) continue;
    if (CLOSE_AREAS[to]?.includes(from)) continue;
    moves.push({ slug: String(row.slug), name, from, to });
  }
  return moves;
}

async function admin(): Promise<boolean> {
  const { session } = await authState();
  const user = session?.user;
  return !!user && (user.role === "admin" || hasPermission(user, "content.manage"));
}

/** Moves grouped by "from → to", with a few names each, for the admin to check before applying. */
function summary(moves: Move[]) {
  const groups = new Map<string, { from: string; to: string; count: number; examples: string[] }>();
  for (const m of moves) {
    const key = `${m.from}>${m.to}`;
    const g = groups.get(key) ?? { from: m.from, to: m.to, count: 0, examples: [] };
    g.count++;
    if (g.examples.length < 6) g.examples.push(m.name);
    groups.set(key, g);
  }
  return { total: moves.length, groups: [...groups.values()].sort((a, b) => b.count - a.count) };
}

export async function GET() {
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    if (!(await admin())) return json({ error: "Only admins can do this." }, { status: 403 });
    return json(summary(await findMoves()));
  } catch (e) {
    return serverError(e, "tidy-subjects");
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return json({ error: "This request came from another site." }, { status: 403 });
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    if (!(await admin())) return json({ error: "Only admins can do this." }, { status: 403 });
    const moves = await findMoves();
    const tx = await db();
    let rev = 0;
    try {
      for (let i = 0; i < moves.length; i += 1000)
        await tx.bulkUpdate("subjects", moves.slice(i, i + 1000).map((m) => ({ filter: { slug: m.slug }, update: { $set: { category: m.to } } })));
    } finally {
      // Even when only some were moved: copies made before this are out of date.
      rev = await bumpCatalog(tx);
    }
    // This server answers with the new places at once; others pick them up within the cache's few minutes.
    await rememberCatalog(tx, await catalogRows(tx, true), rev);
    return json({ moved: moves.length });
  } catch (e) {
    return serverError(e, "tidy-subjects");
  }
}
