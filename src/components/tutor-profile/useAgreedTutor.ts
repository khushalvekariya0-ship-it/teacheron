import * as React from "react";
import type { Tutor } from "@/lib/types";
import { agreedRateCents } from "@/lib/agreed-rate";
import { useApp } from "@/lib/store";
import { useSession } from "@/lib/store/hooks";

/** The tutor with the hourly rate this family pays: the one agreed when they hired them from a job, if any. */
export function useAgreedTutor(tutor: Tutor, subject: string, childId?: string): Tutor {
  const me = useSession();
  const requirements = useApp((s) => s.requirements);
  const applications = useApp((s) => s.applications);
  return React.useMemo(() => {
    const rate = agreedRateCents({ requirements, applications }, me?.id, tutor, subject, childId || undefined);
    return rate === null || rate === tutor.hourlyRateCents ? tutor : { ...tutor, hourlyRateCents: rate };
  }, [tutor, subject, childId, requirements, applications, me?.id]);
}
