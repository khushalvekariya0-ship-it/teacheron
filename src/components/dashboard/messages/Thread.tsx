"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Ban, BookOpen, CalendarPlus, Clock, Ellipsis, FileText, Flag, LockOpen, ShieldAlert, ShieldCheck, UserRound } from "lucide-react";
import type { Message } from "@/lib/types";
import { useApp } from "@/lib/store";
import { useSession } from "@/lib/store/hooks";
import { formatDateTime, formatTime } from "@/lib/format";
import { dateKey } from "@/lib/time";
import { cn } from "@/lib/utils";
import { AnimatePresence, EASE, motion } from "@/components/motion";
import { Avatar } from "@/components/ui/Avatar";
import { Button } from "@/components/ui/Button";
import { Field, Select, Textarea } from "@/components/ui/Input";
import {
  ConfirmDialog, Dialog, DialogBody, DialogClose, DialogContent, DialogFooter, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/Overlay";
import { toast } from "@/components/ui/Toast";
import { addDays, fmtKey } from "@/components/dashboard/calendar/model";
import { Composer } from "./Composer";
import { formatSize, type ConversationView } from "./shared";
import { FileLink } from "@/components/domain/FileLink";

const RUN_GAP_MS = 10 * 60_000;

export function Thread({ view, now, tz, onBack }: { view: ConversationView; now: number; tz: string; onBack: () => void }) {
  const me = useSession();
  const router = useRouter();
  const markRead = useApp((s) => s.markConversationRead);
  const toggleBlock = useApp((s) => s.toggleBlock);
  const { c, messages, selfId } = view;
  const [blockOpen, setBlockOpen] = React.useState(false);
  const [reportOpen, setReportOpen] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const atBottom = React.useRef(true);

  // Opening a thread (and new incoming messages while it's open) marks them read.
  React.useEffect(() => {
    if (view.unread > 0) void markRead(c.id);
  }, [c.id, view.unread, markRead]);

  // While a conversation is open, ask every few seconds whether it changed, and load everything only then.
  React.useEffect(() => {
    let asking = false;
    const check = async () => {
      if (asking || document.visibilityState !== "visible") return;
      asking = true;
      try {
        const res = await fetch(`/api/chat?id=${encodeURIComponent(c.id)}`, { cache: "no-store", credentials: "same-origin" });
        const now = (await res.json().catch(() => null)) as { lastId?: string | null; lastRead?: boolean; blockedBy?: string | null } | null;
        const s = useApp.getState();
        const shown = s.messages.filter((m) => m.conversationId === c.id).at(-1);
        const blockedBy = s.conversations.find((x) => x.id === c.id)?.blockedBy ?? null;
        if (!res.ok || !now || now.lastId !== (shown?.id ?? null) || now.lastRead !== !!shown?.readAt || now.blockedBy !== blockedBy) await s.refresh();
      } catch {
        /* offline: try again next time */
      } finally {
        asking = false;
      }
    };
    const timer = window.setInterval(() => void check(), 5_000);
    return () => window.clearInterval(timer);
  }, [c.id]);

  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const last = messages[messages.length - 1];
  const lastMine = last?.senderId === selfId;
  React.useEffect(() => {
    const el = scrollRef.current;
    if (el && (atBottom.current || lastMine)) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [last?.id, lastMine]);

  const groups = React.useMemo(() => {
    const out: { day: string; items: Message[] }[] = [];
    for (const m of messages) {
      const day = dateKey(new Date(m.createdAt), tz);
      const g = out[out.length - 1];
      if (g && g.day === day) g.items.push(m);
      else out.push({ day, items: [m] });
    }
    return out;
  }, [messages, tz]);

  if (!me) return null;
  const today = dateKey(new Date(now), tz);
  const yesterday = addDays(today, -1);
  const dayLabel = (d: string) => (d === today ? "Today" : d === yesterday ? "Yesterday" : fmtKey(d, { weekday: "long", month: "short", day: "numeric", ...(d.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}) }));
  const myLast = [...messages].reverse().find((m) => m.senderId === selfId);
  // A parent's own account, or a student aged 13 to 17 with theirs (whose parent has no account here).
  const familyIsParent = (view.isTutorView ? view.user?.role : me.role) === "parent";
  const blockedByMe = c.blockedBy === selfId;
  const tutorSlug = view.tutor?.slug;
  const context = [view.subjectLabel, view.childName && `for ${view.childName}`].filter(Boolean).join(" · ");
  const restricted = me.chatModeration?.restrictedUntil;
  const pausedUntil = restricted && new Date(restricted).getTime() > now ? restricted : null;

  const onSent = () => {
    atBottom.current = true;
  };

  const unblock = async () => {
    const res = await toggleBlock(c.id);
    if (!res.ok) return void toast.error(res.error);
    toast.success(`${view.counterpart} unblocked`);
  };

  const links = view.isTutorView
    ? [{ href: `/dashboard/bookings?q=${encodeURIComponent(view.user?.firstName ?? "")}`, label: "Bookings", icon: BookOpen }]
    : tutorSlug
      ? [
          { href: `/tutors/${tutorSlug}`, label: "View profile", icon: UserRound },
          { href: `/tutors/${tutorSlug}?book=regular`, label: "Book a lesson", icon: CalendarPlus, primary: true },
        ]
      : [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header */}
      <header className="flex items-center gap-2.5 border-b border-line px-2 py-2.5 sm:px-4">
        <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back to conversations" className="md:hidden">
          <ArrowLeft />
        </Button>
        <Avatar name={view.counterpartFull} src={view.photoUrl} tone={view.tone} size="md" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold tracking-tight text-ink">{view.counterpart}</h2>
          <p className="truncate text-[12.5px] text-muted">{context || (view.isTutorView ? "Student" : "Tutor")}</p>
        </div>
        <div className="hidden items-center gap-2 lg:flex">
          {links.map((l) => (
            <Button key={l.href} asChild size="sm" variant={"primary" in l && l.primary ? "primary" : "secondary"}>
              <Link href={l.href}>
                <l.icon /> {l.label}
              </Link>
            </Button>
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Conversation options">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {links.map((l) => (
              <DropdownMenuItem key={l.href} className="lg:hidden" onSelect={() => router.push(l.href)}>
                <l.icon /> {l.label}
              </DropdownMenuItem>
            ))}
            {links.length > 0 && <DropdownMenuSeparator className="lg:hidden" />}
            {!c.blockedBy && (
              <DropdownMenuItem onSelect={() => setBlockOpen(true)}>
                <Ban /> Block {view.counterpart}
              </DropdownMenuItem>
            )}
            {blockedByMe && (
              <DropdownMenuItem onSelect={unblock}>
                <Ban /> Unblock {view.counterpart}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem tone="danger" disabled={!messages.length} onSelect={() => setReportOpen(true)}>
              <Flag /> Report conversation
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {/* Safeguards */}
      {c.involvesMinor && (
        <div role="note" className="flex items-start gap-2.5 border-b border-line bg-canvas px-4 py-2.5 text-[12.5px] leading-snug text-ink-2">
          <ShieldCheck className="mt-px size-4 shrink-0 text-ink" aria-hidden />
          {familyIsParent ? (
            <p>This conversation is about a student under 18 and is in the parent&apos;s account. Trust &amp; Safety may review it if it&apos;s reported.</p>
          ) : (
            <p>This student is under 18 and has a parent&apos;s approval to use TutorLink. Messages are between the student and the tutor: the parent isn&apos;t sent a copy. Keep everything on TutorLink; Trust &amp; Safety may review the conversation if it&apos;s reported.</p>
          )}
        </div>
      )}
      {c.reported && (
        <div role="note" className="flex items-center gap-2 border-b border-line bg-canvas px-4 py-2 text-[12.5px] text-muted">
          <Flag className="size-3.5 shrink-0" aria-hidden /> This conversation was reported and is queued for Trust &amp; Safety review.
        </div>
      )}

      {/* Messages */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
        }}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain bg-surface px-3 pb-4 sm:px-5"
        role="log"
        aria-live="polite"
        aria-label={`Conversation with ${view.counterpart}`}
      >
        {messages.length === 0 && (
          <div className="mx-auto mt-10 max-w-xs text-center">
            <p className="text-sm font-medium text-ink">Start the conversation</p>
            <p className="mt-1 text-[13px] text-muted">
              {view.isTutorView ? "Say hello and share how you'd approach the first lesson." : `Introduce ${view.childName ?? "yourself"} and what you'd like help with. ${view.tutor?.firstName ?? "The tutor"} will reply here.`}
            </p>
          </div>
        )}
        {groups.map((g) => (
          <section key={g.day} aria-label={dayLabel(g.day)}>
            <div className="sticky top-0 z-10 flex justify-center pb-2 pt-3">
              <span className="rounded-full border border-line bg-surface px-3 py-0.5 text-[11.5px] font-semibold text-ink-2">{dayLabel(g.day)}</span>
            </div>
            <ul className="space-y-1.5">
              <AnimatePresence initial={false}>
                {g.items.map((m, i) => {
                  const mine = m.senderId === selfId;
                  const next = g.items[i + 1];
                  const endOfRun = !next || next.senderId !== m.senderId || new Date(next.createdAt).getTime() - new Date(m.createdAt).getTime() > RUN_GAP_MS;
                  const isMyLast = myLast?.id === m.id;
                  return (
                    <motion.li
                      key={m.id}
                      layout="position"
                      initial={{ opacity: 0, y: 10, scale: 0.98 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      transition={{ duration: 0.32, ease: EASE }}
                      className={cn("flex flex-col", mine ? "items-end" : "items-start", endOfRun && "pb-2")}
                    >
                      <span className="sr-only">{mine ? "You" : view.counterpart}, {formatTime(m.createdAt, tz)}:</span>
                      <div
                        className={cn(
                          "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-[14.5px] leading-relaxed sm:max-w-[70%]",
                          mine ? "bg-brand-gradient text-on-brand" : "bg-canvas text-ink",
                          endOfRun && (mine ? "rounded-br-md" : "rounded-bl-md"),
                        )}
                      >
                        {m.body}
                        {m.attachment && (
                          <span className={cn("flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12.5px]", m.body && "mt-2", mine ? "border-white/25 bg-white/10 text-white" : "border-line bg-canvas text-ink-2")}>
                            <FileText className="size-4 shrink-0 opacity-80" aria-hidden />
                            <FileLink path={m.attachment.path} className="min-w-0 truncate font-medium">{m.attachment.name}</FileLink>
                            <span className="shrink-0 opacity-70">{formatSize(m.attachment.sizeKb)}</span>
                          </span>
                        )}
                      </div>
                      {m.moderation === "contact_info_masked" && (
                        <p className="mt-1 flex items-center gap-1 px-1 text-[11.5px] text-muted">
                          <ShieldCheck className="size-3 shrink-0" aria-hidden /> Contact details were hidden to keep everyone safe
                        </p>
                      )}
                      {(endOfRun || isMyLast) && (
                        <p className="mt-1 px-1 text-[11px] tabular-nums text-muted" aria-hidden={!isMyLast}>
                          {formatTime(m.createdAt, tz)}
                          {isMyLast && <span className="font-medium"> · {m.readAt ? `Seen ${formatTime(m.readAt, tz)}` : "Sent"}</span>}
                        </p>
                      )}
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
          </section>
        ))}
      </div>

      {/* Composer, paused or blocked state */}
      {pausedUntil ? (
        <PausedNotice until={pausedUntil} tz={tz} />
      ) : c.blockedBy ? (
        <div className="flex flex-col items-center gap-2 border-t border-line bg-canvas px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 text-center text-[13px] text-muted sm:flex-row sm:justify-center">
          <Ban className="size-4 shrink-0" aria-hidden />
          {blockedByMe ? (
            <>
              <span>You blocked this person: no messages, new lessons or job applications between you.</span>
              <Button size="sm" variant="secondary" onClick={unblock}>Unblock</Button>
            </>
          ) : (
            <span>You can&apos;t reply to this conversation.</span>
          )}
        </div>
      ) : (
        <Composer conversationId={c.id} recipient={view.counterpart} onSent={onSent} />
      )}

      <ConfirmDialog
        open={blockOpen}
        onOpenChange={setBlockOpen}
        title={`Block ${view.counterpart}?`}
        description="Until you unblock, neither of you can send messages, and they can't book lessons with you or apply to your jobs. Existing messages stay visible. Lessons already booked stay as they are: cancel them on the lesson page if you don't want them."
        confirmLabel="Block"
        tone="danger"
        onConfirm={async () => {
          const res = await toggleBlock(c.id);
          if (!res.ok) return void toast.error(res.error);
          setBlockOpen(false);
          toast.success(`${view.counterpart} blocked`, { description: "You can unblock from the conversation menu at any time." });
        }}
      />
      <ReportDialog open={reportOpen} onOpenChange={setReportOpen} view={view} />
    </div>
  );
}

/** Shown instead of the message box while messaging is paused, with a way to ask Trust & Safety to unlock it. */
function PausedNotice({ until, tz }: { until: string; tz: string }) {
  const me = useSession();
  const ask = useApp((s) => s.requestChatUnlock);
  const [open, setOpen] = React.useState(false);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const cm = me?.chatModeration;
  const asked = cm?.unlockRequestedAt;
  const declined = cm?.unlockDeclinedAt;

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const res = await ask(note.trim());
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setOpen(false);
    setNote("");
    toast.success("Request sent", { description: "Our team will review it. You'll get a notification with the answer." });
  };

  return (
    <div role="status" className="flex flex-col gap-3 border-t border-line bg-canvas px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 text-[13px] leading-snug text-ink-2 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
        <p>
          <span className="font-semibold text-ink">Messaging is paused until {formatDateTime(until, tz)}.</span>{" "}
          {cm?.restrictedBy === "system"
            ? "Several messages included contact details. Keep conversations and payments on TutorLink."
            : `${cm?.restrictionReason ? `Reason: ${cm.restrictionReason}. ` : ""}`}
          {asked && <span className="mt-1 block text-muted">You asked to unlock it on {formatDateTime(asked, tz)}. Our team will review it soon.</span>}
          {declined && <span className="mt-1 block text-muted">Our team reviewed your request and kept the pause. You can message again after {formatDateTime(until, tz)}.</span>}
        </p>
      </div>
      {declined ? null : asked ? (
        <Button size="sm" variant="secondary" disabled className="shrink-0 self-start sm:self-auto">
          <Clock /> Request sent
        </Button>
      ) : (
        <Button size="sm" variant="secondary" onClick={() => { setError(undefined); setOpen(true); }} className="shrink-0 self-start sm:self-auto">
          <LockOpen /> Ask to unlock
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="Ask to unlock messaging" description="Our Trust & Safety team will look at your request and reply with a notification.">
          <form onSubmit={send} noValidate>
            <DialogBody className="space-y-3">
              <Field label="Anything we should know?" optional hint="For example, if a message was about a lesson time and not a phone number." error={error}>
                <Textarea value={note} onChange={(e) => { setNote(e.target.value); setError(undefined); }} rows={4} maxLength={500} showCount autoFocus />
              </Field>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild><Button variant="secondary">Cancel</Button></DialogClose>
              <Button type="submit" loading={busy}><LockOpen /> Send request</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const REPORT_REASONS = [
  "Inappropriate or offensive messages",
  "Asking to pay or talk outside TutorLink",
  "Spam or scam",
  "Harassment or threats",
  "Safety concern involving a minor",
  "Something else",
];

function ReportDialog({ open, onOpenChange, view }: { open: boolean; onOpenChange: (o: boolean) => void; view: ConversationView }) {
  const report = useApp((s) => s.report);
  const [reason, setReason] = React.useState("");
  const [details, setDetails] = React.useState("");
  const [error, setError] = React.useState<string>();
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setReason("");
      setDetails("");
      setError(undefined);
    }
  };
  const target = [...view.messages].reverse().find((m) => m.senderId !== view.selfId) ?? view.last;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason) return setError("Choose a reason.");
    if (!target) return setError("There are no messages to report yet.");
    const res = await report({ targetType: "message", targetId: target.id, reason, details: details.trim() });
    if (!res.ok) return setError(res.error);
    toast.success("Report sent", { description: "Trust & Safety will review this conversation. You can also block this person." });
    close(false);
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent title="Report conversation" description={`Tell us what's wrong. ${view.counterpart} won't be told who reported them.`}>
        <form onSubmit={submit} noValidate>
          <DialogBody className="space-y-4">
            <Field label="Reason" required error={error}>
              <Select value={reason} onChange={(e) => { setReason(e.target.value); setError(undefined); }} placeholder="Choose a reason" options={REPORT_REASONS.map((r) => ({ value: r, label: r }))} />
            </Field>
            <Field label="Details" optional hint="What happened? Our team can see the messages in this conversation.">
              <Textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={4} maxLength={1000} showCount />
            </Field>
            {view.c.involvesMinor && (
              <p className="flex items-start gap-2 rounded-lg border border-line bg-canvas px-3 py-2.5 text-[12.5px] text-ink-2">
                <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-ink" aria-hidden /> If a child is in immediate danger, contact local emergency services first.
              </p>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild><Button variant="secondary">Cancel</Button></DialogClose>
            <Button type="submit" variant="danger"><Flag /> Send report</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
