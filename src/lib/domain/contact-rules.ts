/* Kept apart from the large module that applies these rules (./contact.ts): the browser's store sets them from
   every state answer, while only the pages that check messages, files or speech load ./contact.ts. */

/**
 * Rules staff can change (Admin → Chat safety → Settings). They're the same for everyone, so they're kept
 * here once (the server sets them from the database, the browser from the page data).
 */
export interface ContactRules {
  /** Typed text is checked (messages, homework, notes, names). Speech has its own switch (in the class). */
  chat: boolean;
  /** "strict": any mention of WhatsApp, Instagram … in a message counts. "normal": only next to a handle or number, or in a request. */
  sensitivity: "normal" | "strict";
  /** Catch requests to talk, meet or pay outside TutorLink in messages and speech. */
  requests: boolean;
  /** Extra phrases that count as such a request (any language), and phrases that never count. */
  block: string[];
  allow: string[];
  /** How far back one person's short messages are read together for a number sent in pieces (minutes). */
  splitWindowMinutes: number;
}
const cleanPhrase = (p: string) => p.toLowerCase().replace(/\s+/g, " ").trim();
let RULES: ContactRules = { chat: true, sensitivity: "normal", requests: true, block: [], allow: [], splitWindowMinutes: 30 };
export function setContactRules(rules: Partial<ContactRules>) {
  RULES = {
    chat: rules.chat ?? RULES.chat,
    sensitivity: rules.sensitivity === "strict" ? "strict" : rules.sensitivity === "normal" ? "normal" : RULES.sensitivity,
    requests: rules.requests ?? RULES.requests,
    block: (rules.block ?? RULES.block).map(cleanPhrase).filter((p) => p.length >= 3),
    allow: (rules.allow ?? RULES.allow).map(cleanPhrase).filter((p) => p.length >= 3),
    splitWindowMinutes: Math.min(240, Math.max(5, Math.round(rules.splitWindowMinutes ?? RULES.splitWindowMinutes))),
  };
}
export const contactRules = (): ContactRules => RULES;
