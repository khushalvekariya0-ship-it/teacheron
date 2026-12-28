import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import type { TestProject } from "vitest/node";

/*
 * Starts the built site twice, each with its own new, empty database and its own upload folder:
 *   stripe  card payments through a stand-in for Stripe, and emails caught by a stand-in for Resend
 *   demo    test payments, no emails
 * Nothing leaves this computer, and the everyday database is never opened: the names always start with
 * "teacheron_test_", and only the two made here are removed at the end.
 * TEST_MONGODB_URI chooses the database server (a replica set); the default is the local one.
 */

export interface Site {
  url: string;
  db: string;
}
declare module "vitest" {
  export interface ProvidedContext {
    stripe: Site;
    demo: Site;
    outside: string;
    mongo: string;
  }
}

const MONGO = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/?replicaSet=rs0";
export const CRON_SECRET = "flow-test-cron-secret";
export const WEBHOOK_SECRET = "whsec_flowtest";

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const read = async (req: IncomingMessage) => {
  const parts: Buffer[] = [];
  for await (const p of req) parts.push(p as Buffer);
  return Buffer.concat(parts).toString("utf8");
};

/** Stand-ins for Stripe and Resend. /test/… is how the tests pay, and read what was sent. */
async function outsideServices() {
  type Intent = { id: string; amount: number; currency: string; status: string; manual: boolean };
  const sessions = new Map<string, { id: string; status: string; intent: Intent }>();
  const intents = new Map<string, Intent>();
  const refunds: { id: string; payment_intent: string; amount: number; currency: string; status: string; metadata: Record<string, string> }[] = [];
  const mails: { to: string[]; subject: string; text: string }[] = [];
  const id = (p: string) => `${p}_${randomBytes(12).toString("hex")}`;
  const intentView = (i: Intent) => ({ id: i.id, amount: i.amount, currency: i.currency, status: i.status, latest_charge: { id: `ch_${i.id.slice(3)}`, payment_method_details: { type: "card", card: { brand: "visa", last4: "4242" } } } });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body = await read(req);
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const form = new URLSearchParams(body);
    const [, a, b, c, d] = url.pathname.split("/");
    if (url.pathname === "/emails") {
      mails.push(JSON.parse(body));
      return send({ id: id("mail") });
    }
    if (url.pathname === "/emails/batch") {
      mails.push(...JSON.parse(body));
      return send({ data: [] });
    }
    if (a === "test" && b === "mails") return send(mails.filter((m) => m.to.includes(url.searchParams.get("to") ?? "")));
    if (a === "test" && b === "refunds") return send(refunds.filter((r) => r.payment_intent === c));
    if (a === "test" && b === "intent") return send(intents.get(c) ?? null);
    if (a === "test" && b === "pay") {
      const s = sessions.get(c)!;
      s.status = "complete";
      s.intent.status = s.intent.manual ? "requires_capture" : "succeeded";
      return send({ intent: s.intent.id });
    }
    if (b === "checkout" && req.method === "POST") {
      const intent: Intent = { id: id("pi"), amount: Number(form.get("line_items[0][price_data][unit_amount]")), currency: String(form.get("line_items[0][price_data][currency]")), status: "requires_payment_method", manual: form.get("payment_intent_data[capture_method]") === "manual" };
      const s = { id: id("cs_test"), status: "open", intent };
      sessions.set(s.id, s);
      intents.set(intent.id, intent);
      return send({ id: s.id, client_secret: `${s.id}_secret`, status: "open" });
    }
    if (b === "checkout" && d.includes("stripeisdown")) return send({ error: { message: "down" } }, 500);
    if (b === "checkout") {
      const s = sessions.get(d);
      return s ? send({ id: s.id, status: s.status, payment_intent: intentView(s.intent) }) : send({ error: { message: "none" } }, 404);
    }
    if (b === "payment_intents") {
      const i = intents.get(c);
      if (!i) return send({ error: { message: "none" } }, 404);
      if (d === "capture" || d === "cancel") {
        if (i.status !== "requires_capture") return send({ error: { code: "payment_intent_unexpected_state", message: `can't ${d}: ${i.status}` } }, 400);
        i.status = d === "capture" ? "succeeded" : "canceled";
      }
      return send(intentView(i));
    }
    if (b === "refunds" && req.method === "POST") {
      const i = intents.get(String(form.get("payment_intent")));
      const amount = Number(form.get("amount"));
      const back = refunds.filter((r) => r.payment_intent === i?.id).reduce((n, r) => n + r.amount, 0);
      if (!i || i.status !== "succeeded" || back + amount > i.amount) return send({ error: { code: "charge_already_refunded", message: "more than was paid" } }, 400);
      const r = { id: id("re"), payment_intent: i.id, amount, currency: i.currency, status: "succeeded", metadata: { row: form.get("metadata[row]") ?? "" } };
      refunds.push(r);
      return send(r);
    }
    if (b === "refunds") return send({ data: refunds.filter((r) => r.payment_intent === url.searchParams.get("payment_intent")) });
    send({ error: { message: `not in the stand-in: ${req.method} ${url.pathname}` } }, 404);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

export default async function setup(project: TestProject) {
  if (!existsSync(".next/BUILD_ID")) throw new Error("Build the site first: npm run build");
  const client = await new MongoClient(MONGO, { serverSelectionTimeoutMS: 5000 }).connect().catch(() => {
    throw new Error("These tests need MongoDB running as a replica set (docs/MONGODB_SETUP.md), or TEST_MONGODB_URI.");
  });
  const outside = await outsideServices();
  const folder = mkdtempSync(join(tmpdir(), "tutorlink-flows-"));
  const run = randomBytes(4).toString("hex");
  const children: ChildProcess[] = [];
  const names: string[] = [];

  const start = async (name: "stripe" | "demo", extra: Record<string, string>): Promise<Site> => {
    const db = `teacheron_test_${name}_${run}`;
    names.push(db);
    const port = await freePort();
    // Every setting of .env.local that reaches another service is replaced here (a set value wins, also an empty one).
    const env: NodeJS.ProcessEnv = {
      ...process.env, NODE_ENV: "production", MONGODB_URI: MONGO, MONGODB_DB: db, AUTH_SECRET: randomBytes(32).toString("base64url"), UPLOAD_DIR: join(folder, name), FILE_STORAGE: "disk",
      SCHEDULER: "off", CRON_SECRET, SMTP_HOST: "", SMTP_USER: "", SMTP_PASS: "", RESEND_API_KEY: "", EMAIL_FROM: "", GEMINI_API_KEY: "", CLAMAV_HOST: "",
      STRIPE_SECRET_KEY: "", STRIPE_PUBLISHABLE_KEY: "", STRIPE_WEBHOOK_SECRET: "", RAZORPAY_KEY_ID: "", RAZORPAY_KEY_SECRET: "", RAZORPAY_WEBHOOK_SECRET: "", PAYMENTS_DEMO: "", PAYMENTS_DISABLED: "",
      GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", FACEBOOK_CLIENT_ID: "", FACEBOOK_CLIENT_SECRET: "", APPLE_CLIENT_ID: "",
      LIVEKIT_API_KEY: "flowtest", LIVEKIT_API_SECRET: "flow-test-secret-flow-test-secret", LIVEKIT_WS_URL: "ws://127.0.0.1:9", LIVEKIT_HOST_URL: "http://127.0.0.1:9",
      ...extra,
    };
    execFileSync(process.execPath, ["scripts/db-setup.mjs"], { env, stdio: "pipe" });
    const log = join(folder, `${name}.log`);
    const out = openSync(log, "a");
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(port), "-H", "127.0.0.1"], { env, stdio: ["ignore", out, out] });
    closeSync(out);
    children.push(child);
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/api/health`).then((r) => r.ok, () => false)) break;
      if (i > 120 || child.exitCode !== null) throw new Error(`The ${name} site didn't start:\n${readFileSync(log, "utf8")}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    return { url, db };
  };

  const stop = async () => {
    for (const c of children) {
      if (c.exitCode !== null) continue;
      const gone = new Promise((r) => c.once("exit", r));
      c.kill();
      await gone;
    }
    outside.close();
    for (const n of names) await client.db(n).dropDatabase();
    await client.close();
    if (process.env.KEEP_LOGS) console.info(`Server logs: ${folder}`);
    else rmSync(folder, { recursive: true, force: true });
  };

  try {
    const [stripe, demo] = await Promise.all([
      start("stripe", { STRIPE_SECRET_KEY: "sk_test_flow", STRIPE_PUBLISHABLE_KEY: "pk_test_flow", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_API_URL: outside.url, RESEND_API_KEY: "re_flow", RESEND_API_URL: outside.url, EMAIL_FROM: "TutorLink <test@example.com>" }),
      start("demo", { PAYMENTS_DEMO: "1" }),
    ]);
    project.provide("stripe", stripe);
    project.provide("demo", demo);
    project.provide("outside", outside.url);
    project.provide("mongo", MONGO);
  } catch (e) {
    await stop();
    throw e;
  }
  return stop;
}
