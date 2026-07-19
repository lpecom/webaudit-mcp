import { describe, expect, it } from "vitest";
import { assertSafeUrl, isPrivateAddress, UrlGuardError } from "../src/lib/url-guard.js";

describe("assertSafeUrl", () => {
  it("accepts normal http and https URLs", () => {
    expect(assertSafeUrl("https://example.com").hostname).toBe("example.com");
    expect(assertSafeUrl("http://example.com/path?q=1").pathname).toBe("/path");
  });

  it("rejects invalid URLs with a helpful message", () => {
    expect(() => assertSafeUrl("not a url")).toThrowError(UrlGuardError);
    expect(() => assertSafeUrl("not a url")).toThrowError(/not a valid URL/);
  });

  it("rejects non-http(s) schemes", () => {
    for (const bad of ["ftp://example.com", "file:///etc/passwd", "gopher://x", "javascript:alert(1)"]) {
      expect(() => assertSafeUrl(bad), bad).toThrowError(/only http:\/\/ and https:\/\//i);
    }
  });

  it("rejects localhost and internal hostnames", () => {
    for (const bad of [
      "http://localhost",
      "http://localhost:3000",
      "https://foo.localhost",
      "http://printer.local",
      "http://db.internal",
      "http://router.home.arpa",
      "http://metadata.google.internal",
    ]) {
      expect(() => assertSafeUrl(bad), bad).toThrowError(UrlGuardError);
    }
  });

  it("rejects private, loopback and link-local IP literals", () => {
    for (const bad of [
      "http://127.0.0.1",
      "http://127.1.2.3:8080",
      "http://10.0.0.5",
      "http://172.16.0.1",
      "http://172.31.255.255",
      "http://192.168.1.1",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0",
      "http://100.64.1.1",
      "http://[::1]",
      "http://[fe80::1]",
      "http://[fd00::1]",
      "http://[::ffff:10.0.0.1]",
    ]) {
      expect(() => assertSafeUrl(bad), bad).toThrowError(/blocked/);
    }
  });

  it("accepts public IP literals and boundary addresses", () => {
    for (const good of ["http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1", "http://93.184.216.34"]) {
      expect(() => assertSafeUrl(good), good).not.toThrow();
    }
  });
});

describe("isPrivateAddress", () => {
  it("classifies IPv4 ranges", () => {
    expect(isPrivateAddress("10.1.2.3")).toBe(true);
    expect(isPrivateAddress("192.168.0.1")).toBe(true);
    expect(isPrivateAddress("172.20.1.1")).toBe(true);
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("8.8.4.4")).toBe(false);
    expect(isPrivateAddress("203.0.113.9")).toBe(false); // TEST-NET-3, treated as routable here
  });

  it("classifies IPv6 ranges", () => {
    expect(isPrivateAddress("::1")).toBe(true);
    expect(isPrivateAddress("fe80::abcd")).toBe(true);
    expect(isPrivateAddress("fd12:3456::1")).toBe(true);
    expect(isPrivateAddress("::ffff:192.168.0.1")).toBe(true);
    expect(isPrivateAddress("2606:2800:220:1::1")).toBe(false);
  });
});
