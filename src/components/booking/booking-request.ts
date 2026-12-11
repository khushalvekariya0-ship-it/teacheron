import type { BookingType, Tutor } from "@/lib/types";
import { sessionPrice } from "@/lib/format";

/*
 * What a tutor's profile needs from the booking flow before it opens. The flow itself (./BookingFlow.tsx,
 * ./BookingSteps.tsx) loads the first time it is opened.
 */

/** Errors from createBooking that mean the chosen time no longer works. */
export const SLOT_ERROR = /just booked|notice|days ahead|start times|valid time/i;

export interface BookingRequest {
  /** Increments every time a booking button is pressed, so the flow can reset or resume. */
  id: number;
  type: BookingType;
  /** A time already picked on the profile calendar: the drawer opens straight on "Confirm". */
  preset?: { startUtc: string; duration: number; subject: string };
}

export function lessonMinutes(tutor: Tutor, d: { type: BookingType; duration: number }): number {
  return d.type === "trial" ? tutor.trial.durationMin : d.duration;
}

export function lessonPrice(tutor: Tutor, d: { type: BookingType; duration: number }): number {
  return d.type === "trial" ? tutor.trial.priceCents : sessionPrice(tutor.hourlyRateCents, d.duration);
}
