"use client";

import * as React from "react";
import { MotionConfig, motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { loadGsap, prefersReducedMotion } from "./env";

/*
 * Motion system
 *  - GSAP + ScrollTrigger: everything that happens as you scroll (reveals, split headings, parallax,
 *    scrubbed color, counters, aurora fields). Same component API as before, so every page gets it.
 *  - Motion (framer-motion): component state (dialogs, menus, tabs, layout, presence).
 *  - Lenis: smooth scroll, driven by GSAP's ticker (see Scroll.tsx).
 * One easing family (expo.out) and short distances keep it sharp. Reduced motion is always honored.
 */

export const EASE = [0.22, 1, 0.36, 1] as const;
export const EASE_EXPO = [0.16, 1, 0.3, 1] as const;

export function MotionProvider({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={{ duration: 0.5, ease: EASE }}>
      {children}
    </MotionConfig>
  );
}

type RevealTag = "div" | "section" | "li" | "span" | "ul" | "ol" | "article" | "header" | "figure";

/*
 * Reveals and staggers: one shared IntersectionObserver and a CSS transition (globals.css, [data-io]).
 * They used to be one GSAP tween + ScrollTrigger each, and with dozens per page the style reads at
 * load kept phones busy for seconds. Same look: fade and lift, expo.out, once.
 */
const observers = new Map<string, IntersectionObserver>();
const onEnter = new WeakMap<Element, () => void>();

/** Calls `cb` once when the top of `el` passes `amount` of the way up the screen (or is already past it). */
function revealWhenSeen(el: Element, amount: number, cb: () => void): () => void {
  // The huge top margin counts everything above the screen as seen: a fast fling or a jump link can
  // carry an element from below the screen to above it between two frames, and it must not stay hidden.
  const margin = `100000px 0px -${Math.round(amount * 40)}% 0px`;
  let io = observers.get(margin);
  if (!io) {
    io = new IntersectionObserver(
      (entries, self) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            self.unobserve(e.target);
            onEnter.get(e.target)?.();
            onEnter.delete(e.target);
          }
        }
      },
      { rootMargin: margin },
    );
    observers.set(margin, io);
  }
  onEnter.set(el, cb);
  io.observe(el);
  const used = io;
  return () => {
    used.unobserve(el);
    onEnter.delete(el);
  };
}

/**
 * What is on screen when the page opens stays as it is (it's in the HTML and painted at once, without
 * waiting for any script). Only what is below it is hidden, then revealed on scroll.
 */
let firstLook: IntersectionObserver | null = null;
const onFirstLook = new WeakMap<Element, (onScreen: boolean) => void>();
function whenOffScreen(el: HTMLElement, amount: number, reveal: () => void): () => void {
  let stop = () => {};
  firstLook ??= new IntersectionObserver((entries, self) => {
    for (const e of entries) {
      self.unobserve(e.target);
      onFirstLook.get(e.target)?.(e.isIntersecting);
      onFirstLook.delete(e.target);
    }
  });
  onFirstLook.set(el, (onScreen) => {
    if (onScreen) {
      el.setAttribute("data-in", "");
      return;
    }
    el.setAttribute("data-hide", "");
    stop = revealWhenSeen(el, amount, reveal);
  });
  firstLook.observe(el);
  const io = firstLook;
  return () => {
    io.unobserve(el);
    onFirstLook.delete(el);
    stop();
  };
}

/** Shows `el` with the reveal transition, then drops the transition so the element's own one applies again. */
function playIn(el: HTMLElement, delay: number, duration: number) {
  // Quicker on phones: fewer things are still moving while a finger keeps scrolling.
  if (window.matchMedia("(max-width: 767px)").matches) {
    delay *= 0.5;
    duration *= 0.5;
  }
  el.style.transitionDelay = `${delay}s`;
  el.style.transitionDuration = `${duration}s`;
  el.setAttribute("data-anim", "");
  el.setAttribute("data-in", "");
  window.setTimeout(() => {
    el.removeAttribute("data-anim");
    el.style.transitionDelay = "";
    el.style.transitionDuration = "";
  }, (delay + duration) * 1000 + 100);
}

/** Fades and lifts content into view when it scrolls into the viewport. */
export function Reveal({
  children,
  delay = 0,
  className,
  as = "div",
  amount = 0.25,
  style,
  ...rest
}: { children: React.ReactNode; delay?: number; className?: string; as?: RevealTag; amount?: number } & Omit<React.HTMLAttributes<HTMLElement>, "children">) {
  const ref = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const el = ref.current;
    if (!el || el.hasAttribute("data-in")) return;
    if (prefersReducedMotion()) {
      el.setAttribute("data-in", "");
      return;
    }
    return whenOffScreen(el, amount, () => playIn(el, delay, 1.05));
  }, [amount, delay]);
  // No CSS variables in the style here: with one, any change to this element makes the browser restyle everything
  // inside it (hundreds of elements for a big card), in the middle of a scroll.
  return React.createElement(
    as,
    { ref, "data-reveal": "", "data-io": "", className, style, ...rest },
    children,
  );
}

