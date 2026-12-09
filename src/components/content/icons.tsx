import * as React from "react";
import { BadgeCheck, Blocks, BookOpen, ChefHat, Flower2, Monitor, Scale, School, Scissors, Trophy, Users, Brain, BriefcaseBusiness, Calculator, Code, Cog, Dumbbell, FlaskConical, Footprints, Landmark, Languages, Music, Palette, PenLine, Puzzle, Stethoscope, Target, type LucideIcon } from "lucide-react";

/** Same category marks as the homepage subject grid. */
const CATEGORY_ICON: Record<string, LucideIcon> = {
  math: Calculator,
  science: FlaskConical,
  english: PenLine,
  "test-prep": Target,
  languages: Languages,
  "computer-science": Code,
  "social-studies": Landmark,
  arts: Palette,
  music: Music,
  dance: Footprints,
  fitness: Dumbbell,
  hobbies: Puzzle,
  "learning-support": Brain,
  business: BriefcaseBusiness,
  engineering: Cog,
  health: Stethoscope,
  "early-years": Blocks,
  school: School,
  law: Scale,
  psychology: Users,
  software: Monitor,
  certifications: BadgeCheck,
  sports: Trophy,
  cooking: ChefHat,
  crafts: Scissors,
  spirituality: Flower2,
};

export function CategoryIcon({ slug, className }: { slug: string; className?: string }) {
  return React.createElement(CATEGORY_ICON[slug] ?? BookOpen, { className, "aria-hidden": true });
}
