"use client";

import { currencySymbol } from "@/lib/money";
import { useViewerCountry, useViewerCurrency } from "@/lib/store/hooks";
import * as React from "react";
import { Controller, useWatch, type Control, type FieldErrors } from "react-hook-form";
import { MapPin, Monitor, Shuffle, Users } from "lucide-react";
import { GRADES, LANGUAGES, LEARNING_SUPPORT, TIMES_OF_DAY } from "@/lib/data/catalog";
import { locationLabel, resolveLocation } from "@/lib/data/geo";
import { findPlace } from "@/lib/find-place";
import { Field, Input, Select } from "@/components/ui/Input";
import { ChipGroup, RadioCards } from "@/components/ui/Controls";
import { SubjectSelect, fieldDescribedBy } from "@/components/requirements/SubjectSelect";
import { DAY_ORDER, EXPERIENCE_OPTIONS, type TimeOfDay } from "@/components/jobs/jobUtils";
import { cn } from "@/lib/utils";
import type { AnswerKey, Answers, ModeChoice } from "./model";

export const ANSWER_LABEL: Record<AnswerKey, string> = {
  subject: "Subject",
  grade: "Grade",
  goal: "Main goal",
  budgetMax: "Budget",
  days: "Days",
  timesOfDay: "Time of day",
  mode: "Lesson format",
  zip: "City or postal code",
  minExperience: "Experience",
  language: "Language",
  support: "Learning needs",
};

/** Fieldset wrapper for chip groups and radio cards (a <label> can't point at a group). */
export function GroupField({ legend, hint, error, children, className, optional }: { legend: string; hint?: React.ReactNode; error?: string; children: React.ReactNode; className?: string; optional?: boolean }) {
  const id = React.useId();
  return (
    <fieldset className={cn("min-w-0 space-y-2", className)} aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}>
      <legend className="flex w-full items-baseline justify-between gap-2 text-sm font-medium text-ink">
        <span>{legend}</span>
        {optional && <span className="text-xs font-normal text-muted">Optional</span>}
      </legend>
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-[13px] text-muted">
          {hint}
        </p>
      ) : null}
    </fieldset>
  );
}

const DAY_OPTIONS = DAY_ORDER.map((d) => ({ value: d as string, label: d }));
const TIME_OPTIONS = TIMES_OF_DAY.map((t) => ({ value: t.value as TimeOfDay, label: <span>{t.label} <span className="font-normal opacity-70">{t.range}</span></span> }));
const SUPPORT_OPTIONS = LEARNING_SUPPORT.map((s) => ({ value: s, label: s }));

/** A city or postal code anywhere in the world: looked up when the person leaves the field. */
function PlaceInput({ id, value, onChange, onBlur, error, required, optional }: { id: string; value: string; onChange: (v: string) => void; onBlur: () => void; error?: string; required: boolean; optional: boolean }) {
  const country = useViewerCountry();
  const [looking, setLooking] = React.useState(false);
  const [problem, setProblem] = React.useState<string>();
  const typed = React.useRef(value);
  const point = value ? resolveLocation(value) : null;
  const lookUp = async () => {
    const text = value.trim();
    onBlur();
    if (!text || text.startsWith("@")) return;
    setLooking(true);
    const found = await findPlace(text, country);
    setLooking(false);
    if (typed.current.trim() !== text) return; // typed on in the meantime
    if ("location" in found) onChange(found.location);
    else setProblem(found.problem === "failed" ? "We couldn't look that up just now. Check your connection and try again." : "We couldn't find that place. Try a city name, e.g. “Ahmedabad” or “London”.");
  };
  const hint = looking ? "Finding that place…" : point ? `Near ${point.label}` : required ? "Required for in-person lessons." : "Used to check distance for in-person lessons.";
  return (
    <Field label={ANSWER_LABEL.zip} id={id} required={required} optional={optional} error={looking ? undefined : (problem ?? error)} hint={hint}>
      <Input
        id={id}
        value={locationLabel(value)}
        onChange={(e) => {
          typed.current = e.target.value;
          setProblem(undefined);
          onChange(e.target.value.slice(0, 120));
        }}
        onBlur={() => void lookUp()}
        autoComplete="postal-code"
        icon={<MapPin />}
        placeholder="Your city or postal code"
        className="max-w-72"
      />
    </Field>
  );
}

