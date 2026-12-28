import { beforeAll, describe, expect, inject, it } from "vitest";
import { SITE } from "../../src/lib/site";
import { at, book, database, lesson, mailTo, moveLesson, newAdmin, newTutor, outside, pay, runJobs, signUp, stripeEvent, type Person } from "./people";

const site = inject("stripe");
const PRICE = 4000;

describe("paying by card", () => {
  let tutor: Person, family: Person, admin: Person;
  beforeAll(async () => {
    [tutor, family, admin] = await Promise.all([newTutor(site, "Tara"), signUp(site, "student", "Sam"), newAdmin(site)]);
  });

  const refundsOf = async (intent: string) => ((await outside(`/test/refunds/${intent}`)) as { amount: number }[]).map((r) => r.amount);
  const statusOf = async (intent: string) => (await outside(`/test/intent/${intent}`)).status;
  const rows = async (bookingId: string) => (await database(site)).collection("payments").find({ booking_id: bookingId, amount_cents: { $lt: 0 } }).toArray();
  const accepted = async (days: number, hour = 10) => {
    const b = await book(family, lesson(tutor, at(days, hour)));
    await tutor.must("transitionBooking", b.id, "confirmed");
    return b;
  };
  const dispute = (id: string, intent: string, status: string, type: string) => stripeEvent(site, type, { id, object: "dispute", payment_intent: intent, amount: PRICE, currency: "usd", status, reason: "fraudulent" });

  it("holds the card, and takes the money only when the tutor accepts", async () => {
    const input = lesson(tutor, at(4));
    const started = (await family.post("/api/pay/start", { kind: "booking", payload: input })).result;
    expect(started).toMatchObject({ ok: true, data: { provider: "stripe", amount: PRICE, currency: "USD" } });
    const early = (await family.post("/api/pay/finish", { orderId: started.data.orderId })).result;
    expect(early.ok, "not paid yet").toBe(false);
    const { intent } = await outside(`/test/pay/${started.data.orderId}`);
    const done = (await family.post("/api/pay/finish", { orderId: started.data.orderId })).result;
    expect(done.ok).toBe(true);
    expect(await family.booking(done.data.resultId)).toMatchObject({ status: "pending", paymentStatus: "authorized" });
    expect(await statusOf(intent)).toBe("requires_capture");
    await tutor.must("transitionBooking", done.data.resultId, "confirmed");
    expect(await family.booking(done.data.resultId)).toMatchObject({ status: "confirmed", paymentStatus: "paid" });
    expect(await statusOf(intent)).toBe("succeeded");
  });

  it("lets go of the card when the tutor declines", async () => {
    const b = await book(family, lesson(tutor, at(4, 12)));
    await tutor.must("transitionBooking", b.id, "cancelled_by_tutor", "I can't make it");
    expect(await statusOf(b.intent)).toBe("canceled");
    expect(await refundsOf(b.intent)).toEqual([]);
  });

  it("gives the money back once when a lesson is cancelled in time", async () => {
    const b = await accepted(6);
    await family.must("transitionBooking", b.id, "cancelled_by_student");
    expect(await refundsOf(b.intent)).toEqual([PRICE]);
    expect((await family.act("transitionBooking", b.id, "cancelled_by_student")).ok).toBe(false);
    await runJobs(site);
    expect(await refundsOf(b.intent)).toEqual([PRICE]);
  });

  it("never sells one time twice", async () => {
    const start = at(7);
    const other = await signUp(site, "student", "Olga");
    const orders = await Promise.all([family, other].map(async (p) => (await p.post("/api/pay/start", { kind: "booking", payload: lesson(tutor, start) })).result.data.orderId as string));
    const intents = await Promise.all(orders.map(async (o) => (await outside(`/test/pay/${o}`)).intent as string));
    const results = await Promise.all([family, other].map(async (p, i) => (await p.post("/api/pay/finish", { orderId: orders[i] })).result));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await statusOf(intents[results.findIndex((r) => !r.ok)])).toBe("canceled");
  });

  it("finishes the booking from Stripe's message when the browser was closed", async () => {
    const started = (await family.post("/api/pay/start", { kind: "booking", payload: lesson(tutor, at(8)) })).result;
    const { intent } = await outside(`/test/pay/${started.data.orderId}`);
    const event = { id: started.data.orderId, object: "checkout.session", payment_intent: intent };
    expect(await stripeEvent(site, "checkout.session.completed", event, "wrong-secret")).toBe(400);
    expect(await stripeEvent(site, "checkout.session.completed", event)).toBe(200);
    expect(await stripeEvent(site, "checkout.session.completed", event)).toBe(200);
    const made = (await family.refresh()).payments.filter((p) => p.providerPaymentId === intent);
    expect(made).toHaveLength(1);
  });

  it("won't let someone finish another person's payment", async () => {
    const started = (await family.post("/api/pay/start", { kind: "booking", payload: lesson(tutor, at(8, 13)) })).result;
    await outside(`/test/pay/${started.data.orderId}`);
    expect((await admin.post("/api/pay/finish", { orderId: started.data.orderId })).result.ok).toBe(false);
  });

  it("buys Study Credits and pays for a lesson with them", async () => {
    const { result } = await pay(family, "study_credits", { packId: "sc_100", method: "card" });
    expect(result.ok).toBe(true);
    const b = await family.must<{ id: string }>("createBooking", lesson(tutor, at(9), { payWith: "wallet" }));
    expect(await family.booking(b.id)).toMatchObject({ status: "pending" });
    // A card booking can't be made without paying.
    expect((await family.act("createBooking", lesson(tutor, at(9, 13)))).ok).toBe(false);
  });

  it("tells staff by email when something breaks on the server", async () => {
    const id = "cs_test_stripeisdown00";
    await (await database(site)).collection("payment_orders").insertOne({ id, provider: "stripe", user_id: family.id, kind: "booking", amount: PRICE, currency: "USD", hold: true, payload: {}, status: "created", created_at: new Date().toISOString() });
    expect(await stripeEvent(site, "checkout.session.completed", { id }), "Stripe sends it again later").toBe(500);
    expect((await mailTo(SITE.supportEmail, /New error on the site/)).text).toContain("the payment couldn't be read");
    const list = (await (await admin.fetch("/api/admin/errors")).json()).errors as { where: string; source: string }[];
    expect(list.map((e) => [e.source, e.where])).toEqual([["server", "pay/webhook stripe checkout.session.completed"]]);
    await (await database(site)).collection("payment_orders").deleteOne({ id });
  });

  describe("bank disputes", () => {
    it("puts the tutor's pay on hold, and doesn't give the money back twice", async () => {
      const b = await accepted(10);
      expect(await dispute("dp_open", b.intent, "needs_response", "charge.dispute.created")).toBe(200);
      expect(await dispute("dp_open", b.intent, "needs_response", "charge.dispute.created")).toBe(200);
      expect((await rows(b.id)).map((r) => [r.amount_cents, r.status])).toEqual([[-PRICE, "pending"]]);
      const told = (await admin.refresh()).notifications.filter((n) => n.title.startsWith("Bank dispute: "));
      expect(told).toHaveLength(1);
      await family.must("transitionBooking", b.id, "cancelled_by_student");
      await runJobs(site);
      expect(await refundsOf(b.intent)).toEqual([]);
    });

    it("counts the lesson again when the bank decides for us", async () => {
      const b = await accepted(11);
      await dispute("dp_won", b.intent, "needs_response", "charge.dispute.created");
      await dispute("dp_won", b.intent, "won", "charge.dispute.closed");
      expect(await rows(b.id)).toEqual([]);
      // An older message arriving late changes nothing.
      await dispute("dp_won", b.intent, "under_review", "charge.dispute.updated");
      expect(await rows(b.id)).toEqual([]);
      expect(await family.booking(b.id)).toMatchObject({ paymentStatus: "paid" });
    });

    it("takes the lesson out of the tutor's pay when the bank decides against us", async () => {
      const b = await accepted(12);
      await dispute("dp_lost", b.intent, "needs_response", "charge.dispute.created");
      await dispute("dp_lost", b.intent, "lost", "charge.dispute.closed");
      expect((await rows(b.id)).map((r) => [r.amount_cents, r.status])).toEqual([[-PRICE, "refunded"]]);
      expect(await family.booking(b.id)).toMatchObject({ paymentStatus: "refunded" });
      await moveLesson(site, b.id, Date.now() - 30 * 86_400_000);
      await runJobs(site);
      expect(await family.booking(b.id)).toMatchObject({ status: "completed", paymentStatus: "refunded" });
      const paid = await admin.act("recordPayout", { tutorId: tutor.tutorId, amountCents: 100, currency: "USD", method: "other", reference: "test", sentOn: new Date().toISOString().slice(0, 10) });
      expect(paid.ok, "nothing is owed for it").toBe(false);
    });

    it("spreads a dispute over weekly lessons paid together", async () => {
      const b = await book(family, lesson(tutor, at(15, 17), { repeatWeeks: 3 }));
      expect(await statusOf(b.intent)).toBe("succeeded");
      expect(await stripeEvent(site, "charge.dispute.created", { id: "dp_week", payment_intent: b.intent, amount: PRICE * 3, currency: "usd", status: "needs_response" })).toBe(200);
      const held = await (await database(site)).collection("payments").find({ provider_refund_id: /^dp_week:/ }).toArray();
      expect(held.map((r) => r.amount_cents)).toEqual([-PRICE, -PRICE, -PRICE]);
    });

    it("ignores a payment that isn't this site's", async () => {
      expect(await dispute("dp_other", "pi_someone_else", "needs_response", "charge.dispute.created")).toBe(200);
    });
  });
});
