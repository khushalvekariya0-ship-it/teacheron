"use client";

import { motion, useScroll, useSpring } from "framer-motion";

/*
 * Scrolling is the browser's own: no smooth-scroll library sits between the wheel and the page, so the
 * page moves the moment the wheel, trackpad or finger does. (Lenis, which used to smooth it, made the
 * page trail the input — it felt laggy — and kept an animation loop running on every page, even idle.)
 * Scroll reveals use an IntersectionObserver (components/motion), so nothing needs re-measuring here.
 */

/** Smoothly scroll the page back to the top (instantly with reduced motion). */
export function scrollToTop() {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
}

/** Reading-progress line pinned to the top of the viewport, in the aurora gradient. */
export function ScrollProgress() {
  const { scrollYProgress } = useScroll();
  const scaleX = useSpring(scrollYProgress, { stiffness: 220, damping: 32, mass: 0.3 });
  return (
    <motion.div
      aria-hidden
      className="fixed inset-x-0 top-0 z-[60] h-[3px] origin-left bg-brand-gradient"
      style={{ scaleX }}
    />
  );
}
