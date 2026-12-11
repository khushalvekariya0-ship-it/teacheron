"use client";

import * as React from "react";
import { Check, Copy, Link2 } from "lucide-react";

/*
 * In its own file so the lesson page can show it without loading the whole live classroom (LiveKit, the
 * whiteboard, QR scanning) that ./LiveClassroom.tsx brings.
 */

/** Host: turn the guest link on, copy it, or make a new one (the old one stops working). */
export function GuestLinkBox({ bookingId }: { bookingId: string }) {
  const [link, setLink] = React.useState<string | null | undefined>(undefined);
  const [busy, setBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    void fetch(`/api/classroom/info?id=${encodeURIComponent(bookingId)}`)
      .then((r) => r.json())
      .then((d: { guestLink?: string | null }) => !cancelled && setLink(d.guestLink ?? null))
      .catch(() => !cancelled && setLink(null));
    return () => {
      cancelled = true;
    };
  }, [bookingId]);

  const set = async (enabled: boolean, rotate = false) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/classroom/guest-link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bookingId, enabled, rotate }) });
      const d = (await res.json().catch(() => ({}))) as { guestLink?: string | null; error?: string };
      if (!res.ok) setError(d.error ?? "Couldn't change the guest link.");
      else setLink(d.guestLink ?? null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 border border-line p-3">
      <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted">
        <Link2 className="size-3.5" aria-hidden /> Guest link
      </p>
      <p className="mt-1 text-[12px] leading-snug text-muted">For someone without an account (for example another parent). They wait until you admit them, and only during this lesson.</p>
      {link === undefined ? (
        <p className="mt-2 text-xs text-muted">Loading…</p>
      ) : link ? (
        <>
          <code className="mt-2 block truncate bg-night px-2 py-1 font-mono text-[11px] text-ink-2" title={link}>
            {link}
          </code>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(link);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
              className="flex items-center gap-1 bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand"
            >
              {copied ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />} {copied ? "Copied" : "Copy"}
            </button>
            <button type="button" disabled={busy} onClick={() => void set(true, true)} className="border border-line-strong px-2.5 py-1 text-xs font-semibold hover:bg-sunken">
              New link
            </button>
            <button type="button" disabled={busy} onClick={() => void set(false)} className="px-2.5 py-1 text-xs font-semibold text-muted hover:text-ink">
              Turn off
            </button>
          </div>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => void set(true)} className="mt-2 border border-line-strong px-2.5 py-1 text-xs font-semibold hover:bg-sunken">
          Turn on the guest link
        </button>
      )}
      {error && <p className="mt-2 text-xs text-danger">{error}</p>}
    </div>
  );
}
