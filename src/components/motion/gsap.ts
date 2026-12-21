"use client";

import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";
import { useGSAP } from "@gsap/react";

/*
 * GSAP runs the scroll-driven layer of the site (reveals, split text, parallax, scrubbed color,
 * pinned sequences); Motion (framer-motion) handles component state animations; Lenis smooths
 * the scroll and feeds ScrollTrigger. Plugins are registered once, client-side.
 */
if (typeof window !== "undefined") {
  gsap.registerPlugin(ScrollTrigger, SplitText, useGSAP);
  gsap.defaults({ ease: "expo.out", duration: 0.9 });
}

export { gsap, ScrollTrigger, SplitText, useGSAP };

export { prefersReducedMotion, AURORA } from "./env";
