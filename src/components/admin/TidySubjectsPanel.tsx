"use client";

import * as React from "react";
import { ArrowRight, Loader2, Wand2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { toast } from "@/components/ui/Toast";
import { useApp } from "@/lib/store";
import { useCatalog } from "@/lib/store/hooks";

type Group = { from: string; to: string; count: number; examples: string[] };
type Preview = { total: number; groups: Group[] };

/**
 * Admin → Subjects: finds sub-categories that landed in the wrong main subject (Guitar under
 * Mathematics) and moves them, after showing what would move. See /api/admin/tidy-subjects.
 */
export function TidySubjectsPanel() {
  const catalog = useCatalog();
  const refresh = useApp((s) => s.refresh);
  const catalogChanged = useApp((s) => s.catalogChanged);
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [busy, setBusy] = React.useState<"check" | "move" | null>(null);
  const name = (slug: string) => catalog.categoryBySlug[slug]?.name ?? slug;

  const check = async () => {
    setBusy("check");
    try {
      const res = await fetch("/api/admin/tidy-subjects", { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Couldn't check the sub-categories.");
      setPreview(body as Preview);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't check the sub-categories.");
    } finally {
      setBusy(null);
    }
  };

  const move = async () => {
    setBusy("move");
    try {
      const res = await fetch("/api/admin/tidy-subjects", { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Couldn't move the sub-categories.");
      toast.success(`Moved ${Number(body.moved).toLocaleString()} sub-categories to the right subject.`);
      setPreview(null);
      catalogChanged();
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't move the sub-categories.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="mt-8 rounded-2xl border border-line bg-surface p-5" aria-labelledby="tidy-title">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 id="tidy-title" className="flex items-center gap-2 text-[16px] font-semibold text-ink">
            <Wand2 className="size-4 text-brand" aria-hidden /> Fix misplaced sub-categories
          </h2>
          <p className="mt-1 text-[14px] text-muted">
            Finds sub-categories filed under the wrong subject, for example Guitar under Mathematics, and shows where each would go. Nothing moves until you confirm. Sub-categories you wrote yourself are left alone.
          </p>
        </div>
        <Button variant="secondary" onClick={check} disabled={!!busy}>
          {busy === "check" ? <Loader2 className="animate-spin" aria-hidden /> : null} Check
        </Button>
      </div>

      {preview && (
        <div className="mt-5 border-t border-line pt-5">
          {preview.total === 0 ? (
            <p className="text-[14.5px] text-ink">Every sub-category is in the right subject.</p>
          ) : (
            <>
              <p className="text-[14.5px] font-semibold text-ink">{preview.total.toLocaleString()} sub-categories would move:</p>
              <ul className="mt-3 max-h-[420px] space-y-2 overflow-y-auto pr-1" data-lenis-prevent>
                {preview.groups.map((g) => (
                  <li key={`${g.from}>${g.to}`} className="rounded-lg bg-canvas px-3 py-2 text-[13.5px]">
                    <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                      {name(g.from)} <ArrowRight className="size-3.5 text-muted" aria-hidden /> {name(g.to)}
                      <span className="rounded bg-surface px-1.5 tabular-nums text-muted">{g.count.toLocaleString()}</span>
                    </span>
                    <span className="mt-0.5 block truncate text-muted">{g.examples.join(", ")}{g.count > g.examples.length ? "…" : ""}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-4 flex gap-2">
                <Button variant="brand" onClick={move} disabled={!!busy}>
                  {busy === "move" ? <Loader2 className="animate-spin" aria-hidden /> : null} Move {preview.total.toLocaleString()}
                </Button>
                <Button variant="ghost" onClick={() => setPreview(null)} disabled={!!busy}>
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
