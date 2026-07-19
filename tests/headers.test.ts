import { describe, expect, it } from "vitest";
import { checkHeaders } from "../src/lib/headers.js";

function grade(checks: ReturnType<typeof checkHeaders>, name: string) {
  return checks.find((c) => c.name.startsWith(name))?.grade;
}

describe("checkHeaders", () => {
  it("grades a well-configured response as good", () => {
    const headers = new Headers({
      "cache-control": "public, max-age=3600",
      etag: '"abc123"',
      "content-encoding": "br",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
    const checks = checkHeaders(headers, "https://good.example/");
    expect(grade(checks, "Cache-Control")).toBe("good");
    expect(grade(checks, "Validators")).toBe("good");
    expect(grade(checks, "Compression")).toBe("good");
    expect(grade(checks, "HSTS")).toBe("good");
    expect(grade(checks, "Content-Security-Policy")).toBe("good");
    expect(grade(checks, "X-Content-Type-Options")).toBe("good");
    expect(grade(checks, "Clickjacking")).toBe("good"); // via frame-ancestors
    expect(grade(checks, "Referrer-Policy")).toBe("good");
  });

  it("marks absent headers as missing, not as failures or scores", () => {
    const checks = checkHeaders(new Headers(), "https://bare.example/");
    expect(grade(checks, "Cache-Control")).toBe("missing");
    expect(grade(checks, "HSTS")).toBe("missing");
    expect(grade(checks, "Content-Security-Policy")).toBe("missing");
    expect(grade(checks, "Clickjacking")).toBe("missing");
    for (const c of checks) {
      expect(c.note.length).toBeGreaterThan(10); // every grade explains itself
    }
  });

  it("warns on short HSTS max-age", () => {
    const checks = checkHeaders(
      new Headers({ "strict-transport-security": "max-age=300" }),
      "https://short.example/"
    );
    expect(grade(checks, "HSTS")).toBe("warn");
  });

  it("flags plain HTTP", () => {
    const checks = checkHeaders(new Headers(), "http://insecure.example/");
    expect(grade(checks, "HTTPS")).toBe("warn");
  });

  it("treats no-store as informational, not good or bad", () => {
    const checks = checkHeaders(new Headers({ "cache-control": "no-store" }), "https://x.example/");
    expect(grade(checks, "Cache-Control")).toBe("info");
  });
});
