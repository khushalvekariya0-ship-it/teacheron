/*
 * Which main subject a sub-category belongs under: by the group of the long list it came from
 * (AREA_FOR, the default when adding from Admin → Subjects → Search list) and, more surely, by
 * words in its own name (areaByName). Admin → Subjects → "Fix misplaced" uses both to move topics
 * that landed in the wrong subject.
 */

/** Which main subject each group of the long list goes under by default (the admin can pick another). */
export const AREA_FOR: [RegExp, string][] = [
  [/raga|music|instrument/i, "music"],
  [/dance/i, "dance"],
  [/^law|legal/i, "law"],
  [/psycholog/i, "psychology"],
  [/comput|programming|tech courses/i, "computer-science"],
  [/engineer|aviation/i, "engineering"],
  [/medic|health/i, "health"],
  [/cooking|baking|cuisine/i, "cooking"],
  [/religion|spiritual|wellness/i, "spirituality"],
  [/software|tools/i, "software"],
  [/certific/i, "certifications"],
  [/sport|martial/i, "sports"],
  [/yoga|fitness/i, "fitness"],
  [/craft/i, "crafts"],
  [/school class|cbse|gseb|state board|international grade|^class/i, "school"],
  [/hobb|game|trade|outdoor/i, "hobbies"],
  [/\bart|design|photo|film/i, "arts"],
  [/language|english and literature/i, "languages"],
  [/^mathematics|maths/i, "math"],
  [/history|social|academic/i, "social-studies"],
  [/physics|chemistry|biology|earth|science|agricultur/i, "science"],
  [/commerce|business|career|economics|finance/i, "business"],
  [/exam|board|grade|degree|test/i, "test-prep"],
  [/education|assignment|more subjects/i, "learning-support"],
];

/** The main subject a list group goes under, if one rule matches. */
export const areaForGroup = (group: string): string | undefined => AREA_FOR.find(([re]) => re.test(group))?.[1];

/** Words that settle a topic's subject, whatever group it came from. Checked in order. */
const NAME_RULES: [RegExp, string][] = [
  [/\b(guitar|piano|violin|viola|cello|sitar|tabla|flute|ukulele|saxophone|trumpet|trombone|clarinet|harmonium|veena|mridangam|harp|drums?|drumming|bansuri|santoor|sarod|banjo|mandolin|accordion|oboe|bassoon|tuba|singing|vocals?|choir|raga|music|musical)\b/i, "music"],
  [/\b(dance|dancing|ballet|kathak|bharatanatyam|kuchipudi|odissi|salsa|tango|bachata|waltz|garba)\b/i, "dance"],
  [/\b(cooking|baking|cuisine|recipes?|pastry|cake decorating|bread making|barbecue)\b/i, "cooking"],
  [/\b(yoga|pilates|zumba|aerobics|calisthenics|bodybuilding|weight training)\b/i, "fitness"],
  [/\b(cricket|football|soccer|tennis|badminton|swimming|karate|taekwondo|judo|boxing|kung fu|basketball|volleyball|hockey|wrestling|kickboxing|jiu-jitsu|archery|fencing|golf|skating|athletics|squash)\b/i, "sports"],
];

/** Names these words appear in are about another field (the physics of sound, software for music…): left alone. */
const NOT_BY_NAME = /\b(physics|chemistry|mathematics?|theorem|equations?|programming|software|engineering|acoustics?|paint|cycling|model|performance)\b/i;

/** Where a topic's name says it belongs, if it says so clearly. */
export function areaByName(name: string): string | undefined {
  if (NOT_BY_NAME.test(name)) return undefined;
  return NAME_RULES.find(([re]) => re.test(name))?.[1];
}

/** Subjects close enough that a topic in one is not misplaced: a dance song stays in Music, yoga therapy in Health. */
export const CLOSE_AREAS: Record<string, string[]> = {
  dance: ["music"],
  music: ["dance"],
  fitness: ["health", "sports"],
  sports: ["fitness", "health"],
  cooking: [],
};
