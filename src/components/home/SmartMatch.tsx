"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { LoadGuard } from "@/components/ui/LoadGuard";
import { useCatalog } from "@/lib/store/hooks";

/** Eight quick picks from the live catalog: popular subjects first, then others; every subject is one tap away in the list below them. */
export function useQuizSubjects() {
  const { subjects } = useCatalog();
  return React.useMemo(() => [...subjects.filter((s) => s.popular), ...subjects.filter((s) => !s.popular)].slice(0, 8), [subjects]);
}

/*
 * The quiz (its matcher, menus and cards, ./SmartMatchQuiz.tsx) loads the first time it opens rather than
 * with every page: the mobile tab bar offers it everywhere.
 */
const QuizDialog = dynamic(() => import("./SmartMatchQuiz").then((m) => m.SmartMatchQuiz), { ssr: false });

/** Smart Match: two questions, then the three tutors who fit best. */
export function SmartMatchQuiz(props: { open: boolean; onOpenChange: (open: boolean) => void; initialSubject?: string }) {
  // Mounted from the first open on, so it can animate closed.
  const [wanted, setWanted] = React.useState(false);
  if (props.open && !wanted) setWanted(true);
  return wanted ? (
    <LoadGuard open={props.open} onFail={() => props.onOpenChange(false)} title="Couldn't open Smart Match.">
      <QuizDialog {...props} />
    </LoadGuard>
  ) : null;
}
