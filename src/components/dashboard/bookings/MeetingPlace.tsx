"use client";

import * as React from "react";
import { MapPin, Pencil } from "lucide-react";
import type { Booking } from "@/lib/types";
import { useApp } from "@/lib/store";
import { MEETING_PLACE_MAX, canSetMeetingPlace, meetingPlaceOf } from "@/lib/booking";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Input";
import { toast } from "@/components/ui/Toast";

/**
 * Where an in-person lesson happens. The tutor or the family writes it here; only the two of them (and our
 * support team) see it, and the other side is told when it changes.
 */
export function MeetingPlace({ booking: b, otherLabel, now }: { booking: Booking; otherLabel: string; now: number }) {
  const save = useApp((s) => s.setMeetingPlace);
  const place = meetingPlaceOf(b);
  const editable = canSetMeetingPlace(b, now);
  const [editing, setEditing] = React.useState(false);
  const [value, setValue] = React.useState("");
  const [error, setError] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const open = editing || (!place && editable);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (value.trim().length < 3) return setError("Write where you'll meet, for example the library's name and street.");
    setSaving(true);
    const res = await save(b.id, value);
    setSaving(false);
    if (!res.ok) return setError(res.error);
    setEditing(false);
    toast.success("Meeting place saved", { description: `${otherLabel} can see it on this page.` });
  };

  return (
    <div className="text-sm text-ink" data-meeting-place="">
      <div className="flex items-start gap-2">
        <MapPin className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium">Meeting place</p>
          <p className="break-words text-muted">{place ?? (editable ? `Not set yet. You or ${otherLabel} can write it here. Only the two of you see it.` : "No meeting place was added.")}</p>
        </div>
        {place && editable && !editing && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setValue(place);
              setError(undefined);
              setEditing(true);
            }}
          >
            <Pencil /> Change
          </Button>
        )}
      </div>
      {open && (
        <form onSubmit={submit} noValidate className="mt-3 space-y-2.5">
          <Field label="Where will you meet?" error={error} hint="A public place such as a library is best for the first lessons.">
            <Input
              value={value}
              maxLength={MEETING_PLACE_MAX}
              autoComplete="off"
              placeholder="e.g. City Library, study room 2, Main Street"
              onChange={(e) => {
                setValue(e.target.value);
                setError(undefined);
              }}
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="sm" loading={saving}>
              Save place
            </Button>
            {editing && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
