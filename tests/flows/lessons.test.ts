import { beforeAll, describe, expect, inject, it } from "vitest";
import { at, book, database, lesson, moveLesson, newAdmin, newTutor, Person, runJobs, signUp, upload } from "./people";

const site = inject("demo");
const HOUR = 3_600_000;

describe("a parent, a child and a tutor", () => {
  let tutor: Person, parent: Person, stranger: Person, admin: Person, childId: string;
  beforeAll(async () => {
    [tutor, parent, stranger, admin] = await Promise.all([newTutor(site, "Tom"), signUp(site, "parent", "Paula"), signUp(site, "student", "Steve"), newAdmin(site)]);
    childId = (await parent.must<{ id: string }>("saveChild", { firstName: "Mia", grade: "8", learningGoals: [], subjects: ["algebra"] })).id;
  });
  const mine = (start: string, extra = {}) => lesson(tutor, start, { childId, ...extra });
  const confirmed = async (days: number, hour = 10) => {
    const b = await book(parent, mine(at(days, hour)));
    await tutor.must("transitionBooking", b.id, "confirmed");
    return b.id;
  };
  /** A lesson that has already taken place. */
  const finished = async (days: number, daysAgo: number) => {
    const id = await confirmed(days);
    await moveLesson(site, id, Date.now() - daysAgo * 24 * HOUR);
    await runJobs(site);
    expect(await parent.booking(id)).toMatchObject({ status: "completed" });
    return id;
  };

  it("books one free trial, not two", async () => {
    const trial = { type: "trial", durationMin: 30, payWith: "wallet" };
    await parent.must("createBooking", mine(at(3), trial));
    expect((await parent.act("createBooking", mine(at(3, 14), trial))).ok).toBe(false);
  });

  it("asks which child, and refuses times and subjects the tutor doesn't offer", async () => {
    for (const bad of [lesson(tutor, at(4)), mine(at(4, 3)), mine(at(4), { subject: "biology" })]) {
      expect((await parent.post("/api/pay/start", { kind: "booking", payload: bad })).result.ok).toBe(false);
    }
  });

  it("moves a lesson to another time", async () => {
    const id = await confirmed(5);
    const moved = await tutor.must<{ id: string }>("rescheduleBooking", id, at(6, 15));
    expect(await parent.booking(moved.id)).toMatchObject({ status: "confirmed", startUtc: at(6, 15) });
    expect(await parent.booking(id)).toMatchObject({ status: "rescheduled" });
  });

  it("delivers messages, and stops phone numbers and emails", async () => {
    const c = await parent.must<{ id: string }>("startConversation", tutor.tutorId, { childId });
    await parent.must("sendMessage", c.id, "Hello, can you help Mia with zebra puzzles?");
    expect((await tutor.refresh()).notifications.some((n) => n.type === "message")).toBe(true);
    await tutor.must("sendMessage", c.id, "Yes, happy to.");
    for (const text of ["Call me on 917 555 0123", "write to me at tom.tester@gmail.com"]) expect(await parent.act("sendMessage", c.id, text)).toMatchObject({ ok: false, code: "contact_blocked" });
    expect((await stranger.act("sendMessage", c.id, "Hi")).ok, "not their conversation").toBe(false);
    expect(JSON.stringify(await stranger.refresh())).not.toContain("zebra puzzles");
  });

  it("stores safe files and refuses harmful ones", async () => {
    const pdf = (extra = "") => Buffer.from(`%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R${extra}>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[3 0 R]/Count 1>>\nendobj\n3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF`);
    const good = await upload(parent, "messages", "notes.pdf", "application/pdf", pdf());
    expect(good.status).toBe(200);
    expect((await upload(parent, "messages", "bad.pdf", "application/pdf", pdf("/OpenAction<</S/JavaScript/JS(app.alert\\(1\\))>>"))).status).toBe(422);
    expect((await upload(parent, "messages", "photo.png", "image/png", Buffer.from("MZ this is a program"))).status).toBe(422);
    expect((await upload(tutor, "verification", "id.pdf", "application/pdf", Buffer.from("MZ this is a program"))).status).toBe(422);
    expect((await upload(parent, "verification", "id.pdf", "application/pdf", pdf())).status, "only tutors send ID").toBe(400);
    const c = await parent.must<{ id: string }>("startConversation", tutor.tutorId, { childId });
    await parent.must("sendMessage", c.id, "Here are the notes", { name: "notes.pdf", sizeKb: 1, path: good.path });
    const open = (p: Person) => p.fetch(`/api/files?path=${encodeURIComponent(good.path!)}`);
    expect((await open(stranger)).status, "someone else's file").toBeGreaterThanOrEqual(400);
    expect((await open(tutor)).status).toBeLessThan(400);
  });

  it("opens the class only to its people, only around its time", async () => {
    const id = await confirmed(9);
    const join = async (p: Person) => (await p.fetch(`/api/classroom/join?id=${id}`)).json();
    expect((await join(tutor)).ok, "days too early").toBe(false);
    await moveLesson(site, id, Date.now() - 60_000);
    for (const p of [tutor, parent]) expect((await join(p)).ticket.token).toMatch(/^eyJ/);
    expect((await join(stranger)).ok).toBe(false);
    expect((await parent.post("/api/classroom/end", { id })).ok, "only the tutor ends it").toBe(false);
    expect((await parent.post("/api/classroom/attend", { id })).ok).toBe(true);
    const info = await (await tutor.fetch(`/api/classroom/info?id=${id}`)).json();
    expect(info).toMatchObject({ ok: true, isHost: true });
    expect(info.attendance.length).toBeGreaterThan(0);
  });

  it("finishes a past lesson, takes a review and pays the tutor what is owed", async () => {
    const id = await finished(10, 30);
    await parent.must("submitReview", id, 5, "Very clear and patient, thank you for the help.");
    expect((await stranger.act("submitReview", id, 1, "I was never in this lesson at all.")).ok).toBe(false);
    const b = await parent.booking(id);
    const owed = b.priceCents - b.discountCents - b.platformFeeCents;
    expect(owed).toBeGreaterThan(0);
    const payout = (amountCents: number) => ({ tutorId: tutor.tutorId, amountCents, currency: "USD", method: "other", reference: "TEST-1", sentOn: new Date().toISOString().slice(0, 10) });
    expect((await admin.act("recordPayout", payout(owed + 1))).ok, "more than is owed").toBe(false);
    await admin.must("recordPayout", payout(owed));
    expect((await admin.act("recordPayout", payout(100))).ok, "already paid").toBe(false);
  });

  it("settles a problem report with part of the money back", async () => {
    const id = await finished(12, 1.5);
    await parent.must("openDispute", id, "service_issue", "The lesson ended twenty minutes early and we didn't finish.", []);
    const d = ((await admin.refresh()).disputes as { id: string; bookingId: string }[]).find((x) => x.bookingId === id)!;
    expect((await parent.act("resolveDispute", d.id, "full_refund", 0, "I decide this myself")).ok).toBe(false);
    // Only the decision closes it: no shortcut past an open dispute.
    for (const to of ["completed", "refunded"]) expect((await admin.act("transitionBooking", id, to)).ok, to).toBe(false);
    expect(await parent.booking(id)).toMatchObject({ status: "disputed" });
    await admin.must("resolveDispute", d.id, "partial_refund", 1000, "Twenty minutes were missed.");
    expect(await parent.booking(id)).toMatchObject({ status: "completed", paymentStatus: "partially_refunded" });
  });

  it("keeps booked lessons under their own policy when the policy changes", async () => {
    const [kept, older] = [await confirmed(14), await confirmed(15)];
    // One from before the policy was kept with each lesson.
    await (await database(site)).collection("bookings").updateOne({ id: older }, { $unset: { policy_snapshot: "" } });
    const { lateCancellationRefundPercent: before } = (await admin.refresh()).policy as { lateCancellationRefundPercent: number };
    expect(before).toBe(50);
    await admin.must("updatePolicy", { lateCancellationRefundPercent: 0 });
    try {
      const booked = await confirmed(16);
      for (const [id, status] of [[kept, "partially_refunded"], [older, "partially_refunded"], [booked, "paid"]]) {
        await moveLesson(site, id, Date.now() + 2 * HOUR + [kept, older, booked].indexOf(id) * 2 * HOUR);
        await parent.must("transitionBooking", id, "cancelled_by_student");
        expect(await parent.booking(id)).toMatchObject({ status: "cancelled_by_student", paymentStatus: status });
      }
    } finally {
      await admin.must("updatePolicy", { lateCancellationRefundPercent: before });
    }
  });

  it("keeps staff tools for staff, and signs out a suspended account", async () => {
    for (const [action, ...args] of [["setPlatformFee", 1], ["setUserStatus", parent.id, "suspended", "no reason"], ["deleteAccount", parent.id, "no reason"], ["recordChargeback", {}]] as [string, ...unknown[]][]) {
      expect((await stranger.act(action, ...args)).ok, action).toBe(false);
    }
    await admin.must("setUserStatus", stranger.id, "suspended", "Testing a suspension");
    expect((await stranger.act("updateMe", { firstName: "Steve" })).ok).toBe(false);
  });

  it("lists errors for staff, without personal details", async () => {
    const report = { name: "TypeError", message: "x is undefined for jane@example.com 9175550123", path: "/tutors?email=jane@example.com" };
    for (let i = 0; i < 2; i++) expect((await parent.post("/api/errors", report)).ok).toBe(true);
    expect((await parent.fetch("/api/admin/errors")).status).toBe(403);
    const list = (await (await admin.fetch("/api/admin/errors")).json()).errors as { id: string; message: string; where: string; count: number }[];
    const mine = list.find((e) => e.message.startsWith("x is undefined"))!;
    expect(mine).toMatchObject({ message: "x is undefined for [email] [number]", where: "/tutors", count: 2 });
    expect((await admin.refresh()).notifications.filter((n) => n.href?.includes(mine.id))).toHaveLength(1);
    await admin.post("/api/admin/errors", { id: mine.id, status: "fixed" });
    await admin.must("markAllNotificationsRead");
    await parent.post("/api/errors", report);
    expect((await admin.refresh()).notifications.filter((n) => n.href?.includes(mine.id) && !n.read).map((n) => n.title)).toEqual(["An error marked fixed came back"]);
    // Nothing in this whole run may have caused a server error.
    expect((await (await admin.fetch("/api/admin/errors")).json()).errors.filter((e: { source: string }) => e.source === "server")).toEqual([]);
  });

  it("opens every main page", async () => {
    const open = async (p: Person, paths: string[]) =>
      Promise.all(paths.map(async (path) => {
        const res = await p.fetch(path);
        expect(res.status, path).toBe(200);
        expect(await res.text(), path).not.toContain("Something went wrong");
      }));
    await open(new Person(site), ["/", "/tutors", "/subjects", "/tutor-jobs", "/pricing", "/how-it-works", "/for-parents", "/for-students", "/become-a-tutor", "/blog", "/faq", "/contact", "/terms", "/privacy", "/safety", "/login", "/register", "/forgot-password"]);
    await open(parent, ["/dashboard", "/dashboard/bookings", "/dashboard/messages", "/dashboard/payments", "/dashboard/children", "/dashboard/settings"]);
    await open(tutor, ["/dashboard", "/dashboard/earnings", "/dashboard/availability", "/dashboard/calendar", "/dashboard/subscription", "/dashboard/profile"]);
    await open(admin, ["/admin", "/admin/users", "/admin/payments", "/admin/disputes", "/admin/errors", "/admin/settings", "/admin/audit-log"]);
    expect((await new Person(site).fetch("/no-such-page")).status).toBe(404);
  });
});
