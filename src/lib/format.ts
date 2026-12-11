/** Formatting helpers. Money is always integer cents; dates are UTC ISO strings rendered in a time zone. */

/*
 * Intl formatters are slow to build (a phone spends milliseconds on each), and these helpers run on every
 * render of every card that shows a date or a price. So each distinct formatter is built once, on first use.
 */
const formats = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat>();
function cached<F extends Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat>(key: string, make: () => F): F {
  let f = formats.get(key) as F | undefined;
  if (!f) formats.set(key, (f = make()));
  return f;
}
const dateFormat = (opts: Intl.DateTimeFormatOptions, tz: string | undefined, key = JSON.stringify(opts)) =>
  cached(`d|${tz ?? ""}|${key}`, () => new Intl.DateTimeFormat("en-US", { ...opts, timeZone: tz }));

const DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
const DATE_TIME: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
const WEEKDAY_DATE: Intl.DateTimeFormatOptions = { weekday: "long", month: "long", day: "numeric" };

/** $95 for whole dollars, $95.50 otherwise. Integer math only — no float accumulation. */
export function formatCents(cents: number, opts: { exact?: boolean } = {}): string {
  const whole = cents % 100 === 0 && !opts.exact;
  return cached(whole ? "usd0" : "usd2", () =>
    new Intl.NumberFormat("en-US", whole ? { style: "currency", currency: "USD", maximumFractionDigits: 0 } : { style: "currency", currency: "USD", minimumFractionDigits: 2 }),
  ).format(cents / 100);
}

/**
 * 1,234: a count in page text. Always en-US, like the page itself, so the server and every visitor's browser
 * print the same digits; a different locale would make the page's first render mismatch and be redone.
 */
export function formatCount(n: number): string {
  return cached("count", () => new Intl.NumberFormat("en-US")).format(n);
}

/** Basis-point share of an amount, rounded half-up to the cent. */
export function applyBps(cents: number, bps: number): number {
  return Math.round((cents * bps) / 10_000);
}

export function percentOf(cents: number, percent: number): number {
  return Math.round((cents * percent) / 100);
}

/** Price of a session of `minutes` at an hourly rate, rounded to the cent. */
export function sessionPrice(hourlyCents: number, minutes: number): number {
  return Math.round((hourlyCents * minutes) / 60);
}

export function formatDate(iso: string, tz?: string, opts?: Intl.DateTimeFormatOptions): string {
  return (opts ? dateFormat(opts, tz) : dateFormat(DATE, tz, "date")).format(new Date(iso));
}

export function formatTime(iso: string, tz?: string): string {
  return dateFormat(TIME, tz, "time").format(new Date(iso));
}

export function formatDateTime(iso: string, tz?: string): string {
  return dateFormat(DATE_TIME, tz, "datetime").format(new Date(iso));
}

export function formatWeekdayDate(iso: string, tz?: string): string {
  return dateFormat(WEEKDAY_DATE, tz, "weekday").format(new Date(iso));
}

export function tzAbbrev(tz: string, at: Date = new Date()): string {
  return dateFormat({ timeZoneName: "short" }, tz, "zone").formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? tz;
}

export function formatRelative(iso: string, now: number = Date.now()): string {
  const rtf = cached("relative", () => new Intl.RelativeTimeFormat("en-US", { numeric: "auto" }));
  const diff = new Date(iso).getTime() - now;
  const abs = Math.abs(diff);
  const min = 60_000, hr = 60 * min, day = 24 * hr;
  if (abs < min) return "just now";
  if (abs < hr) return rtf.format(Math.round(diff / min), "minute");
  if (abs < day) return rtf.format(Math.round(diff / hr), "hour");
  if (abs < 7 * day) return rtf.format(Math.round(diff / day), "day");
  return formatDate(iso);
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

/** "(555) 010-1234" from any 10-digit US number. */
export function formatUsPhone(input: string): string {
  const d = input.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "").slice(0, 10);
  if (d.length < 4) return d;
  if (d.length < 7) return `(${d.slice(0, 3)}) ${d.slice(3)}`;
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

export function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
