import type { Metadata } from "next";
import { SITE } from "@/lib/site";

type OpenGraph = NonNullable<Metadata["openGraph"]>;

/** The site's share picture, drawn by src/app/opengraph-image.tsx. */
export const SHARE_IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: `${SITE.name}: ${SITE.tagline}` };

/*
 * Open Graph for a page that needs more than its own title and description (an article's date, a profile).
 * A page that sets openGraph replaces the layout's whole object, share picture included, so the shared
 * fields are repeated here. Every page passes at least its url (og:url, the same as its canonical): Next.js
 * fills og:title and og:description from the page's own title and description.
 * A page whose folder draws its own picture (an opengraph-image file) passes ownImage: naming images here
 * would replace that picture.
 */
export function pageOpenGraph<T extends OpenGraph>(og: T, { ownImage = false }: { ownImage?: boolean } = {}) {
  return { type: "website" as const, siteName: SITE.name, locale: "en_US", ...(ownImage ? {} : { images: [SHARE_IMAGE] }), ...og };
}

/**
 * A page title short enough to show in full in search results (about 60 characters with the
 * " · TutorLink" suffix): cut at a word boundary, with an ellipsis.
 */
export function shortTitle(title: string, max = 48): string {
  if (title.length <= max) return title;
  const cut = title.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : title.slice(0, max)).replace(/[\s,;:—–-]+$/, "")}…`;
}

/* ─── Structured data (JSON-LD) ─── */

/** The organization, defined once on the home page and referred to by @id elsewhere. */
export const ORGANIZATION_ID = `${SITE.url}/#organization`;

/** The logo search engines show for the organization: src/app/apple-icon.png (180 × 180). */
export const LOGO = { "@type": "ImageObject", url: `${SITE.url}/apple-icon.png`, width: 180, height: 180 } as const;

/** A breadcrumb trail of real pages, from the top level down to this page. */
export function breadcrumbList(items: { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: `${SITE.url}${it.path}` })),
  };
}

/** JSON-LD for a <script type="application/ld+json">, with "<" escaped so text can't close the tag. */
export const jsonLdHtml = (data: unknown) => ({ __html: JSON.stringify(data).replace(/</g, "\\u003c") });
