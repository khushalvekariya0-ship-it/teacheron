"use client";

import * as React from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { BadgeCheck, CalendarClock, Check, GitCompareArrows, GraduationCap, Heart, Languages, MapPin, MessageSquare, Monitor, Pause, Play, Star, Users as UsersIcon, Zap } from "lucide-react";
import type { Tutor } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Avatar } from "@/components/ui/Avatar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Tooltip } from "@/components/ui/Overlay";
import { TopTutorBadge, VerifiedBadge } from "./Badges";
import { INTRO_SECONDS, IntroReel, OnlineNow, useOnlineNow } from "./TutorIntro";
import { useTutorActions } from "./useTutorActions";
import { subjectName, LEVEL_LABEL } from "@/lib/data/catalog";
import { formatDistance } from "@/lib/data/geo";
import { formatDateTime } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { useHydrated, useSlotBookings, useViewerTimezone } from "@/lib/store/hooks";
import { nextOpening } from "@/lib/time";

/**
 * The intro plays while the pointer rests on the card, and stops when it leaves.
 * A short delay keeps it from flashing as the pointer crosses a grid of cards.
 * On touch screens (no hover) the play button on the photo toggles it instead.
 */
function useIntroPlayback() {
  const [playing, setPlaying] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  React.useEffect(() => clear, []);
  return {
    playing,
    onPointerEnter(e: React.PointerEvent) {
      if (e.pointerType !== "mouse") return;
      clear();
      timer.current = setTimeout(() => setPlaying(true), 220);
    },
    onPointerLeave(e: React.PointerEvent) {
      if (e.pointerType !== "mouse") return;
      clear();
      setPlaying(false);
    },
    toggle() {
      clear();
      setPlaying((p) => !p);
    },
  };
}

function useNextOpening(tutor: Tutor) {
  const hydrated = useHydrated();
  const bookings = useSlotBookings();
  const tz = useViewerTimezone();
  return React.useMemo(() => (hydrated ? nextOpening(tutor, bookings, tz) : undefined), [hydrated, tutor, bookings, tz]);
}

function ModeLine({ tutor }: { tutor: Tutor }) {
  const online = tutor.modes.includes("online");
  const inPerson = tutor.modes.includes("in_person");
  return (
    <span className="inline-flex items-center gap-1.5">
      {online && !inPerson && <Monitor className="size-3.5" aria-hidden />}
      {online && inPerson ? "Online & in person" : online ? "Online only" : "In person only"}
    </span>
  );
}

export interface TutorCardProps {
  tutor: Tutor;
  layout?: "grid" | "row";
  /** Optional distance from the searched location, in miles. */
  distance?: number | null;
  /** How to write that distance (miles unless given). */
  distanceUnit?: "mi" | "km";
  /** Optional match content (concierge). */
  footer?: React.ReactNode;
  className?: string;
}

