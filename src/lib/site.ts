export const SITE = {
  name: "TutorLink",
  legalName: "TutorLink, Inc.",
  tagline: "Find the Right Tutor. Learn With Confidence.",
  description:
    "Connect with qualified tutors for personalized online and in-person learning across the United States.",
  url: process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000",
  /** Shown after "your local emergency number", for members in any country. */
  emergencyNumbers: "112 in India and Europe, 999 in the UK, 911 in the US and Canada",
  supportEmail: "tutorsgetstarted@gmail.com",
  /** Default commission (Starter plan) on each booking, in basis points (1800 = 18%). Paid plans use their own rate; admin-configurable. */
  platformFeeBps: 1800,
  defaultTimezone: "America/New_York",
} as const;



