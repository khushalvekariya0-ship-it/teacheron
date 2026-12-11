/*
 * The public address used in canonical links, the sitemap, robots.txt and structured data:
 * NEXT_PUBLIC_SITE_URL, or on Vercel the project's production domain when that isn't set, so a
 * deployment never tells search engines its pages live at http://localhost. No trailing slash.
 * (Password-reset and sign-in links use NEXT_PUBLIC_SITE_URL only: see src/server/env.ts.)
 */
const vercelHost = process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL;
const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL || (vercelHost ? `https://${vercelHost}` : "http://localhost:3000")).replace(/\/+$/, "");

export const SITE = {
  name: "TutorLink",
  legalName: "TutorLink, Inc.",
  tagline: "Find the Right Tutor. Learn With Confidence.",
  description:
    "Connect with qualified tutors for personalized online and in-person learning across the United States.",
  url: siteUrl,
  supportEmail: "support@tutorlink.example",
  /** Default commission (Starter plan) on each booking, in basis points (1800 = 18%). Paid plans use their own rate; admin-configurable. */
  platformFeeBps: 1800,
  defaultTimezone: "America/New_York",
} as const;



