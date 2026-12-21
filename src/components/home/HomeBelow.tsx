"use client";

import * as React from "react";

/** How long the page must have been still before the next section is prepared. */
const STILL_MS = 250;

/**
 * The home sections below the first screens. The page opens without laying them out (globals.css,
 * .home-below), then they are prepared one at a time while nobody is scrolling: laid out all at once
 * they held up the opening, and laid out only as they came near they made the scroll stutter.
 */
export function HomeBelow({ children }: { children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const root = ref.current;
    if (!root || !CSS.supports("content-visibility", "auto")) return;
    const waiting = Array.from(root.children) as HTMLElement[];
    let lastMove = 0;
    let timer: number | undefined;
    let idle: number | undefined;
    const moved = () => {
      lastMove = performance.now();
    };
    const prepare = () => {
      if (performance.now() - lastMove < STILL_MS) return next(STILL_MS);
      const el = waiting.shift();
      if (!el) return;
      // One above the screen (after a jump link) is left alone: its height settling would move the page.
      if (el.getBoundingClientRect().bottom > 0) el.style.contentVisibility = "visible";
      next(50);
    };
    // Safari has no requestIdleCallback; a short timer does there.
    const next = (wait: number) => {
      timer = window.setTimeout(() => {
        if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(prepare, { timeout: 1000 });
        else prepare();
      }, wait);
    };
    const start = () => next(600);

    window.addEventListener("scroll", moved, { passive: true });
    window.addEventListener("touchmove", moved, { passive: true });
    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
    return () => {
      window.clearTimeout(timer);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      window.removeEventListener("scroll", moved);
      window.removeEventListener("touchmove", moved);
      window.removeEventListener("load", start);
    };
  }, []);

  return (
    <div ref={ref} className="home-below">
      {children}
    </div>
  );
}
