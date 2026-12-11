"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { LoadGuard } from "@/components/ui/LoadGuard";

/* ─── Open state shared across the app (navbar button, dashboard bar, hotkey) ─── */

let isOpen = false;
/** Keys typed after opening the palette for the first time, while its code is still loading. */
let typedAhead = "";
/** Set once the search box exists; from then on, typing goes to it. */
let boxReady = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};
function setOpen(v: boolean) {
  isOpen = v;
  if (!v) typedAhead = "";
  emit();
}
function setTypedAhead(v: string) {
  typedAhead = v;
  emit();
}
const markBoxReady = () => {
  boxReady = true;
};
export function openCommandPalette() {
  setOpen(true);
}
function useOpen(): [boolean, (v: boolean) => void] {
  const open = React.useSyncExternalStore(subscribe, () => isOpen, () => false);
  return [open, setOpen];
}

/*
 * The palette's code (its lists, the dashboard menus it searches, the dialog) loads the first time it
 * opens, not with every page: until then only the open state and the hotkeys live here.
 */
const CommandPaletteDialog = dynamic(() => import("./CommandPaletteDialog"), { ssr: false });
const preload = () => void import("./CommandPaletteDialog");

export function CommandPalette() {
  const [open, setOpenState] = useOpen();
  const typed = React.useSyncExternalStore(subscribe, () => typedAhead, () => "");
  // Mounted from the first open on, so it can animate closed.
  const [wanted, setWanted] = React.useState(false);
  if (open && !wanted) setWanted(true);

  // Global hotkeys: ⌘K / Ctrl+K toggles. (No single-key shortcut such as "/": one key, said or typed by
  // mistake, would open it, and it couldn't be turned off; WCAG 2.1.4.)
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(!isOpen);
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName))) return;
      if (isOpen && !boxReady && !e.metaKey && !e.ctrlKey && !e.altKey && !e.isComposing) {
        // Open for the first time, its search box still loading: keep what's typed for the box.
        if (e.key === "Escape") setOpen(false);
        else if (e.key === "Backspace") setTypedAhead(typedAhead.slice(0, -1));
        else if (e.key.length === 1) setTypedAhead(typedAhead + e.key);
        else return;
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return wanted ? (
    <LoadGuard open={open} onFail={() => setOpen(false)} title="Couldn't open search.">
      <CommandPaletteDialog open={open} onOpenChange={setOpenState} typedAhead={typed} onBoxReady={markBoxReady} />
    </LoadGuard>
  ) : null;
}

const noSubscribe = () => () => {};
/** "⌘K" on Apple devices, "Ctrl K" elsewhere. The server HTML has "⌘K"; other devices switch once hydrated. */
const useShortcutHint = () => React.useSyncExternalStore(noSubscribe, () => (/Mac|iPhone|iPad|iPod/.test(navigator.userAgent) ? "⌘K" : "Ctrl K"), () => "⌘K");

/** Pill-shaped search trigger with the shortcut hint (⌘K, or Ctrl K off Apple devices). */
export function SearchTrigger({ className, compact }: { className?: string; compact?: boolean }) {
  const hint = useShortcutHint();
  return (
    <button
      type="button"
      onClick={openCommandPalette}
      onPointerEnter={preload}
      onFocus={preload}
      // The full pill is named by its visible "Search…" (a label that replaced it left out what speech
      // users read aloud); the shortcut is announced from aria-keyshortcuts instead of the ⌘K hint.
      aria-label={compact ? "Search" : undefined}
      aria-keyshortcuts="Control+K Meta+K"
      className={cn(
        "group inline-flex items-center gap-2 rounded-full text-[14px] font-medium text-ink transition-colors",
        compact ? "size-10 justify-center hover:bg-sunken" : "h-9 border border-line bg-canvas pl-3 pr-1.5 hover:border-line-strong hover:bg-surface",
        className,
      )}
    >
      <Search className={compact ? "size-[18px]" : "size-4 text-muted"} strokeWidth={2.2} aria-hidden />
      {!compact && (
        <>
          <span className="pr-6 font-normal text-muted">Search…</span>
          <kbd aria-hidden className="rounded-full border border-line bg-surface px-2 py-0.5 font-mono text-[10.5px] text-muted">{hint}</kbd>
        </>
      )}
    </button>
  );
}
