"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

/**
 * A link for long lists (every city, say). A normal link loads its page as soon as it's on screen, and
 * scrolling past fifty of them meant fifty loads in the middle of the scroll. This one loads its page
 * when a pointer, finger or the keyboard reaches it, which is still before the click lands.
 */
export function IntentLink({ href, ...props }: Omit<React.ComponentProps<typeof Link>, "href" | "prefetch"> & { href: string }) {
  const router = useRouter();
  const ready = () => router.prefetch(href);
  return <Link {...props} href={href} prefetch={false} onPointerEnter={ready} onTouchStart={ready} onFocus={ready} />;
}
