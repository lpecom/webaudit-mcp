/**
 * Response-header hygiene checks.
 *
 * Every check is informational: "present / missing / weak" with a short
 * explanation. No synthetic scores; the grades are statements of fact.
 */

export type Grade = "good" | "warn" | "missing" | "info";

export interface HeaderCheck {
  name: string;
  grade: Grade;
  value: string | null;
  note: string;
}

export function checkHeaders(headers: Headers, finalUrl: string): HeaderCheck[] {
  const checks: HeaderCheck[] = [];
  const get = (name: string) => headers.get(name);
  const isHttps = finalUrl.startsWith("https:");

  // --- caching ---
  const cacheControl = get("cache-control");
  if (!cacheControl) {
    checks.push({
      name: "Cache-Control",
      grade: "missing",
      value: null,
      note: "No caching policy declared; browsers and CDNs will guess. For HTML this often means no caching at all.",
    });
  } else if (/no-store/.test(cacheControl)) {
    checks.push({
      name: "Cache-Control",
      grade: "info",
      value: cacheControl,
      note: "no-store disables caching entirely: valid for personalized pages, wasteful for static content.",
    });
  } else {
    checks.push({ name: "Cache-Control", grade: "good", value: cacheControl, note: "Caching policy declared." });
  }

  const etag = get("etag");
  const lastModified = get("last-modified");
  checks.push(
    etag || lastModified
      ? {
          name: "Validators (ETag / Last-Modified)",
          grade: "good",
          value: etag ?? lastModified,
          note: "Conditional revalidation supported (304 responses possible).",
        }
      : {
          name: "Validators (ETag / Last-Modified)",
          grade: "missing",
          value: null,
          note: "No validators, so every revalidation is a full re-download.",
        }
  );

  // --- compression ---
  const encoding = get("content-encoding");
  if (encoding && /\b(br|gzip|zstd)\b/.test(encoding)) {
    checks.push({
      name: "Compression (Content-Encoding)",
      grade: "good",
      value: encoding,
      note: `Response compressed with ${encoding}.`,
    });
  } else {
    checks.push({
      name: "Compression (Content-Encoding)",
      grade: "warn",
      value: encoding,
      note:
        "No compression header observed on this response. Note: some servers only compress for certain clients, " +
        "so verify with a browser too.",
    });
  }

  // --- transport security ---
  if (isHttps) {
    const hsts = get("strict-transport-security");
    if (!hsts) {
      checks.push({
        name: "HSTS (Strict-Transport-Security)",
        grade: "missing",
        value: null,
        note: "Without HSTS, first visits can be downgraded to HTTP by an active attacker.",
      });
    } else {
      const maxAge = Number(hsts.match(/max-age=(\d+)/)?.[1] ?? 0);
      checks.push({
        name: "HSTS (Strict-Transport-Security)",
        grade: maxAge >= 15768000 ? "good" : "warn",
        value: hsts,
        note:
          maxAge >= 15768000
            ? "HSTS present with a solid max-age."
            : `HSTS present but max-age is short (${maxAge}s); 6-12 months is typical.`,
      });
    }
  } else {
    checks.push({
      name: "HTTPS",
      grade: "warn",
      value: null,
      note: "Final URL is plain HTTP, so HSTS and modern protocol features do not apply.",
    });
  }

  // --- content security ---
  const csp = get("content-security-policy");
  checks.push(
    csp
      ? {
          name: "Content-Security-Policy",
          grade: "good",
          value: csp.length > 120 ? csp.slice(0, 120) + "…" : csp,
          note: "CSP present (policy quality not evaluated by this tool).",
        }
      : {
          name: "Content-Security-Policy",
          grade: "missing",
          value: null,
          note: "No CSP: script injection has free rein if any XSS exists. Also relevant for tag governance.",
        }
  );

  const xcto = get("x-content-type-options");
  checks.push(
    xcto?.toLowerCase() === "nosniff"
      ? { name: "X-Content-Type-Options", grade: "good", value: xcto, note: "MIME sniffing disabled." }
      : {
          name: "X-Content-Type-Options",
          grade: "missing",
          value: xcto,
          note: "Add `nosniff` to stop browsers second-guessing content types.",
        }
  );

  const frame = get("x-frame-options");
  const frameAncestors = csp?.includes("frame-ancestors");
  checks.push(
    frame || frameAncestors
      ? {
          name: "Clickjacking protection",
          grade: "good",
          value: frame ?? "frame-ancestors (CSP)",
          note: "Framing restricted.",
        }
      : {
          name: "Clickjacking protection",
          grade: "missing",
          value: null,
          note: "Neither X-Frame-Options nor CSP frame-ancestors set; the page can be framed by any site.",
        }
  );

  const referrer = get("referrer-policy");
  checks.push(
    referrer
      ? { name: "Referrer-Policy", grade: "good", value: referrer, note: "Referrer policy declared." }
      : {
          name: "Referrer-Policy",
          grade: "missing",
          value: null,
          note: "Default referrer behavior leaks full URLs to third parties on some browsers.",
        }
  );

  // --- misc informational ---
  const server = get("server");
  if (server) checks.push({ name: "Server", grade: "info", value: server, note: "Server software advertised." });
  const via = get("via") ?? get("x-served-by") ?? get("cf-ray");
  if (via) checks.push({ name: "CDN / proxy", grade: "info", value: via, note: "Response served via a proxy/CDN layer." });

  return checks;
}
