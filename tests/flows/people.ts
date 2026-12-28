import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { expect, inject } from "vitest";
import type { AppNotification, Booking, Payment } from "@/lib/types";
import type { Site } from "./setup";

export const CRON_SECRET = "flow-test-cron-secret";
const WEBHOOK_SECRET = "whsec_flowtest";
export const PASSWORD = "a-long-test-password";

export type Result<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; error: string; code?: string };
export interface State {
  bookings: Booking[];
  payments: Payment[];
  notifications: AppNotification[];
  [key: string]: unknown;
}

let nextIp = 0;
const WORKER = Math.floor(Math.random() * 250);

/** One person's browser: keeps their sign-in cookie. Each has their own address, as real people do. */
export class Person {
  private cookies = new Map<string, string>();
  private ip = `10.${WORKER}.${Math.floor(++nextIp / 250)}.${nextIp % 250}`;
  email = `${randomUUID().slice(0, 8)}@example.com`;
  id = "";
  tutorId = "";
  state!: State;
  constructor(readonly site: Site) {}

  async fetch(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    const { json, ...rest } = init;
    const res = await fetch(`${this.site.url}${path}`, {
      redirect: "manual", ...rest,
      ...(json !== undefined ? { method: rest.method ?? "POST", body: JSON.stringify(json) } : {}),
      headers: { origin: this.site.url, "x-forwarded-for": this.ip, cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers as Record<string, string>) },
    });
    for (const c of res.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!;
      if (v) this.cookies.set(k, v);
      else this.cookies.delete(k);
    }
    return res;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- answers differ per address; each test checks what it reads
  async post(path: string, json: unknown): Promise<any> {
    const body = await (await this.fetch(path, { json })).json();
    if (body.state) this.state = body.state;
    return body;
  }

  /** Does something on the site, exactly as its pages do. */
  async act<T = Record<string, unknown>>(action: string, ...args: unknown[]): Promise<Result<T>> {
    return (await this.post("/api/actions", { action, args })).result;
  }

  /** The same, when it must work. */
  async must<T = Record<string, unknown>>(action: string, ...args: unknown[]): Promise<T> {
    const r = await this.act<T>(action, ...args);
    if (!r.ok) throw new Error(`${action}: ${r.error}`);
    return r.data;
  }

  async refresh(): Promise<State> {
    this.state = (await (await this.fetch("/api/state")).json()).state;
    return this.state;
  }

  booking = async (id: string) => (await this.refresh()).bookings.find((b) => b.id === id)!;
}

export const outside = async (path: string) => (await fetch(`${inject("outside")}${path}`)).json();
export async function mailTo(email: string, subject: RegExp): Promise<{ subject: string; text: string }> {
  for (let i = 0; i < 40; i++) {
    const list = (await outside(`/test/mails?to=${encodeURIComponent(email)}`)) as { subject: string; text: string }[];
    const found = list.filter((m) => subject.test(m.subject)).at(-1);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`No email ${subject} to that address`);
}

let mongo: MongoClient | null = null;
export async function database(site: Site): Promise<Db> {
  if (!/^teacheron_test_/.test(site.db)) throw new Error("Not a test database");
  mongo ??= await new MongoClient(inject("mongo")).connect();
  return mongo.db(site.db);
}

export async function signUp(site: Site, role: "student" | "parent" | "tutor", firstName: string, extra: Record<string, unknown> = {}): Promise<Person> {
  const p = new Person(site);
  const r = await p.post("/api/auth/sign-up", { role, firstName, lastName: "Tester", email: p.email, password: PASSWORD, country: "US", zip: "10001", timezone: "America/New_York", ...(role === "student" ? { ageBand: "18+", grade: "10" } : { adult: true }), ...extra });
  if (!r.ok) throw new Error(`sign-up: ${JSON.stringify(r)}`);
  if (r.verifyBy === "code") {
    const code = /\b(\d{6})\b/.exec((await mailTo(p.email, /./)).text)![1];
    const v = await p.post("/api/auth/verify-email", { email: p.email, code, password: PASSWORD });
    if (!v.ok) throw new Error(`verify-email: ${JSON.stringify(v)}`);
  }
  await signIn(p);
  return p;
}

export async function signIn(p: Person) {
  const r = await p.post("/api/auth/sign-in", { email: p.email, password: PASSWORD });
  expect(r).toMatchObject({ ok: true });
  p.id = (await (await database(p.site)).collection("users").findOne({ email: p.email }))!.id;
}