/** Renders one concierge answer as an editable control. */
export function AnswerField({ name, control, errors, idPrefix = "cg", compact }: { name: AnswerKey; control: Control<Answers>; errors: FieldErrors<Answers>; idPrefix?: string; compact?: boolean }) {
  const id = `${idPrefix}-${name}`;
  const viewerCurrency = useViewerCurrency();
  const mode = useWatch({ control, name: "mode" });
  const err = (errors[name] as { message?: string } | undefined)?.message;

  switch (name) {
    case "subject":
      return (
        <Field label={ANSWER_LABEL.subject} id={id} required error={err}>
          <Controller
            control={control}
            name="subject"
            render={({ field }) => <SubjectSelect id={id} ref={field.ref} name={field.name} value={field.value} onChange={field.onChange} onBlur={field.onBlur} invalid={!!err} aria-describedby={fieldDescribedBy(id, err)} aria-required />}
          />
        </Field>
      );
    case "grade":
      return (
        <Field label={ANSWER_LABEL.grade} id={id} optional={!compact}>
          <Controller
            control={control}
            name="grade"
            render={({ field }) => <Select id={id} {...field} placeholder="Any grade" options={GRADES.map((g) => ({ value: g.value, label: g.label }))} />}
          />
        </Field>
      );
    case "goal":
      return (
        <Field label={ANSWER_LABEL.goal} id={id} optional hint="Not scored — carried over if you post a requirement." error={err}>
          <Controller control={control} name="goal" render={({ field }) => <Input id={id} {...field} maxLength={300} placeholder="e.g. Catch up on fractions before winter break" />} />
        </Field>
      );
    case "budgetMax": {
      const hint = "Your maximum hourly rate. Leave blank if you're flexible.";
      const currency = viewerCurrency;
      return (
        <Field label={ANSWER_LABEL.budgetMax} id={id} optional={!compact} error={err} hint={hint}>
          <Controller
            control={control}
            name="budgetMax"
            render={({ field }) => (
              <Input
                id={id}
                {...field}
                onChange={(e) => field.onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
                inputMode="numeric"
                prefixText={currencySymbol(currency)}
                suffix={<span className="pr-1 text-[13px]">/hr</span>}
                placeholder="70"
                className="max-w-48"
              />
            )}
          />
        </Field>
      );
    }
    case "days":
      return (
        <GroupField legend={ANSWER_LABEL.days} optional={!compact} hint="Pick every day that could work.">
          <Controller control={control} name="days" render={({ field }) => <ChipGroup label="Preferred days" value={field.value} onChange={field.onChange} options={DAY_OPTIONS} size="sm" />} />
        </GroupField>
      );
    case "timesOfDay":
      return (
        <GroupField legend={ANSWER_LABEL.timesOfDay} optional={!compact}>
          <Controller control={control} name="timesOfDay" render={({ field }) => <ChipGroup label="Preferred times of day" value={field.value} onChange={field.onChange} options={TIME_OPTIONS} size="sm" />} />
        </GroupField>
      );
    case "mode":
      return (
        <GroupField legend={ANSWER_LABEL.mode} optional={!compact} hint={mode ? undefined : "No preference — we'll consider both."}>
          <Controller
            control={control}
            name="mode"
            render={({ field }) => (
              <RadioCards<Exclude<ModeChoice, "">>
                name="concierge-mode"
                value={field.value || undefined}
                onValueChange={field.onChange}
                columns={3}
                options={[
                  { value: "online", label: "Online", description: "Video lessons", icon: <Monitor /> },
                  { value: "in_person", label: "In person", description: "Meet locally", icon: <Users /> },
                  { value: "either", label: "Either", description: "Whatever fits best", icon: <Shuffle /> },
                ]}
              />
            )}
          />
        </GroupField>
      );
    case "zip":
      return (
        <Controller
          control={control}
          name="zip"
          render={({ field }) => (
            <PlaceInput id={id} value={field.value} onChange={field.onChange} onBlur={field.onBlur} error={err} required={mode === "in_person"} optional={mode !== "in_person" && !compact} />
          )}
        />
      );
    case "minExperience":
      return (
        <Field label="Minimum experience" id={id} optional={!compact}>
          <Controller control={control} name="minExperience" render={({ field }) => <Select id={id} {...field} options={EXPERIENCE_OPTIONS} />} />
        </Field>
      );
    case "language":
      return (
        <Field label="Tutor speaks" id={id} optional={!compact} hint="Only languages other than English are scored.">
          <Controller control={control} name="language" render={({ field }) => <Select id={id} {...field} placeholder="No preference" searchable searchLabel="Search languages" options={LANGUAGES.map((l) => ({ value: l, label: l }))} />} />
        </Field>
      );
    case "support":
      return (
        <GroupField legend="Learning needs" optional={!compact} hint="Tutors with listed experience score higher.">
          <Controller control={control} name="support" render={({ field }) => <ChipGroup label="Learning needs" value={field.value} onChange={field.onChange} options={SUPPORT_OPTIONS} size="sm" />} />
        </GroupField>
      );
  }
}