/** Staggers its <StaggerItem> children into view. */
export function Stagger({
  children,
  className,
  stagger = 0.07,
  amount = 0.15,
  as = "div",
}: {
  children: React.ReactNode;
  className?: string;
  stagger?: number;
  amount?: number;
  as?: "div" | "ul" | "ol";
}) {
  const ref = React.useRef<HTMLElement>(null);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const items = () => Array.from(el.querySelectorAll<HTMLElement>("[data-stagger-item]:not([data-in])")).filter((i) => i.closest("[data-stagger]") === el);
    if (prefersReducedMotion()) {
      items().forEach((i) => i.setAttribute("data-in", ""));
      return;
    }
    return whenOffScreen(el, amount, () => {
      items().forEach((item, n) => playIn(item, n * stagger, 0.95));
      el.setAttribute("data-in", "");
    });
  }, [amount, stagger]);
  return React.createElement(as, { ref, "data-stagger": "", "data-io": "", className }, children);
}

export function StaggerItem({ children, className, as = "div" }: { children: React.ReactNode; className?: string; as?: "div" | "li" }) {
  return React.createElement(as, { "data-stagger-item": "", className }, children);
}

/**
 * Headline reveal: each word slides up out of its own mask, one after another. The words are split by
 * React (no measuring) and moved by a CSS animation (globals.css, .wr-word), so it starts with the first
 * paint and costs no work on the main thread. Plays on load, or on scroll with `inView`. `gradient`
 * paints each word with the signature gradient.
 */
export function WordReveal({
  text,
  className,
  delay = 0,
  as = "h1",
  inView = false,
  gradient = false,
  accent = 0,
}: {
  text: string;
  className?: string;
  delay?: number;
  as?: "h1" | "h2" | "h3" | "p" | "span";
  inView?: boolean;
  gradient?: boolean;
  /** Render the last N words in the signature gradient. */
  accent?: number;
}) {
  const ref = React.useRef<HTMLElement>(null);
  const words = text.split(" ");
  // Always keep at least one word in ink, so a short title never turns fully grey.
  const n = Math.min(accent, Math.max(words.length - 1, 0));
  const main = words.slice(0, words.length - n);
  const tail = words.slice(words.length - n);
  React.useEffect(() => {
    const el = ref.current;
    if (!inView || !el || el.hasAttribute("data-in")) return;
    if (prefersReducedMotion()) {
      el.setAttribute("data-in", "");
      return;
    }
    // "top 88%" of the screen, as before.
    return revealWhenSeen(el, 0.3, () => el.setAttribute("data-in", ""));
  }, [inView]);

  const wordClass = cn("wr-word", gradient && "text-aurora");
  const spans = (list: string[], from: number, extra?: string) =>
    list.map((w, k) => (
      <React.Fragment key={from + k}>
        {k > 0 && " "}
        <span className="wr-mask">
          <span className={cn(wordClass, extra)} style={{ "--i": from + k } as React.CSSProperties}>
            {w}
          </span>
        </span>
      </React.Fragment>
    ));
  const content = (
    <>
      {spans(main, 0)}
      {n > 0 && (
        <>
          {main.length > 0 && " "}
          <em className="accent text-aurora pr-[0.06em]">{spans(tail, main.length, "text-aurora")}</em>
        </>
      )}
    </>
  );
  return React.createElement(
    as,
    {
      key: `${text}|${n}`,
      ref,
      "data-split": "",
      ...(inView ? { "data-wr-inview": "" } : {}),
      className: cn(className, gradient && "text-aurora"),
      style: delay ? ({ "--wr-delay": `${delay}s` } as React.CSSProperties) : undefined,
    },
    content,
  );
}

/**
 * Runs a GSAP setup once GSAP has loaded (it's fetched only when one of these effects is on the page),
 * inside a gsap.context scoped to `ref`, which is reverted on unmount.
 */