export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: "06:00", end: "22:00" }));

export async function newTutor(site: Site, firstName: string, extra: Record<string, unknown> = {}): Promise<Person> {
  const t = await signUp(site, "tutor", firstName, { experienceYears: 5 });
  await t.must("saveOnboarding", 5, { headline: "Patient algebra tutor", bio: "I have taught algebra for five years.", approach: "Small steps.", subjects: ["algebra"], levels: ["high"], hourlyRate: 40, modes: ["online"], country: "US", zip: "10001", city: "New York", state: "NY", experienceYears: 5, availability: EVERY_DAY, trialEnabled: true, trialPrice: 0, trialDuration: 30, ...extra });
  t.tutorId = (await t.must<{ id: string }>("submitOnboarding")).id;
  return t;
}

export async function newAdmin(site: Site): Promise<Person> {
  const a = await signUp(site, "student", "Ada");
  execFileSync(process.execPath, ["scripts/make-admin.mjs", a.email], { env: { ...process.env, MONGODB_URI: inject("mongo"), MONGODB_DB: site.db }, stdio: "pipe" });
  await a.refresh();
  return a;
}

/** 10:00 or later in New York, some days from now. */
export function at(days: number, hour = 10): string {
  const d = new Date(Date.now() + days * 86_400_000);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
  for (const offset of [4, 5]) {
    const t = new Date(`${day}T00:00:00.000Z`);
    t.setUTCHours(hour + offset);
    if (Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(t)) === hour) return t.toISOString();
  }
  throw new Error("No such hour");
}

export const lesson = (tutor: Person, startUtc: string, extra: Record<string, unknown> = {}) => ({ tutorId: tutor.tutorId, startUtc, durationMin: 60, type: "regular", mode: "online", subject: "algebra", payWith: "card", idempotencyKey: randomUUID(), ...extra });

/** Pays by card: opens the order, "enters the card" at the Stripe stand-in (or the test payment), and confirms. */
export async function pay(p: Person, kind: string, payload: unknown): Promise<{ result: Result<{ resultId: string }>; intent: string; orderId: string }> {
  const started = (await p.post("/api/pay/start", { kind, payload })).result;
  if (!started.ok) throw new Error(`pay/start: ${started.error}`);
  const orderId = started.data.orderId as string;
  const intent = orderId.startsWith("cs_") ? (await outside(`/test/pay/${orderId}`)).intent : "";
  return { result: (await p.post("/api/pay/finish", { orderId })).result, intent, orderId };
}

export async function book(p: Person, input: unknown): Promise<{ id: string; intent: string }> {
  const { result, intent } = await pay(p, "booking", input);
  if (!result.ok) throw new Error(`booking: ${result.error}`);
  return { id: result.data.resultId, intent };
}

export async function stripeEvent(site: Site, type: string, object: unknown, secret = WEBHOOK_SECRET): Promise<number> {
  const body = JSON.stringify({ type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return (await fetch(`${site.url}/api/pay/webhook`, { method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${v1}` } })).status;
}

/** Moves a lesson in time, as if the days had passed. */
export async function moveLesson(site: Site, id: string, startMs: number) {
  const bookings = (await database(site)).collection("bookings");
  const b = await bookings.findOne({ id });
  await bookings.updateOne({ id }, { $set: { start_utc: new Date(startMs).toISOString(), end_utc: new Date(startMs + b!.duration_min * 60_000).toISOString(), blocked_until: new Date(startMs + (b!.duration_min + 15) * 60_000).toISOString() } });
}

export async function runJobs(site: Site) {
  const res = await fetch(`${site.url}/api/cron`, { headers: { authorization: `Bearer ${CRON_SECRET}` } });
  expect(res.status).toBe(200);
}

export async function upload(p: Person, kind: string, name: string, type: string, bytes: Buffer): Promise<{ status: number; error?: string; path?: string }> {
  const ticket = await p.post("/api/uploads", { kind, name, type, size: bytes.length });
  if (!ticket.ok) return { status: 400, error: ticket.error };
  const res = await p.fetch(`/api/storage/upload?token=${encodeURIComponent(ticket.token)}`, { method: "PUT", body: new Uint8Array(bytes), headers: { "content-type": type } });
  return { status: res.status, ...(await res.json()) };
}
