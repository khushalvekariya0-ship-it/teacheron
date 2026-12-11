import type { Metadata } from "next";
import { NotFoundBody } from "@/components/layout/NotFoundBody";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false },
  alternates: { canonical: null },
};

/*
 * A tutor, subject, job, post or city that doesn't exist (notFound() in those pages): the 404 inside the
 * site's layout, whose navbar, <main> and footer it shares, so it has no <main> of its own.
 */
export default function SiteNotFound() {
  return (
    <div className="relative flex min-h-[70vh] flex-col overflow-hidden bg-page">
      <div className="pointer-events-none absolute inset-0 bg-line-grid mask-radial opacity-80" aria-hidden />
      <NotFoundBody />
    </div>
  );
}
