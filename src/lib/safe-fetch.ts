/**
 * Hardened HTTP client used by every tool.
 *
 *  - validates the target (and every redirect hop) with url-guard
 *  - follows at most MAX_REDIRECTS redirects manually
 *  - enforces a wall-clock timeout via AbortController
 *  - caps how many bytes it will read from the body
 *  - optionally enforces an expected content-type family
 */
import { assertResolvesPublic, assertSafeUrl, UrlGuardError } from "./url-guard.js";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_REDIRECTS = 5;
const USER_AGENT = "Mozilla/5.0 (compatible; webaudit-mcp/0.1)";

export class FetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchError";
  }
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** e.g. "html" requires a text/html-ish content type; undefined accepts anything */
  expect?: "html";
  method?: "GET" | "HEAD";
}

export interface SafeFetchResult {
  /** Final URL after redirects */
  url: string;
  status: number;
  headers: Headers;
  /** Body text (empty for HEAD). Truncated at maxBytes if the server sent more. */
  body: string;
  /** Bytes actually read from the wire (after decompression) */
  bytesRead: number;
  /** True when the body hit the maxBytes cap and was truncated */
  truncated: boolean;
  redirects: string[];
}

function looksLikeHtml(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("text/html") || ct.includes("application/xhtml+xml") || ct === "";
}

/** Read a response body up to maxBytes; returns the text and whether it was truncated. */
async function readCapped(
  res: Response,
  maxBytes: number
): Promise<{ text: string; bytesRead: number; truncated: boolean }> {
  if (!res.body) return { text: "", bytesRead: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      const keep = value.byteLength - (received - maxBytes);
      if (keep > 0) chunks.push(value.subarray(0, keep));
      received = maxBytes;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), bytesRead: received, truncated };
}

/**
 * Fetch a URL with SSRF guards, timeout, redirect re-validation, and a byte cap.
 * Throws UrlGuardError or FetchError with actionable messages — callers convert
 * these into structured MCP tool errors.
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const method = options.method ?? "GET";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const redirects: string[] = [];

  try {
    let currentUrl = assertSafeUrl(rawUrl);
    await assertResolvesPublic(currentUrl);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await fetch(currentUrl, {
          method,
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            "accept-language": "en",
          },
        });
      } catch (err) {
        if (controller.signal.aborted) {
          throw new FetchError(
            `Request to ${currentUrl} timed out after ${timeoutMs / 1000}s. The site may be slow or unreachable.`
          );
        }
        const cause = err instanceof Error ? (err.cause as Error | undefined)?.message ?? err.message : String(err);
        throw new FetchError(`Could not connect to ${currentUrl}: ${cause}`);
      }

      // Handle redirects manually so every hop is re-validated
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) {
          throw new FetchError(`${currentUrl} answered ${res.status} without a Location header.`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new FetchError(`Too many redirects (more than ${MAX_REDIRECTS}) starting from ${rawUrl}.`);
        }
        res.body?.cancel().catch(() => {});
        const nextUrl = assertSafeUrl(new URL(location, currentUrl).toString());
        await assertResolvesPublic(nextUrl);
        redirects.push(nextUrl.toString());
        currentUrl = nextUrl;
        continue;
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (options.expect === "html" && res.status < 400 && !looksLikeHtml(contentType)) {
        res.body?.cancel().catch(() => {});
        throw new FetchError(
          `${currentUrl} returned "${contentType || "unknown"}" instead of an HTML page. ` +
            `This tool audits HTML documents — check that the URL points at a web page, not a file or API.`
        );
      }

      const { text, bytesRead, truncated } =
        method === "HEAD" ? { text: "", bytesRead: 0, truncated: false } : await readCapped(res, maxBytes);

      return {
        url: currentUrl.toString(),
        status: res.status,
        headers: res.headers,
        body: text,
        bytesRead,
        truncated,
        redirects,
      };
    }
    // Unreachable, loop either returns or throws
    throw new FetchError(`Failed to fetch ${rawUrl}.`);
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof FetchError) && !(err instanceof UrlGuardError)) {
      throw new FetchError(
        `Request to ${rawUrl} timed out after ${timeoutMs / 1000}s. The site may be slow or unreachable.`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
