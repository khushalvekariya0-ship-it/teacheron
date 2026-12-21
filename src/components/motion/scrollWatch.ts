"use client";

/**
 * One passive scroll listener for the whole site. Calls back at most once a frame with how far the page
 * is scrolled (px) and how much of it that is (0 to 1). The page's height is read only when it changes:
 * reading it on every step makes the browser lay the page out in the middle of a scroll.
 */
type Watcher = (y: number, progress: number) => void;

const watchers = new Set<Watcher>();
let max = 0;
let frame = 0;
let stop: (() => void) | null = null;

function tell() {
  frame = 0;
  const y = window.scrollY;
  const progress = max > 0 ? Math.min(1, Math.max(0, y / max)) : 0;
  watchers.forEach((w) => w(y, progress));
}

function schedule() {
  frame ||= requestAnimationFrame(tell);
}

function start() {
  const measure = () => {
    max = document.documentElement.scrollHeight - window.innerHeight;
    schedule();
  };
  // Runs right after the browser's own layout, so reading the height costs nothing extra.
  const size = new ResizeObserver(measure);
  size.observe(document.body);
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", measure);
  return () => {
    size.disconnect();
    window.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", measure);
    cancelAnimationFrame(frame);
    frame = 0;
  };
}

export function watchScroll(watcher: Watcher): () => void {
  watchers.add(watcher);
  stop ??= start();
  schedule();
  return () => {
    watchers.delete(watcher);
    if (watchers.size === 0) {
      stop?.();
      stop = null;
    }
  };
}
