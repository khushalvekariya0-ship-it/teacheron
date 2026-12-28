"use client";

import * as React from "react";
import { Bug, CircleCheck, RefreshCw, RotateCcw } from "lucide-react";
import type { SiteError } from "@/lib/site-errors";
import { useNow, useViewerTimezone } from "@/lib/store/hooks";
import { formatDateTime, formatRelative, pluralize } from "@/lib/format";
import { PageHeader, PermissionGate } from "@/components/dashboard/Shell";
import { Button } from "@/components/ui/Button";
import { DataTable, type Column } from "@/components/ui/DataTable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/Disclosure";
import { Sheet, SheetContent } from "@/components/ui/Overlay";
import { PageSkeleton } from "@/components/ui/Skeleton";
import { EmptyState } from "@/components/ui/States";
import { toast } from "@/components/ui/Toast";
import { Facts, Mono, RowOpen, Section, StatusPill, useSticky, useUrlParam } from "./kit";

type Status = SiteError["status"];
const STATUS_META: Record<Status, { label: string; tone: "warning" | "success" }> = { open: { label: "Open", tone: "warning" }, fixed: { label: "Fixed", tone: "success" } };
const SOURCE_LABEL: Record<SiteError["source"], string> = { server: "Server", browser: "Browser" };

async function call(init?: RequestInit): Promise<SiteError[]> {
  const res = await fetch("/api/admin/errors", { cache: "no-store", credentials: "same-origin", ...init });
  const data = (await res.json().catch(() => null)) as { errors?: SiteError[]; error?: string } | null;
  if (!res.ok || !data?.errors) throw new Error(data?.error ?? "We couldn't load the errors. Please try again.");
  return data.errors;
}

export function ErrorsView() {
  return (
    <PermissionGate permission="settings.manage">
      <ErrorsInner />
    </PermissionGate>
  );
}

function ErrorsInner() {
  const [errors, setErrors] = React.useState<SiteError[] | null>(null);
  const [problem, setProblem] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const load = React.useCallback(
    () =>
      call().then(
        (list) => {
          setErrors(list);
          setProblem("");
        },
        (e: Error) => setProblem(e.message),
      ),
    [],
  );
  React.useEffect(() => void load(), [load]);

  const setStatus = async (e: SiteError, status: Status) => {
    setBusy(true);
    try {
      setErrors(await call({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: e.id, status }) }));
      toast.success(status === "fixed" ? "Marked as fixed" : "Moved back to open");
    } catch (err) {
      toast.error((err as Error).message);
    }
    setBusy(false);
  };

  if (!errors) {
    if (!problem) return <PageSkeleton />;
    return (
      <EmptyState
        icon={<Bug />}
        title="The errors didn't load"
        description={problem}
        action={
          <Button variant="secondary" onClick={() => void load()}>
            <RefreshCw /> Try again
          </Button>
        }
      />
    );
  }
  return <ErrorList errors={errors} busy={busy} setStatus={setStatus} reload={load} />;
}

function ErrorList({ errors, busy, setStatus, reload }: { errors: SiteError[]; busy: boolean; setStatus: (e: SiteError, status: Status) => Promise<void>; reload: () => Promise<void> }) {
  const now = useNow(60_000);
  const [openId, setOpenId] = useUrlParam("id");
  const [tab, setTab] = React.useState<Status>(() => errors.find((e) => e.id === openId)?.status ?? "open");
  const rows = errors.filter((e) => e.status === tab);

  const columns: Column<SiteError>[] = [
    {
      key: "message",
      header: "Error",
      sortValue: (e) => e.message,
      cell: (e) => (
        <RowOpen onOpen={() => setOpenId(e.id)} label={`Open ${e.message}`} className="block max-w-96 truncate">
          {e.message}
        </RowOpen>
      ),
    },
    { key: "where", header: "Where", sortValue: (e) => e.where, cell: (e) => <Mono>{e.where}</Mono> },
    { key: "source", header: "Side", sortValue: (e) => e.source, cell: (e) => SOURCE_LABEL[e.source] },
    { key: "count", header: "Times", sortValue: (e) => e.count, cell: (e) => <span className="tabular-nums">{e.count}</span> },
    { key: "last", header: "Last seen", sortValue: (e) => e.lastAt, cell: (e) => <span className="whitespace-nowrap tabular-nums">{formatRelative(e.lastAt, now)}</span> },
  ];

  return (
    <>
      <PageHeader
        title="Site errors"
        description="Unexpected errors on the server and in people's browsers. Personal details are removed. Errors not seen for 30 days disappear."
        actions={
          <Button variant="secondary" onClick={() => void reload()}>
            <RefreshCw /> Refresh
          </Button>
        }
      />
      <Tabs value={tab} onValueChange={(v) => setTab(v as Status)}>
        <TabsList aria-label="Filter by status">
          {(["open", "fixed"] as const).map((s) => (
            <TabsTrigger key={s} value={s} count={errors.filter((e) => e.status === s).length}>
              {STATUS_META[s].label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab}>
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(e) => e.id}
            onRowClick={(e) => setOpenId(e.id)}
            mobileTitle="message"
            pageSize={12}
            empty={<EmptyState icon={<Bug />} title={tab === "open" ? "No open errors" : "Nothing marked fixed"} description={tab === "open" ? "New errors appear here, and staff who manage settings get an alert." : "If an error you marked fixed happens again, it moves back to open."} />}
          />
        </TabsContent>
      </Tabs>
      <ErrorSheet error={errors.find((e) => e.id === openId) ?? null} busy={busy} setStatus={setStatus} onClose={() => setOpenId(null)} />
    </>
  );
}

function ErrorSheet({ error: current, busy, setStatus, onClose }: { error: SiteError | null; busy: boolean; setStatus: (e: SiteError, status: Status) => Promise<void>; onClose: () => void }) {
  const e = useSticky(current);
  const tz = useViewerTimezone();
  return (
    <Sheet open={!!current} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        title={e?.name ?? "Error"}
        description={e?.where}
        className="sm:w-[38rem]"
        footer={
          e ? (
            <Button variant="secondary" loading={busy} onClick={() => void setStatus(e, e.status === "open" ? "fixed" : "open")}>
              {e.status === "open" ? <CircleCheck /> : <RotateCcw />} {e.status === "open" ? "Mark fixed" : "Move back to open"}
            </Button>
          ) : undefined
        }
      >
        {e && (
          <div className="divide-y divide-line">
            <div className="px-5 py-5">
              <StatusPill tone={STATUS_META[e.status].tone}>{STATUS_META[e.status].label}</StatusPill>
              <p className="mt-2.5 break-words text-[14px] text-ink">{e.message}</p>
            </div>
            <Section title="Details">
              <Facts
                items={[
                  { label: "Side", value: SOURCE_LABEL[e.source] },
                  { label: "Happened", value: pluralize(e.count, "time") },
                  { label: "First seen", value: formatDateTime(e.firstAt, tz) },
                  { label: "Last seen", value: formatDateTime(e.lastAt, tz) },
                  ...(e.digest ? [{ label: "Reference", value: <Mono>{e.digest}</Mono> }] : []),
                ]}
              />
            </Section>
            {e.stack && (
              <Section title="For the developer">
                <pre className="max-h-96 overflow-auto rounded-lg border border-line bg-canvas px-4 py-3 text-[12px] leading-relaxed text-ink-2">{e.stack}</pre>
              </Section>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
