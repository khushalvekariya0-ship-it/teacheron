"use client";

import * as React from "react";
import { prefersReducedMotion } from "@/components/motion/gsap";

/*
 * How the home page's list of subjects moves:
 *   - phones and tablets: a sideways strip that drifts by itself, so people see there are more subjects;
 *   - wide screens: a column of 8 with buttons that bring the next or previous ones.
 */

const WIDE = "(min-width: 1024px)";
const DRIFT_PX_PER_SECOND = 32;
/** After a finger or the mouse has moved the strip, it waits this long before drifting on. */
const RESUME_MS = 2000;

/** Drifts the strip to its end and back until `stopped` (a subject was chosen). Still when reduced motion is asked for. */
export function useDrift(ref: React.RefObject<HTMLDivElement | null>, stopped: boolean) {
  React.useEffect(() => {
    const el = ref.current;
    if (!el || stopped || prefersReducedMotion()) return;
    const wide = window.matchMedia(WIDE);
    let frame = 0;
    let last = 0;
    let direction = 1;
    let position = el.scrollLeft;
    let holding = false;
    let waitUntil = 0;
    let visible = false;

    const step = (now: number) => {
      frame = requestAnimationFrame(step);
      const seconds = Math.min(now - last, 100) / 1000;
      last = now;
      if (wide.matches || holding || now < waitUntil) {
        position = el.scrollLeft;
        return;
      }
      const end = el.scrollWidth - el.clientWidth;
      if (end <= 0) return;
      // Moved by something else meanwhile: carry on from there.
      if (Math.abs(el.scrollLeft - position) > 2) position = el.scrollLeft;
      // Kept apart from scrollLeft, which browsers may round to whole pixels.
      position += direction * DRIFT_PX_PER_SECOND * seconds;
      if (position >= end) direction = -1;
      else if (position <= 0) direction = 1;
      position = Math.min(end, Math.max(0, position));
      el.scrollLeft = position;
    };
    const run = () => {
      cancelAnimationFrame(frame);
      if (!visible) return;
      last = performance.now();
      position = el.scrollLeft;
      frame = requestAnimationFrame(step);
    };
    const hold = () => {
      holding = true;
    };
    const release = () => {
      holding = false;
      waitUntil = performance.now() + RESUME_MS;
    };
    const nudge = () => {
      waitUntil = performance.now() + RESUME_MS;
    };

    // Only while it can be seen.
    const seen = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      run();
    });
    seen.observe(el);
    el.addEventListener("touchstart", hold, { passive: true });
    el.addEventListener("touchend", release, { passive: true });
    el.addEventListener("touchcancel", release, { passive: true });
    el.addEventListener("wheel", nudge, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      seen.disconnect();
      el.removeEventListener("touchstart", hold);
      el.removeEventListener("touchend", release);
      el.removeEventListener("touchcancel", release);
      el.removeEventListener("wheel", nudge);
    };
  }, [ref, stopped]);
}

const tabsOf = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[role="tab"]')];

/** On the strip: brings the chosen subject to the middle. */
export function centerInStrip(el: HTMLDivElement | null, index: number) {
  const tab = el && tabsOf(el)[index];
  if (!el || !tab || window.matchMedia(WIDE).matches) return;
  const left = tab.offsetLeft - el.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2;
  el.scrollTo({ left, behavior: prefersReducedMotion() ? "auto" : "smooth" });
}

/** The column: which subjects show now (1-based), and moving by a whole screenful. */
export function useColumnPages(ref: React.RefObject<HTMLDivElement | null>, count: number) {
  const [shown, setShown] = React.useState<{ from: number; to: number }>({ from: 1, to: Math.min(8, count) });

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (!window.matchMedia(WIDE).matches) return;
      const box = el.getBoundingClientRect();
      const inside = tabsOf(el).flatMap((t, i) => {
        const r = t.getBoundingClientRect();
        const middle = (r.top + r.bottom) / 2;
        return middle > box.top && middle < box.bottom ? [i + 1] : [];
      });
      if (!inside.length) return;
      const next = { from: inside[0], to: inside[inside.length - 1] };
      setShown((s) => (s.from === next.from && s.to === next.to ? s : next));
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      el.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [ref, count]);

  const move = (direction: 1 | -1) => {
    const el = ref.current;
    if (!el) return;
    const tabs = tabsOf(el);
    const size = shown.to - shown.from + 1;
    // Down: the first one not shown yet goes to the top. Up: the previous screenful.
    const first = tabs[direction > 0 ? Math.min(shown.to, tabs.length - 1) : Math.max(shown.from - 1 - size, 0)];
    if (!first) return;
    const top = el.scrollTop + first.getBoundingClientRect().top - el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).paddingTop);
    el.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };

  return { ...shown, canUp: shown.from > 1, canDown: shown.to < count, move };
}
