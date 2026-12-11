"use client";

import * as React from "react";
import { MotionConfig, motion } from "framer-motion";
import { cn } from "@/lib/utils";

/*
 * Motion system
 *  - Scroll reveals (Reveal, Stagger, CountUp, WordReveal inView): content below the first screen is held
 *    back ([data-hold]) and one shared IntersectionObserver marks it [data-shown] when it scrolls into
 *    view; CSS animates it (globals.css). The first screen is never hidden, so it paints with the HTML.
 *    No animation library and no per-element scroll measuring, so pages hydrate and scroll lighter.
 *  - Headline words (WordReveal): CSS from the first paint, so headlines paint with the HTML.
 *  - Motion (framer-motion): component state (dialogs, menus, tabs, layout, presence).
 *  - Scrolling is the browser's own (see Scroll.tsx).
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
 * One observer per start line, shared by every reveal on the page. `amount` keeps the old meaning: the
 * element starts once its top is (amount × 40)% of the viewport above the bottom edge.
 */
const observers = new Map<number, IntersectionObserver>();
const nothing = () => {};

/**
 * Sorts one reveal: on the first screen it is left as it is, further down it is held back until it
 * scrolls into view. A page's first HTML is sorted by the head script (src/lib/theme-script.ts) when it
 * has been parsed, and marked [data-seen] or [data-hold]; this handles what appears later (a page opened
 * in the app). Run it from a layout effect, so an element that arrives on screen starts its entrance
 * before it is first painted.
 */
function revealWhenSeen(el: Element, amount: number): () => void {
  if (el.hasAttribute("data-shown") || el.hasAttribute("data-seen")) return nothing;
  if (!el.hasAttribute("data-hold")) {
    // The page is still loading: the head script sorts it once the HTML is in.
    if (document.readyState === "loading" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return nothing;
    // An .offscreen section below the screen holds it too, without laying out what the section skips.
    const section = el.closest(".offscreen");
    const below = (section && section.getBoundingClientRect().top >= window.innerHeight) || el.getBoundingClientRect().top >= window.innerHeight;
    if (!below) {
      el.setAttribute("data-shown", "");
      return nothing;
    }
    el.setAttribute("data-hold", "");
  }
  const inset = Math.round(Math.min(Math.max(amount, 0), 1) * 40);
  let io = observers.get(inset);
  if (!io) {
    io = new IntersectionObserver(
      (entries, self) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.removeAttribute("data-hold");
          e.target.setAttribute("data-shown", "");
          self.unobserve(e.target);
        }
      },
      { rootMargin: `0px 0px -${inset}% 0px` },
    );
    observers.set(inset, io);
  }
  const observer = io;
  observer.observe(el);
  return () => observer.unobserve(el);
}

/** A layout effect in the browser (it runs before the first paint); nothing on the server. */
const useClientLayoutEffect = typeof window === "undefined" ? React.useEffect : React.useLayoutEffect;

/** Fades and lifts content into view when it scrolls into the viewport. */
export function Reveal({
  children,
  delay = 0,
  y = 18,
  className,
  as = "div",
  amount = 0.25,
  style,
  ...rest
}: { children: React.ReactNode; delay?: number; y?: number; className?: string; as?: RevealTag; amount?: number } & Omit<React.HTMLAttributes<HTMLElement>, "children">) {
  const ref = React.useRef<HTMLElement>(null);
  useClientLayoutEffect(() => {
    const el = ref.current;
    return el ? revealWhenSeen(el, amount) : undefined;
  }, [amount]);
  const vars = { "--reveal-delay": `${delay}s`, "--reveal-y": `${y}px`, ...style } as React.CSSProperties;
  // The head script may mark the element before it hydrates ([data-seen], [data-hold]).
  return React.createElement(as, { ref, "data-reveal": "", suppressHydrationWarning: true, className, style: vars, ...rest }, children);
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
  const count = React.Children.count(children);
  useClientLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Each item waits its turn (writes only; nothing is measured).
    Array.from(el.children).forEach((item, i) => {
      if (item instanceof HTMLElement && item.hasAttribute("data-stagger-item")) item.style.setProperty("--reveal-delay", `${(i * stagger).toFixed(3)}s`);
    });
    return revealWhenSeen(el, amount);
    // Re-run when items come or go, so new ones get their turn too.
  }, [stagger, amount, count]);
  return React.createElement(as, { ref, "data-stagger": "", suppressHydrationWarning: true, className }, children);
}

export function StaggerItem({ children, className, as = "div" }: { children: React.ReactNode; className?: string; as?: "div" | "li" }) {
  return React.createElement(as, { "data-stagger-item": "", className }, children);
}

/**
 * Headline reveal: each word rises from behind its own mask, one after another. The words are in the
 * server HTML and the animation is CSS (globals.css, "Headline words"), so a page's headline is painted
 * with the HTML instead of after the scripts have loaded (it is usually the page's largest element).
 * `inView` waits until the headline scrolls into view. `gradient` gives every word the second headline
 * tone; `accent` the last N words. Headings get the plain text as their name for screen readers.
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
  const words = text.split(" ").filter(Boolean);
  // Always keep at least one word in ink, so a short title never turns fully grey.
  const n = Math.min(accent, Math.max(words.length - 1, 0));
  const main = words.slice(0, words.length - n);
  const tail = words.slice(words.length - n);

  useClientLayoutEffect(() => {
    const el = ref.current;
    if (!inView || !el) return;
    return revealWhenSeen(el, 0.3);
  }, [inView, text, n]);

  const word = (w: string, i: number, tone?: boolean) => (
    <span key={i} className="word-mask">
      <span className={cn("word-rise", tone && "text-aurora")} style={{ animationDelay: `${(delay + i * 0.045).toFixed(3)}s` }}>
        {w}
      </span>
    </span>
  );
  const spaced = (list: React.ReactNode[]) => list.flatMap((node, i) => (i ? [" ", node] : [node]));
  const content = (
    <>
      {spaced(main.map((w, i) => word(w, i, gradient)))}
      {n > 0 && main.length > 0 && " "}
      {n > 0 && <em className="accent text-aurora">{spaced(tail.map((w, i) => word(w, main.length + i, true)))}</em>}
    </>
  );
  const heading = as === "h1" || as === "h2" || as === "h3";
  // Keyed by text: new text starts its entrance afresh.
  return React.createElement(
    as,
    { key: `${text}|${n}`, ref, "data-words": inView ? "scroll" : "", suppressHydrationWarning: true, "aria-label": heading ? text : undefined, className: cn(className, gradient && "text-aurora") },
    content,
  );
}

/** Counts up to a number when it first enters the viewport. Use only for real, verifiable values. */
export function CountUp({ value, format = (n) => Math.round(n).toLocaleString("en-US"), className, duration = 1.4 }: { value: number; format?: (n: number) => string; className?: string; duration?: number }) {
  const ref = React.useRef<HTMLSpanElement>(null);
  // Server render (and reduced motion) shows the real value; the count runs from zero when it scrolls into view.
  const [frame, setFrame] = React.useState<number | null>(null);
  React.useEffect(() => {
    const el = ref.current;
    if (!el || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let raf = 0;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        const start = performance.now();
        const tick = (now: number) => {
          const t = Math.min(1, (now - start) / (duration * 1000));
          if (t >= 1) return setFrame(null);
          setFrame(value * (1 - Math.pow(1 - t, 3)));
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      },
      { rootMargin: "0px 0px -5% 0px" },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [value, duration]);
  return (
    <span ref={ref} className={cn("tabular-nums", className)}>
      {format(frame ?? value)}
    </span>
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
