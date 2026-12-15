"use client";

import * as React from "react";
import { UserPlus } from "lucide-react";
import type { Child, Grade } from "@/lib/types";
import { GRADES } from "@/lib/data/catalog";
import { useApp } from "@/lib/store";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/Input";
import { toast } from "@/components/ui/Toast";

/**
 * Adds a child with just a name and a grade, right where one is needed (booking a lesson, posting a job), so
 * the parent doesn't lose what they were doing. The rest of the profile can be filled in later under Children.
 * Not a <form>: it sits inside other forms.
 */
export function QuickAddChild({ onAdded, onCancel }: { onAdded: (child: Child) => void; onCancel?: () => void }) {
  const saveChild = useApp((s) => s.saveChild);
  const [firstName, setFirstName] = React.useState("");
  const [grade, setGrade] = React.useState<Grade | "">("");
  const [tried, setTried] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const add = async () => {
    setTried(true);
    if (saving || !firstName.trim() || !grade) return;
    setSaving(true);
    setError(null);
    const r = await saveChild({ firstName: firstName.trim(), grade, learningGoals: [], subjects: [] });
    setSaving(false);
    if (!r.ok) return setError(r.error);
    toast.success(`${r.data.firstName} was added`);
    onAdded(r.data);
  };

  return (
    <div
      role="group"
      aria-label="Add your child"
      className="rounded-lg border border-line bg-canvas p-4"
      onKeyDown={(e) => {
        if (e.key !== "Enter" || (e.target as HTMLElement).tagName !== "INPUT") return;
        e.preventDefault();
        void add();
      }}
    >
      <p className="text-sm font-semibold text-ink">Add your child</p>
      <p className="mt-0.5 text-[13px] text-muted">Their lessons and progress are kept together. You can fill in the rest later.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="First name" required error={tried && !firstName.trim() ? "Enter your child's first name." : undefined}>
          <Input autoComplete="off" maxLength={60} value={firstName} onChange={(e) => setFirstName(e.target.value)} />
        </Field>
        <Field label="Grade" required error={tried && !grade ? "Choose a grade." : undefined}>
          <Select placeholder="Choose a grade" value={grade} onChange={(e) => setGrade(e.target.value as Grade)} options={GRADES.map((g) => ({ value: g.value, label: g.label }))} />
        </Field>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {error}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button type="button" size="sm" loading={saving} onClick={() => void add()}>
          <UserPlus /> Add child
        </Button>
        {onCancel && (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </div>
  );
}