function useLazyGsap(ref: React.RefObject<HTMLElement | null>, setup: (g: Awaited<ReturnType<typeof loadGsap>>, el: HTMLElement) => void | (() => void), deps: React.DependencyList) {
  const run = React.useEffectEvent(setup);
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let dead = false;
    let ctx: { revert(): void } | null = null;
    let cleanup: void | (() => void);
    void loadGsap().then((g) => {
      if (dead) return;
      ctx = g.gsap.context(() => {
        cleanup = run(g, el);
      }, el);
    });
    return () => {
      dead = true;
      cleanup?.();
      ctx?.revert();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Counts up to a number when it first enters the viewport. Use only for real, verifiable values. */
export function CountUp({ value, format = (n) => Math.round(n).toLocaleString("en-US"), className, duration = 1.4 }: { value: number; format?: (n: number) => string; className?: string; duration?: number }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  // Server render shows the real value; the count starts from zero when it scrolls into view.
  const [display, setDisplay] = React.useState(() => format(value));
  const show = React.useEffectEvent((n: number) => setDisplay(format(n)));
  React.useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;
    let frame = 0;
    // "top 95%" of the screen, once; power3.out, as before.
    const io = new IntersectionObserver(
      ([e]) => {
        if (!e.isIntersecting && e.boundingClientRect.bottom >= 0) return;
        io.disconnect();
        const start = performance.now();
        const tick = (now: number) => {
          const t = Math.min(1, (now - start) / (duration * 1000));
          show(value * (1 - Math.pow(1 - t, 3)));
          if (t < 1) frame = requestAnimationFrame(tick);
        };
        show(0);
        frame = requestAnimationFrame(tick);
      },
      // Above the screen counts as seen too (a fast fling can skip over it between two frames).
      { rootMargin: "100000px 0px -5% 0px" },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [value, duration]);
  return (
    <span ref={ref} className={cn("tabular-nums", className)}>
      {display}
    </span>
  );
}

/** Moves an element at a different speed than the scroll (GSAP scrub). speed > 0 floats up. */
export function Parallax({ children, speed = 0.15, className }: { children: React.ReactNode; speed?: number; className?: string }) {
  const ref = React.useRef<HTMLDivElement>(null);
  useLazyGsap(
    ref,
    ({ gsap }, el) => {
      if (prefersReducedMotion()) return;
      gsap.fromTo(el, { yPercent: speed * 50 }, { yPercent: -speed * 50, ease: "none", scrollTrigger: { trigger: el, start: "top bottom", end: "bottom top", scrub: true } });
    },
    [speed],
  );
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}

/**
 * Big statement text whose words fill with ink as you scroll (GSAP scrub). Words listed in
 * `highlight` finish in the aurora gradient.
 */
export function ScrubText({ text, highlight = [], className }: { text: string; highlight?: string[]; className?: string }) {
  const ref = React.useRef<HTMLParagraphElement>(null);
  useLazyGsap(
    ref,
    ({ gsap, SplitText }, el) => {
      const split = SplitText.create(el, { type: "words", aria: "auto" });
      const marked = new Set(highlight.map((w) => w.toLowerCase().replace(/[^a-z]/g, "")));
      split.words.forEach((w) => {
        if (marked.has((w.textContent ?? "").toLowerCase().replace(/[^a-z]/g, ""))) w.classList.add("text-aurora");
      });
      if (prefersReducedMotion()) return;
      gsap.fromTo(
        split.words,
        { opacity: 0.14 },
        { opacity: 1, ease: "none", stagger: 0.12, scrollTrigger: { trigger: el, start: "top 82%", end: "bottom 42%", scrub: 0.6 } },
      );
    },
    [text],
  );
  return (
    <p ref={ref} className={className}>
      {text}
    </p>
  );
}

/**
 * Former drifting color fields. The flat design has no gradient backdrops, so this renders
 * nothing; it stays exported so existing call sites keep compiling.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function Aurora(_props: { className?: string; intensity?: number; colors?: string[] }) {
  return null;
}

/** Gently pulls its child toward the pointer (GSAP quickTo). For primary calls to action. */
export function Magnetic({ children, strength = 0.25, className }: { children: React.ReactNode; strength?: number; className?: string }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  useLazyGsap(
    ref,
    ({ gsap }, el) => {
      if (prefersReducedMotion() || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
      const xTo = gsap.quickTo(el, "x", { duration: 0.5, ease: "power3.out" });
      const yTo = gsap.quickTo(el, "y", { duration: 0.5, ease: "power3.out" });
      const move = (e: PointerEvent) => {
        const r = el.getBoundingClientRect();
        xTo((e.clientX - (r.left + r.width / 2)) * strength);
        yTo((e.clientY - (r.top + r.height / 2)) * strength);
      };
      const leave = () => {
        xTo(0);
        yTo(0);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerleave", leave);
      return () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerleave", leave);
      };
    },
    [strength],
  );
  return (
    <span ref={ref} className={cn("inline-flex", className)}>
      {children}
    </span>
  );
}

/** Infinite horizontal marquee. Pauses on hover; static when reduced motion is requested. */
export function Marquee({ children, className, duration = 40, reverse }: { children: React.ReactNode; className?: string; duration?: number; reverse?: boolean }) {
  return (
    <div className={cn("group relative flex overflow-hidden mask-fade-x", className)}>
      <div
        className="flex w-max shrink-0 animate-marquee group-hover:[animation-play-state:paused]"
        style={{ "--marquee-duration": `${duration}s`, animationDirection: reverse ? "reverse" : undefined } as React.CSSProperties}
      >
        <div className="flex gap-3 pr-3">{children}</div>
        <div className="flex gap-3 pr-3" aria-hidden>
          {children}
        </div>
      </div>
    </div>
  );
}

/** Subtle page-enter transition used by route templates. */
export function PageTransition({ children }: { children: React.ReactNode }) {
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, ease: EASE }}>
      {children}
    </motion.div>
  );
}

export { motion, AnimatePresence, LayoutGroup } from "framer-motion";
export { AURORA, loadGsap } from "./env";
