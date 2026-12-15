"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Bell, Check, CheckCheck, Info } from "lucide-react";
import type { AppNotification, NotificationPrefs, User } from "@/lib/types";
import { PageHeader } from "@/components/dashboard/Shell";
import { AnimatePresence, motion } from "@/components/motion";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Segmented, Switch } from "@/components/ui/Controls";
import { Select } from "@/components/ui/Input";
import { EmptyState } from "@/components/ui/States";
import { toast } from "@/components/ui/Toast";
import { DEFAULT_NOTIFICATION_PREFS, useApp } from "@/lib/store";
import { useNow, useSession } from "@/lib/store/hooks";
import { NOTIFICATION_CATEGORIES, NotificationRow } from "./notificationMeta";

type Group = keyof NotificationPrefs;

function groupsFor(role: User["role"]): { key: Group; label: string; description: string }[] {
  const tutor = role === "tutor";
  return [
    { key: "messages", label: "Messages", description: tutor ? "New messages from students and parents" : "New messages from tutors" },
    { key: "bookings", label: "Bookings", description: "Requests, confirmations, reschedules and cancellations" },
    { key: "reminders", label: "Lesson reminders", description: "Before each lesson starts" },
    { key: "payments", label: tutor ? "Payments & payouts" : "Payments & receipts", description: tutor ? "Payouts, plan charges and credit purchases" : "Charges, refunds and receipts" },
    { key: "jobs", label: tutor ? "Job alerts" : "Applications & tutor alerts", description: tutor ? "New jobs that match your saved searches, and application updates" : "When tutors apply to your requirements, and new tutors that match your saved searches" },
    { key: "progress", label: "Homework & progress", description: tutor ? "Homework submissions and review requests" : "Homework, progress notes and review requests" },
    { key: "marketing", label: "Tips & product news", description: "Occasional updates about new features" },
  ];
}

const PAGE = 20;

export function NotificationsView() {
  const me = useSession();
  if (!me) return null;
  return <Inner me={me} />;
}

function Inner({ me }: { me: User }) {
  const router = useRouter();
  const now = useNow(60_000);
  const all = useApp((s) => s.notifications);
  const markRead = useApp((s) => s.markNotificationRead);
  const markAll = useApp((s) => s.markAllNotificationsRead);
  const [show, setShow] = React.useState<"all" | "unread">("all");
  const [category, setCategory] = React.useState("all");
  const [limit, setLimit] = React.useState(PAGE);

  const mine = React.useMemo(() => all.filter((n) => n.userId === me.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [all, me.id]);
  const unread = mine.filter((n) => !n.read).length;
  const types = NOTIFICATION_CATEGORIES.find((c) => c.value === category)?.types;
  const filtered = mine.filter((n) => (show === "all" || !n.read) && (!types || types.includes(n.type)));
  const visible = filtered.slice(0, limit);

  const open = (n: AppNotification) => {
    markRead(n.id);
    if (n.href) router.push(n.href);
  };

  return (
    <div>
      <PageHeader
        title="Notifications"
        description="Updates about your lessons, messages and account, and how you'd like to receive them."
        actions={
          <Button
            variant="secondary"
            disabled={!unread}
            onClick={() => {
              markAll();
              toast.success("All notifications marked as read");
            }}
          >
            <CheckCheck /> Mark all as read
          </Button>
        }
      />

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <Segmented
              size="sm"
              label="Show"
              value={show}
              onChange={(v) => {
                setShow(v);
                setLimit(PAGE);
              }}
              options={[
                { value: "all", label: "All", count: mine.length },
                { value: "unread", label: "Unread", count: unread },
              ]}
            />
            <Select
              aria-label="Filter by type"
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setLimit(PAGE);
              }}
              options={[{ value: "all", label: "All types" }, ...NOTIFICATION_CATEGORIES.map((c) => ({ value: c.value, label: c.label }))]}
              size="sm" className="sm:w-60"
            />
          </div>

          {filtered.length === 0 ? (
            <EmptyState
              icon={show === "unread" ? <Check /> : <Bell />}
              title={show === "unread" ? "You're all caught up" : mine.length ? "Nothing of this type" : "No notifications yet"}
              description={
                show === "unread"
                  ? "There's nothing new since you last checked."
                  : mine.length
                    ? "Try another type, or show all notifications."
                    : "Messages, booking updates, homework and payments will show up here."
              }
              action={
                (show !== "all" || category !== "all") && mine.length ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setShow("all");
                      setCategory("all");
                    }}
                  >
                    Show everything
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              <ul className="divide-y divide-line">
                <AnimatePresence initial={false}>
                  {visible.map((n) => (
                    <motion.li key={n.id} layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2 }}>
                      <NotificationRow n={n} onOpen={open} now={now} />
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
              {filtered.length > limit && (
                <div className="border-t border-line p-3 text-center">
                  <Button variant="ghost" size="sm" onClick={() => setLimit((l) => l + PAGE)}>
                    Show {Math.min(PAGE, filtered.length - limit)} more
                  </Button>
                </div>
              )}
            </>
          )}
        </Card>

        <Preferences me={me} />
      </div>
    </div>
  );
}

function Preferences({ me }: { me: User }) {
  const stored = useApp((s) => s.notificationPrefs[me.id]);
  const setPref = useApp((s) => s.setNotificationPref);
  const prefs = stored ?? DEFAULT_NOTIFICATION_PREFS;
  const groups = groupsFor(me.role);
  const [saved, setSaved] = React.useState(0);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const change = async (group: Group, value: boolean) => {
    const res = await setPref(group, "email", value);
    if (!res.ok) return toast.error(res.error);
    setSaved((n) => n + 1);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaved(0), 1800);
  };

  React.useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  return (
    <Card className="xl:sticky xl:top-20">
      <CardHeader
        title="Email preferences"
        description="Every update appears on this page. Choose which ones are also emailed to you."
        action={
          <AnimatePresence>
            {saved > 0 && (
              <motion.span key="saved" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-success" role="status">
                <Check className="size-3.5" aria-hidden /> Saved
              </motion.span>
            )}
          </AnimatePresence>
        }
      />
      <ul className="mt-4 border-t border-line">
        {groups.map((g) => (
          <li key={g.key} className="flex items-center gap-4 border-b border-line px-5 py-3 last:border-0">
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-medium text-ink">{g.label}</span>
              <span className="block text-[12px] leading-snug text-muted">{g.description}</span>
            </span>
            <Switch size="sm" checked={prefs[g.key].email} onCheckedChange={(v) => void change(g.key, v)} aria-label={`${g.label} by email`} />
          </li>
        ))}
      </ul>
      <div className="space-y-2 border-t border-line px-5 py-4 text-[12.5px] leading-relaxed text-muted">
        <p className="flex items-start gap-2">
          <Info className="mt-0.5 size-3.5 shrink-0 text-subtle" aria-hidden />
          <span>Security alerts, such as password changes, are always sent by email.</span>
        </p>
      </div>
    </Card>
  );
}