/** Memoized: a list re-rendering (a new search, a store refresh) skips the cards whose tutor did not change. */
export const TutorCard = React.memo(function TutorCard({ tutor, layout = "grid", distance, distanceUnit = "mi", footer, className }: TutorCardProps) {
  const actions = useTutorActions(tutor);
  const opening = useNextOpening(tutor);
  const tz = useViewerTimezone();
  const online = useOnlineNow(tutor);
  const intro = useIntroPlayback();
  const name = `${tutor.firstName} ${tutor.lastName}`;
  const instant = !tutor.rules.requiresApproval;

  const saveBtn = (
    <Tooltip content={actions.saved ? "Remove from favorites" : "Save to favorites"}>
      <button
        type="button"
        onClick={actions.toggleSave}
        aria-pressed={actions.saved}
        aria-label={actions.saved ? `Remove ${name} from favorites` : `Save ${name}`}
        className="grid size-10 place-items-center rounded-lg text-ink transition-colors hover:bg-canvas"
      >
        <motion.span key={String(actions.saved)} initial={{ scale: 0.6 }} animate={{ scale: 1 }} transition={{ type: "spring", bounce: 0.5, duration: 0.4 }}>
          <Heart className={cn("size-5", actions.saved && "fill-brand text-brand")} strokeWidth={2.2} />
        </motion.span>
      </button>
    </Tooltip>
  );

  const compareBtn = (
    <button
      type="button"
      onClick={actions.toggleCompare}
      aria-pressed={actions.comparing}
      disabled={actions.compareFull}
      title={actions.compareFull ? "You can compare up to 3 tutors" : undefined}
      className={cn(
        "inline-flex h-10 items-center gap-1.5 rounded-lg px-2.5 text-[13.5px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        actions.comparing ? "bg-ink text-on-ink" : "text-ink hover:bg-canvas",
      )}
    >
      {actions.comparing ? <Check className="size-4" /> : <GitCompareArrows className="size-4" />}
      {actions.comparing ? "Comparing" : "Compare"}
    </button>
  );

  const availability = (
    <span className="inline-flex items-center gap-1.5 text-[13.5px] text-ink-2">
      <CalendarClock className="size-4" aria-hidden />
      {opening === undefined ? <span className="skeleton inline-block h-3 w-28" /> : opening ? <>Next opening <span className="font-semibold text-ink">{formatDateTime(opening.startUtc, tz)}</span></> : "No openings in the next 2 weeks"}
    </span>
  );

  const reviews = `${tutor.reviewCount} ${tutor.reviewCount === 1 ? "review" : "reviews"}`;
  const rating = (
    <span className="inline-flex items-center gap-1 text-ink">
      <Star className="size-4 fill-star text-star" aria-hidden />
      {tutor.rating !== null ? (
        <>
          <span className="font-heading text-[19px] font-bold">{tutor.rating.toFixed(1)}</span>
          <span className="sr-only">out of 5</span>
        </>
      ) : (
        <span className="text-[14px] font-semibold">New</span>
      )}
    </span>
  );
  const price = (
    <>
      <p className="font-heading text-[19px] font-bold text-ink">{formatMoney(tutor.hourlyRateCents, tutor.currency)}</p>
      <p className="text-[12.5px] text-muted">per hour</p>
    </>
  );
  const bookBtn = (className?: string) =>
    tutor.trial.enabled ? (
      <Button variant="cta" onClick={actions.bookTrial} className={className}>
        Book trial lesson
      </Button>
    ) : (
      <Button variant="cta" onClick={actions.book} className={className}>
        Book lesson
      </Button>
    );

  if (layout === "row") {
    return (
      <article
        data-spotlight
        onPointerEnter={intro.onPointerEnter}
        onPointerLeave={intro.onPointerLeave}
        className={cn("card-focus group relative rounded-2xl border border-line bg-surface p-4 transition-colors duration-200 sm:p-5", className)}
      >
        <div className="flex gap-4 sm:gap-6">
          {/* The photo plays the tutor's intro while the row is hovered (from 640px, where it is large enough to read). */}
          <div className="relative shrink-0 self-start overflow-hidden rounded-xl">
            <Link href={`/tutors/${tutor.slug}`} className="block" tabIndex={-1} aria-hidden>
              <Avatar name={name} src={tutor.photoUrl} tone={tutor.tone} size="xl" square className="sm:hidden" />
              <Avatar name={name} src={tutor.photoUrl} tone={tutor.tone} size="3xl" square className="hidden sm:inline-flex" />
            </Link>
            <div className="hidden sm:block">
              <IntroReel tutor={tutor} playing={intro.playing} compact />
              <button
                type="button"
                onClick={intro.toggle}
                aria-pressed={intro.playing}
                aria-label={intro.playing ? `Stop ${tutor.firstName}'s intro` : `Play ${tutor.firstName}'s ${INTRO_SECONDS}-second intro`}
                className="absolute bottom-1.5 left-1.5 z-10 inline-flex h-7 items-center gap-1 rounded-full bg-night/75 pl-2 pr-2.5 text-[11.5px] font-semibold text-white backdrop-blur transition-colors hover:bg-night"
              >
                {intro.playing ? <Pause className="size-3 fill-current" aria-hidden /> : <Play className="size-3 fill-current" aria-hidden />}
                Intro
              </button>
            </div>
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="font-heading text-[20px] font-bold tracking-[-0.02em] text-ink sm:text-[22px]">
                <Link href={`/tutors/${tutor.slug}`} data-card-link className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-none">
                  {name}
                </Link>
              </h3>
              {tutor.verification.identity === "verified" && <BadgeCheck className="size-5 fill-brand text-surface" aria-label="Identity verified" />}
              {online && <OnlineNow />}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <TopTutorBadge tutor={tutor} size="sm" />
              <VerifiedBadge tutor={tutor} size="sm" />
              {instant && (
                <Badge tone="neutral" size="sm">
                  <Zap /> Instant booking
                </Badge>
              )}
            </div>
            <p className="mt-2.5 flex items-center gap-2 text-[15px] font-medium text-ink">
              <GraduationCap className="size-[18px] shrink-0" aria-hidden />
              <span className="line-clamp-1">{tutor.headline}</span>
            </p>
            <ul className="mt-1.5 space-y-1 text-[14px] text-ink-2">
              <li className="flex items-center gap-2">
                <UsersIcon className="size-4 shrink-0" aria-hidden /> {tutor.lessonsCompleted} lessons · {tutor.experienceYears} yrs experience
              </li>
              <li className="flex items-center gap-2">
                <MapPin className="size-4 shrink-0" aria-hidden />
                <span>
                  {tutor.city}, {tutor.state} · <ModeLine tutor={tutor} />
                  {distance != null && tutor.modes.includes("in_person") && <span className="text-muted"> · {formatDistance(distance, distanceUnit)}</span>}
                </span>
              </li>
              {tutor.languages.length > 0 && (
                <li className="flex items-center gap-2">
                  <Languages className="size-4 shrink-0" aria-hidden />
                  <span className="line-clamp-1">Speaks {tutor.languages.join(", ")}</span>
                </li>
              )}
            </ul>
            <p className="mt-3 hidden text-[14.5px] leading-relaxed text-ink-2 sm:line-clamp-2">{tutor.bio}</p>
            <div className="mt-3 hidden flex-wrap gap-1.5 sm:flex">
              {tutor.subjects.slice(0, 4).map((s) => (
                <Badge key={s} tone="neutral" size="sm">
                  {subjectName(s)}
                </Badge>
              ))}
              {tutor.levels.slice(0, 3).map((l) => (
                <Badge key={l} tone="outline" size="sm">
                  {LEVEL_LABEL[l]}
                </Badge>
              ))}
            </div>
          </div>

          {/* Desktop: rating, price and actions in a right-hand column */}
          <div className="relative z-10 hidden w-56 shrink-0 flex-col lg:flex">
            <div className="flex items-start justify-between">
              <div>
                {rating}
                <p className="text-[12.5px] text-muted">{reviews}</p>
              </div>
              <div className="text-right">{price}</div>
            </div>
            <div className="mt-auto space-y-2 pt-4">
              {bookBtn("w-full")}
              <Button variant="secondary" onClick={actions.contact} className="w-full">
                <MessageSquare /> Send message
              </Button>
            </div>
          </div>
        </div>

        {/* Phones and tablets: rating/price row, then full-width actions */}
        <div className="relative z-10 mt-4 flex items-center justify-between gap-3 lg:hidden">
          <div className="flex items-center gap-5">
            <div>
              {rating}
              <p className="text-[12px] text-muted">{reviews}</p>
            </div>
            <div>{price}</div>
          </div>
          {saveBtn}
        </div>
        <div className="relative z-10 mt-3 grid gap-2 sm:grid-cols-2 lg:hidden">
          {bookBtn("h-12")}
          <Button variant="secondary" onClick={actions.contact} className="h-12">
            <MessageSquare /> Send message
          </Button>
        </div>

        <div className="relative z-10 mt-4 flex flex-col gap-2 border-t border-line pt-3 sm:flex-row sm:items-center sm:justify-between">
          <span className="flex flex-col gap-0.5">
            {availability}
            {tutor.trial.enabled && (
              <span className="text-[13px] text-muted">
                {tutor.trial.priceCents === 0 ? "Free" : formatMoney(tutor.trial.priceCents, tutor.currency)} {tutor.trial.durationMin}-min trial
              </span>
            )}
          </span>
          <div className="flex items-center gap-1">
            <span className="hidden lg:inline-flex">{saveBtn}</span>
            {compareBtn}
          </div>
        </div>
        {footer && <div className="relative z-10 mt-4">{footer}</div>}
      </article>
    );
  }

  // Grid card: the photo turns into the tutor's 15-second intro while the card is hovered.
  return (
    <article
      data-spotlight
      onPointerEnter={intro.onPointerEnter}
      onPointerLeave={intro.onPointerLeave}
      className={cn("card-focus group relative flex h-full flex-col rounded-2xl border border-line bg-surface p-4 transition-[box-shadow,transform] duration-300 hover:-translate-y-0.5 hover:shadow-lg", className)}
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-xl">
        {tutor.photoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={tutor.photoUrl} alt={name} loading="lazy" className="size-full object-cover object-[center_28%]" />
        ) : (
          <Avatar name={name} tone={tutor.tone} size="3xl" square className="size-full [&>span]:!size-full [&>span]:!rounded-none" />
        )}
        <IntroReel tutor={tutor} playing={intro.playing} />
        {online && <OnlineNow className="absolute left-2 top-2 z-10 bg-surface/95 py-1 shadow-sm backdrop-blur" />}
        <div className="absolute right-1.5 top-1.5 z-10 rounded-lg bg-surface/90 backdrop-blur">{saveBtn}</div>
        <button
          type="button"
          onClick={intro.toggle}
          aria-pressed={intro.playing}
          aria-label={intro.playing ? `Stop ${tutor.firstName}'s intro` : `Play ${tutor.firstName}'s ${INTRO_SECONDS}-second intro`}
          className="absolute bottom-2 left-2 z-10 inline-flex h-8 items-center gap-1.5 rounded-full bg-night/75 pl-2.5 pr-3 text-[12px] font-semibold text-white backdrop-blur transition-colors hover:bg-night"
        >
          {intro.playing ? <Pause className="size-3.5 fill-current" aria-hidden /> : <Play className="size-3.5 fill-current" aria-hidden />}
          Intro · {INTRO_SECONDS}s
        </button>
      </div>
      <div className="mt-4 flex items-center gap-1.5">
        <h3 className="font-heading text-[18px] font-bold tracking-[-0.02em] text-ink">
          <Link href={`/tutors/${tutor.slug}`} data-card-link className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-none">
            {name}
          </Link>
        </h3>
        {tutor.verification.identity === "verified" && <BadgeCheck className="size-[18px] fill-brand text-surface" aria-label="Identity verified" />}
      </div>
      <TopTutorBadge tutor={tutor} size="sm" className="mt-1.5" />
      <p className="mt-1 line-clamp-2 text-[14px] leading-snug text-ink-2">{tutor.headline}</p>
      <p className="mt-2 flex items-center gap-1.5 text-[13px] font-medium text-ink-2">
        <GraduationCap className="size-3.5 shrink-0" aria-hidden /> {tutor.experienceYears} {tutor.experienceYears === 1 ? "year" : "years"} experience
      </p>
      <p className="mt-1 flex items-center gap-1.5 text-[13px] text-muted">
        <MapPin className="size-3.5 shrink-0" aria-hidden /> {tutor.city}, {tutor.state} · <ModeLine tutor={tutor} />
      </p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {tutor.subjects.slice(0, 3).map((s) => (
          <Badge key={s} tone="neutral" size="sm">
            {subjectName(s)}
          </Badge>
        ))}
      </div>
      <div className="mt-auto pt-4">
        <div className="flex items-end justify-between border-t border-line pt-3">
          <div className="flex items-center gap-5">
            <div>
              {rating}
              <p className="text-[12px] text-muted">{reviews}</p>
            </div>
            <div>{price}</div>
          </div>
          <div className="relative z-10">{compareBtn}</div>
        </div>
        {footer && <div className="relative z-10 mt-4">{footer}</div>}
      </div>
    </article>
  );
});
