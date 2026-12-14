"use client";

import * as React from "react";
import { CircleCheck, Mail, RefreshCw, RotateCcw } from "lucide-react";
import { useNow, useViewerTimezone } from "@/lib/store/hooks";
import { formatDateTime, pluralize } from "@/lib/format";
import { PageHeader, PermissionGate } from "@/components/dashboard/Shell";
import { CONTACT_ROLES, CONTACT_TOPICS, type ContactMessage, type ContactStatus } from "@/components/content/contact-schema";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { DataTable, type Column } from "@/components/ui/DataTable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/Disclosure";
import { Sheet, SheetContent } from "@/components/ui/Overlay";
import { PageSkeleton } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/States";
import { toast } from "@/components/ui/Toast";
import {
  ClearFilters, ExportButton, Facts, FilterSelect, Mono, RowOpen, SearchInput, Section, StatusPill, TextLink, Toolbar, formatAge, matches, useSticky, useUrlParam,
} from "./kit";

type Topic = ContactMessage["topic"];
type SetStatus = (m: ContactMessage, status: ContactStatus) => Promise<void>;

const STATUS_META: Record<ContactStatus, { label: string; tone: "warning" | "success" }> = {
  open: { label: "Waiting", tone: "warning" },
  answered: { label: "Answered", tone: "success" },
};
const TOPIC_LABEL = Object.fromEntries(CONTACT_TOPICS.map((t) => [t.value, t.label])) as Record<Topic, string>;
const ROLE_LABEL = Object.fromEntries(CONTACT_ROLES.map((r) => [r.value, r.label])) as Record<ContactMessage["role"], string>;
const TOPIC_OPTIONS: { value: "all" | Topic; label: string }[] = [{ value: "all", label: "Any topic" }, ...CONTACT_TOPICS];

/** The reply, started: subject with the reference, and their message quoted. */
const replyDraft = (m: ContactMessage) => ({
  subject: encodeURIComponent(`Re: ${TOPIC_LABEL[m.topic]} (${m.ticket})`),
  body: encodeURIComponent(`Hello ${m.name},\r\n\r\n\r\n\r\n> ${m.message.slice(0, 600).replace(/\r?\n/g, "\r\n> ")}`),
});
/** Gmail in a new tab. A mailto: link opens an empty browser window on computers with no email app set up. */
const gmailHref = (m: ContactMessage) => {
  const { subject, body } = replyDraft(m);
  return `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(m.email)}&su=${subject}&body=${body}`;
};
/** The staff member's own email app. */
const mailtoHref = (m: ContactMessage) => {
  const { subject, body } = replyDraft(m);
  return `mailto:${encodeURIComponent(m.email)}?subject=${subject}&body=${body}`;
};

async function call(init?: RequestInit): Promise<ContactMessage[]> {
  const res = await fetch("/api/admin/messages", { cache: "no-store", credentials: "same-origin", ...init });
  const data = (await res.json().catch(() => null)) as { messages?: ContactMessage[]; error?: string } | null;
  if (!res.ok || !data?.messages) throw new Error(data?.error ?? "We couldn't load the messages. Please try again.");
  return data.messages;
}

export function MessagesView() {
  return (
    <PermissionGate permission="reports.moderate">
      <MessagesInner />
    </PermissionGate>
  );
}

