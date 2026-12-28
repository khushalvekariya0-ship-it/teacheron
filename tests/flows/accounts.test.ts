import { describe, expect, inject, it } from "vitest";
import { mailTo, newTutor, PASSWORD, Person, signUp } from "./people";

const site = inject("stripe");

describe("sign-up and sign-in", () => {
  it("confirms the email with a code before anyone can sign in", async () => {
    const p = new Person(site);
    const r = await p.post("/api/auth/sign-up", { role: "student", firstName: "Nina", lastName: "Tester", email: p.email, password: PASSWORD, country: "US", ageBand: "18+", grade: "10" });
    expect(r).toMatchObject({ ok: true, verifyBy: "code" });
    expect(await p.post("/api/auth/sign-in", { email: p.email, password: PASSWORD })).toMatchObject({ ok: false, code: "email_not_confirmed" });
    const code = /\b(\d{6})\b/.exec((await mailTo(p.email, /./)).text)![1];
    const wrong = code === "123456" ? "654321" : "123456";
    expect((await p.post("/api/auth/verify-email", { email: p.email, code: wrong, password: PASSWORD })).ok).toBe(false);
    expect((await p.post("/api/auth/verify-email", { email: p.email, code, password: PASSWORD })).ok).toBe(true);
    expect((await p.post("/api/auth/sign-in", { email: p.email, password: "not-the-password" })).ok).toBe(false);
    expect((await p.post("/api/auth/sign-in", { email: p.email, password: PASSWORD })).ok).toBe(true);
    await p.post("/api/auth/sign-out", {});
    expect((await p.act("updateMe", { firstName: "Nina" })).ok).toBe(false);
  });

  it("refuses under-13 students and names with phone numbers", async () => {
    const p = new Person(site);
    const base = { role: "student", firstName: "Kid", lastName: "Tester", email: p.email, password: PASSWORD, country: "US", ageBand: "18+" };
    expect((await p.post("/api/auth/sign-up", { ...base, ageBand: "under13" })).ok).toBe(false);
    expect((await p.post("/api/auth/sign-up", { ...base, lastName: "9876543210" })).ok).toBe(false);
  });

  it("resets a forgotten password with the emailed code, and the old one stops working", async () => {
    const p = await signUp(site, "student", "Reset");
    await p.post("/api/auth/forgot", { email: p.email });
    const code = /\b(\d{6})\b/.exec((await mailTo(p.email, /password/i)).text)![1];
    const swapped = await p.post("/api/auth/reset-code", { email: p.email, code });
    expect(swapped).toMatchObject({ ok: true });
    expect((await p.post("/api/auth/reset", { token: swapped.token, password: "another-long-password" })).ok).toBe(true);
    const again = new Person(site);
    expect((await again.post("/api/auth/sign-in", { email: p.email, password: PASSWORD })).ok).toBe(false);
    expect((await again.post("/api/auth/sign-in", { email: p.email, password: "another-long-password" })).ok).toBe(true);
  });

  it("lets a tutor set up a profile that visitors can find", async () => {
    const t = await newTutor(site, "Theo");
    const page = await new Person(site).fetch("/tutors");
    expect(page.status).toBe(200);
    const state = await new Person(site).refresh();
    expect(JSON.stringify(state)).toContain(t.tutorId);
    // What visitors get never includes the tutor's email.
    expect(JSON.stringify(state)).not.toContain(t.email);
  });
});
