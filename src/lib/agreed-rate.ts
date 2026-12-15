import type { Application, Requirement, Tutor } from "./types";
import { asCurrency } from "./money";

/**
 * The hourly rate a family pays this tutor. When they hired the tutor from a job post, it's the rate the tutor
 * offered there, for lessons in that job's subject (and for the child it was for); otherwise the tutor's
 * profile rate. An offer in a currency the tutor no longer uses doesn't count. The server prices lessons with
 * this, and the booking pages show it.
 */
export function agreedRateCents(
  data: { requirements: Requirement[]; applications: Application[] },
  userId: string | undefined,
  tutor: Pick<Tutor, "id" | "currency">,
  subject: string,
  childId?: string,
): number | null {
  if (!userId) return null;
  const jobs = new Map(data.requirements.filter((r) => r.ownerId === userId && r.subject === subject && (!r.childId || !childId || r.childId === childId)).map((r) => [r.id, r]));
  const hired = data.applications
    .filter((a) => a.tutorId === tutor.id && a.status === "hired" && jobs.has(a.requirementId) && asCurrency(a.currency) === asCurrency(tutor.currency))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return hired[0]?.proposedRateCents ?? null;
}
