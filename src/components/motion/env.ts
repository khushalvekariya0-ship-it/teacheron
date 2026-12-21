/*
 * Motion helpers that don't need GSAP, so importing them doesn't put GSAP in every page's scripts.
 * GSAP itself (./gsap) is loaded only by the few effects that use it, when they appear.
 */

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Light aurora palette shared by GSAP backgrounds and the 3D hero. */
export const AURORA = {
  sky: "#38bdf8",
  indigo: "#818cf8",
  violet: "#a78bfa",
  teal: "#5eead4",
  pink: "#f9a8d4",
  peach: "#fdba74",
} as const;

type GsapModule = typeof import("./gsap");
let loaded: GsapModule | null = null;
let loading: Promise<GsapModule> | null = null;

/** Loads GSAP (with ScrollTrigger and SplitText registered) the first time something asks for it. */
export function loadGsap(): Promise<GsapModule> {
  loading ??= import("./gsap").then((m) => (loaded = m));
  return loading;
}

/** GSAP if it has been loaded already (for refreshes that only matter when it's in use). */
export function gsapIfLoaded(): GsapModule | null {
  return loaded;
}