function MessagesInner() {
  const [messages, setMessages] = React.useState<ContactMessage[] | null>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  // A list asked for before a change must not undo it on screen.
  const changes = React.useRef(0);

  const load = React.useCallback(() => {
    const at = changes.current;
    return call().then(
      (list) => {
        if (at !== changes.current) return;
        setMessages(list);
        setError("");
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  // New messages appear while the page stays open.
  React.useEffect(() => {
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const timer = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [load]);

  const setStatus: SetStatus = async (m, status) => {
    setBusy(true);
    changes.current++;
    try {
      const list = await call({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: m.id, status }) });
      changes.current++;
      setMessages(list);
      toast.success(status === "answered" ? "Marked as answered" : "Moved back to waiting");
    } catch (e) {
      toast.error((e as Error).message);
    }
    setBusy(false);
  };

  if (!messages) {
    if (!error) return <PageSkeleton />;
    return (
      <EmptyState
        icon={<Mail />}
        title="The messages didn't load"
        description={error}
        action={
          <Button variant="secondary" onClick={() => void load()}>
            <RefreshCw /> Try again
          </Button>
        }
      />
    );
  }
  return <MessageList messages={messages} busy={busy} setStatus={setStatus} />;
}

function MessageList({ messages, busy, setStatus }: { messages: ContactMessage[]; busy: boolean; setStatus: SetStatus }) {
  const now = useNow(60_000);
  const [openId, setOpenId] = useUrlParam("id");
  const [tab, setTab] = React.useState<ContactStatus>(() => messages.find((m) => m.id === openId)?.status ?? "open");
  const [q, setQ] = React.useState("");
  const [topic, setTopic] = React.useState<"all" | Topic>("all");

  const searched = messages.filter((m) => (topic === "all" || m.topic === topic) && matches(q, m.ticket, m.name, m.email, m.message, TOPIC_LABEL[m.topic]));
  // Waiting: safety first, then the longest waiting. Answered: newest first.
  const rows = searched
    .filter((m) => m.status === tab)
    .sort((a, b) => (tab === "open" ? Number(b.topic === "safety") - Number(a.topic === "safety") || a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt)));
  const filtered = q.trim() !== "" || topic !== "all";
  const open = messages.find((m) => m.id === openId) ?? null;

  const columns: Column<ContactMessage>[] = [
    {
      key: "age",
      header: "Received",
      sortValue: (m) => m.createdAt,
      cell: (m) => (
        <RowOpen onOpen={() => setOpenId(m.id)} label={`Open message ${m.ticket} from ${m.name}`} className="whitespace-nowrap tabular-nums">
          {formatAge(now - new Date(m.createdAt).getTime())} ago
        </RowOpen>
      ),
    },
    {
      key: "name",
      header: "From",
      sortValue: (m) => m.name,
      cell: (m) => (
        <span className="block max-w-56">
          <span className="block truncate font-medium text-ink">{m.name}</span>
          <span className="block truncate text-[12.5px] font-normal text-muted">{m.email}</span>
        </span>
      ),
    },
    { key: "topic", header: "Topic", sortValue: (m) => TOPIC_LABEL[m.topic], cell: (m) => <TopicBadge topic={m.topic} /> },
    { key: "message", header: "Message", cell: (m) => <span className="block max-w-80 truncate">{m.message}</span> },
    { key: "status", header: "Status", cell: (m) => <StatusPill tone={STATUS_META[m.status].tone}>{STATUS_META[m.status].label}</StatusPill> },
  ];

  return (
    <>
      <PageHeader
        title="Messages"
        description="What people sent through the contact form. Reply by email, then mark the message answered."
        actions={
          <ExportButton
            filename="tutorlink-messages"
            headers={["Reference", "Received (UTC)", "Status", "Name", "Email", "They are", "Topic", "Message", "Answered (UTC)", "Answered by"]}
            rows={() => rows.map((m) => [m.ticket, m.createdAt, STATUS_META[m.status].label, m.name, m.email, ROLE_LABEL[m.role], TOPIC_LABEL[m.topic], m.message, m.handledAt ?? "", m.handledBy ?? ""])}
          />
        }
      />

      <Tabs value={tab} onValueChange={(v) => setTab(v as ContactStatus)}>
        <TabsList aria-label="Filter by status">
          {(["open", "answered"] as const).map((s) => (
            <TabsTrigger key={s} value={s} count={searched.filter((m) => m.status === s).length}>
              {STATUS_META[s].label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab}>
          <Toolbar summary={`${pluralize(rows.length, "message")}${rows.length > 1 ? (tab === "open" ? " · safety first, then oldest" : " · newest first") : ""}`}>
            <SearchInput value={q} onChange={setQ} placeholder="Search name, email or message…" label="Search messages" />
            <FilterSelect label="Topic" value={topic} onChange={setTopic} options={TOPIC_OPTIONS} />
            <ClearFilters
              active={filtered}
              onClear={() => {
                setQ("");
                setTopic("all");
              }}
            />
          </Toolbar>
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(m) => m.id}
            onRowClick={(m) => setOpenId(m.id)}
            mobileTitle="name"
            pageSize={12}
            empty={
              <EmptyState
                icon={<Mail />}
                title={filtered ? "No messages match these filters" : tab === "open" ? "Nothing is waiting" : "No answered messages yet"}
                description={filtered ? "Try another word or topic, or clear the filters." : tab === "open" ? "New messages from the contact form appear here." : "Messages you mark answered appear here."}
              />
            }
          />
        </TabsContent>
      </Tabs>

      <MessageSheet message={open} busy={busy} setStatus={setStatus} onClose={() => setOpenId(null)} />
    </>
  );
}

function TopicBadge({ topic }: { topic: Topic }) {
  return (
    <Badge size="sm" tone={topic === "safety" ? "danger" : "neutral"}>
      {TOPIC_LABEL[topic]}
    </Badge>
  );
}

function MessageSheet({ message: current, busy, setStatus, onClose }: { message: ContactMessage | null; busy: boolean; setStatus: SetStatus; onClose: () => void }) {
  const m = useSticky(current);
  const tz = useViewerTimezone();
  return (
    <Sheet open={!!current} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        title={m ? m.name : "Message"}
        description={m ? `${TOPIC_LABEL[m.topic]} · ${m.ticket}` : undefined}
        className="sm:w-[34rem]"
        footer={
          m ? (
            <div className="flex flex-wrap justify-end gap-2">
              {m.status === "open" ? (
                <Button variant="secondary" loading={busy} onClick={() => void setStatus(m, "answered")}>
                  <CircleCheck /> Mark answered
                </Button>
              ) : (
                <Button variant="secondary" loading={busy} onClick={() => void setStatus(m, "open")}>
                  <RotateCcw /> Move back to waiting
                </Button>
              )}
              <Button asChild>
                <a href={gmailHref(m)} target="_blank" rel="noopener noreferrer">
                  <Mail /> Reply in Gmail
                </a>
              </Button>
            </div>
          ) : undefined
        }
      >
        {m && (
          <div className="divide-y divide-line">
            <div className="px-5 py-5">
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusPill tone={STATUS_META[m.status].tone}>{STATUS_META[m.status].label}</StatusPill>
                <TopicBadge topic={m.topic} />
              </div>
              <p className="mt-2.5 text-[13px] text-muted">
                Received {formatDateTime(m.createdAt, tz)}
                {m.handledAt && ` · answered by ${m.handledBy}, ${formatDateTime(m.handledAt, tz)}`}
              </p>
            </div>
            <Section title="Message">
              <blockquote className="whitespace-pre-wrap break-words rounded-lg border border-line bg-canvas px-4 py-3 text-[14px] leading-relaxed text-ink">{m.message}</blockquote>
            </Section>
            <Section title="Sender">
              <Facts
                items={[
                  {
                    label: "Email",
                    value: (
                      <a href={mailtoHref(m)} title="Open in your email app" className="break-all underline underline-offset-2">
                        {m.email}
                      </a>
                    ),
                  },
                  { label: "They are", value: ROLE_LABEL[m.role] },
                  // The form takes any address: without a sign-in, it isn't proof of who wrote.
                  { label: "Account", value: m.userId ? <TextLink href={`/admin/users?id=${encodeURIComponent(m.userId)}`}>Open their account</TextLink> : "Not signed in: name and email not confirmed" },
                  { label: "Reference", value: <Mono>{m.ticket}</Mono> },
                  { label: "Copy in the support mailbox", value: m.emailed ? "Sent" : "Not sent" },
                ]}
              />
            </Section>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
