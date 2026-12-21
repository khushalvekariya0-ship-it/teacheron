"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import Lenis from "lenis";
import "lenis/dist/lenis.css";
import { useReducedMotion } from "framer-motion";
import { gsapIfLoaded } from "./env";
import { watchScroll } from "./scrollWatch";

/**
 * Lenis smooth scrolling for the whole app (its own frame loop); GSAP's ScrollTrigger, when a page
 * uses it, follows its scroll. Touch keeps native scrolling. Pauses while a dialog/drawer locks the page,
 * never hijacks scroll inside menus, dialogs or scrollable panels, and is off for reduced motion.
 */
/** The live Lenis instance (null with reduced motion, before mount, or after unmount). */
let activeLenis: Lenis | null = null;

/** Smoothly scroll the page back to the top — through Lenis when it is running, natively otherwise. */
export function scrollToTop() {
  if (activeLenis) {
    activeLenis.scrollTo(0, { duration: 1.1, easing: (t) => 1 - Math.pow(1 - t, 4) });
    return;
  }
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
}

export function SmoothScroll() {
  const reduce = useReducedMotion();
  const pathname = usePathname();
  const lenisRef = React.useRef<Lenis | null>(null);

  React.useEffect(() => {
    if (reduce) return;
    // Phones and tablets scroll natively (Lenis leaves touch alone), so it isn't started there:
    // its frame loop would only keep the phone busy on every frame. It runs only with a mouse
    // and a screen wide enough to be a computer.
    if (!window.matchMedia("(hover: hover) and (pointer: fine) and (min-width: 1024px)").matches) return;
    const lenis = new Lenis({
      autoRaf: true,
      lerp: 0.1,
      anchors: true, // each target's own scroll margin already clears the sticky bars
      allowNestedScroll: true,
      stopInertiaOnNavigate: true,
      prevent: (node) => !!node.closest?.('[role="dialog"], [role="listbox"], [role="menu"], [data-radix-popper-content-wrapper], [data-lenis-prevent]'),
    });
    lenisRef.current = lenis;
    activeLenis = lenis;
    // Scroll-driven GSAP effects (loaded only on pages that use them) follow Lenis's scroll.
    lenis.on("scroll", () => gsapIfLoaded()?.ScrollTrigger.update());
    // Radix marks <body data-scroll-locked> while a dialog/sheet is open — stop smoothing then.
    const sync = () => (document.body.hasAttribute("data-scroll-locked") ? lenis.stop() : lenis.start());
    const mo = new MutationObserver(sync);
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-scroll-locked"] });
    return () => {
      mo.disconnect();
      lenis.destroy();
      lenisRef.current = null;
      if (activeLenis === lenis) activeLenis = null;
    };
  }, [reduce]);

  // New page: let ScrollTrigger re-measure once the new layout has settled.
  // (Next restores/resets native scroll itself; Lenis re-syncs from the native scroll event.)
  React.useEffect(() => {
    const id = window.setTimeout(() => gsapIfLoaded()?.ScrollTrigger.refresh(), 120);
    return () => window.clearTimeout(id);
  }, [pathname]);

  React.useEffect(() => {
    document.fonts?.ready.then(() => gsapIfLoaded()?.ScrollTrigger.refresh());
  }, []);

  return null;
}

/** Reading-progress line pinned to the top of the viewport, in the aurora gradient. */
export function ScrollProgress() {
  const ref = React.useRef<HTMLDivElement>(null);
  // Browsers with scroll-driven animations move the line by themselves (globals.css, .scroll-line).
  React.useEffect(() => {
    if (CSS.supports("animation-timeline: scroll()")) return;
    return watchScroll((_, progress) => {
      if (ref.current) ref.current.style.transform = `scaleX(${progress})`;
    });
  }, []);
  return <div ref={ref} aria-hidden className="scroll-line fixed inset-x-0 top-0 z-[60] h-[3px] origin-left bg-brand-gradient" />;
}
