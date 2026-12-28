import { describe, expect, it } from "vitest";
import { scanContact } from "@/lib/domain/contact";
import { isNoise } from "@/lib/site-errors";
import { fingerprint, scrub } from "@/server/error-log";

describe("contact details in messages", () => {
  it.each(["call 917-555-0123", "jane@example.com", "9876543210 par call karo"])("stops: %s", (t) => expect(scanContact(t).found).toBe(true));
  it.each(["See you at 5:30 on Monday", "Solve 12 + 34 = 46 on page 128", "The lesson is $40"])("lets through: %s", (t) => expect(scanContact(t).found).toBe(false));
});

describe("saved errors", () => {
  it("hold no personal details or secrets", () => {
    expect(scrub("jane.doe@mail.example.com failed")).toBe("[email] failed");
    expect(scrub("mongodb+srv://user:pass@host.example.net/db")).not.toMatch(/user|pass/);
    expect(scrub("GET /reset?token=abc123 for +1 (917) 555-0123")).toBe("GET /reset for [number]");
    expect(scrub("token 8f14e45fceea167a5a36dedd4bea2543")).toBe("token [id]");
    expect(scrub("Cannot read properties of undefined (reading 'name')")).toBe("Cannot read properties of undefined (reading 'name')");
  });
  it("are grouped when only a number differs", () => {
    const e = (message: string, where = "/a") => fingerprint({ source: "server", where, name: "Error", message });
    expect(e("Lesson 12 failed")).toBe(e("Lesson 99 failed"));
    expect(e("Lesson 12 failed")).not.toBe(e("Lesson 12 failed", "/b"));
  });
  it("leave out what isn't the site's fault", () => {
    expect(isNoise("TypeError", "Failed to fetch")).toBe(true);
    expect(isNoise("TypeError", "x is undefined", "at chrome-extension://abc/x.js")).toBe(true);
    expect(isNoise("TypeError", "x is undefined", "at /_next/x.js")).toBe(false);
  });
});
