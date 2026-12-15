import { backendStatus } from "@/server/env";
import { json, serverError } from "@/server/http";
import { authState } from "@/server/session";
import { db } from "@/server/db";
import { catalogRows } from "@/server/catalog-cache";
import { SPECS } from "@/server/tables";
import { hasPermission } from "@/lib/permissions";
import { defaultSummary } from "@/lib/data/catalog";
import type { Subject, SubjectCategory } from "@/lib/types";

/*
 * GET /api/admin/catalog — every subject and sub-category, hidden ones included, for Admin → Subjects.
 * Everyone's /api/state carries only part of the catalog (see lightCatalog), so this is loaded once
 * when an admin opens the catalog, not on every refresh.
 */
export const dynamic = "force-dynamic";

const spec = (table: string) => SPECS.find((s) => s.table === table)!;

export async function GET() {
  if (!backendStatus().database) return json({ error: "The database isn't connected." }, { status: 503 });
  try {
    const { session } = await authState();
    const user = session?.user;
    if (!user || user.role !== "admin" || !hasPermission(user, "content.manage")) return json({ error: "Only administrators who manage content can open the full catalog." }, { status: 403 });
    const rows = await catalogRows(await db());
    const categories = rows.categories.map((r) => spec("subject_categories").fromRow!(r) as SubjectCategory);
    // The standard summary is left out, as in /api/state (buildCatalog puts it back).
    const subjects = rows.subjects.map((r) => spec("subjects").fromRow!(r) as Subject).map((s) => (s.summary === defaultSummary(s.name) ? { ...s, summary: "" } : s));
    return json({ categories, subjects });
  } catch (e) {
    return serverError(e, "admin-catalog");
  }
}
