"use client";

import * as React from "react";
import { Send } from "lucide-react";
import { useApp } from "@/lib/store";
import { useSession } from "@/lib/store/hooks";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Input";
import { Dialog, DialogBody, DialogClose, DialogContent, DialogFooter } from "@/components/ui/Overlay";
import { toast } from "@/components/ui/Toast";

/** While a 13–17 student waits for a parent's approval: send the email again, or correct a mistyped address. */
export function ParentApprovalActions() {
  const me = useSession();
  const resend = useApp((s) => s.resendParentalConsent);
  const [sending, setSending] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [email, setEmail] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);

  const send = async (parentEmail?: string) => {
    setSending(true);
    const r = await resend(parentEmail);
    setSending(false);
    if (r.ok) toast.success("Approval email sent", { description: "Ask your parent or guardian to check their inbox." });
    return r;
  };
  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    // React sends this up to a form around the dialog too.
    e.stopPropagation();
    const value = email.trim();
    if (!/^\S+@\S+\.\S+$/.test(value)) return setError("Enter your parent or guardian's email.");
    if (value.toLowerCase() === me?.email.toLowerCase()) return setError("Use your parent or guardian's own email, not yours.");
    setError(null);
    const r = await send(value);
    if (!r.ok) return setError(r.error);
    setOpen(false);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        loading={sending && !open}
        onClick={async () => {
          const r = await send();
          if (!r.ok) toast.error(r.error);
        }}
      >
        Send the email again
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setEmail(me?.parentalConsent?.parentEmail ?? "");
          setError(null);
          setOpen(true);
        }}
      >
        Wrong email?
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="Correct your parent's email" description="We'll send the approval link to the new address. The link we sent before stops working.">
          <form onSubmit={change} noValidate>
            <DialogBody>
              <Field label="Parent or guardian's email" required error={error ?? undefined}>
                <Input type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} />
              </Field>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="secondary">Cancel</Button>
              </DialogClose>
              <Button type="submit" loading={sending}>
                <Send /> Send approval email
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
