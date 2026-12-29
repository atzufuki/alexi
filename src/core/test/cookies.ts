/**
 * Persistent RFC 6265-compliant cookie jar for {@link TestClient}.
 *
 * Tracks cookies across HTTP requests, parses `Set-Cookie` response headers
 * (including `Path`, `Domain`, `Max-Age`, `Expires`, `Secure`, `HttpOnly`, and
 * `SameSite` attributes), removes expired/deleted cookies, and serializes
 * matching `Cookie` request headers.
 *
 * 100% pure TypeScript — works across Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/test/cookies
 */

// =============================================================================
// Types
// =============================================================================

/**
 * A single cookie stored inside {@link CookieJar}.
 */
export interface StoredCookie {
  /** Cookie name. */
  name: string;
  /** Cookie value. */
  value: string;
  /** Cookie `Path` attribute (defaults to `"/"`). */
  path: string;
  /** Optional cookie `Domain` attribute (lowercased, without leading dot). */
  domain?: string;
  /** Expiration timestamp, if set via `Max-Age` or `Expires`. */
  expires?: Date;
  /** Whether the cookie carries the `Secure` attribute. */
  secure: boolean;
  /** Whether the cookie carries the `HttpOnly` attribute. */
  httpOnly: boolean;
  /** Optional `SameSite` attribute. */
  sameSite?: "Strict" | "Lax" | "None";
}

/**
 * Options accepted by {@link CookieJar.set}.
 */
export interface SetCookieOptions {
  /** Cookie `Path` attribute (defaults to `"/"`). */
  path?: string;
  /** Cookie `Domain` attribute. */
  domain?: string;
  /** Cookie `Max-Age` in seconds. Values `<= 0` delete the cookie. */
  maxAge?: number;
  /** Cookie `Expires` timestamp. Past dates delete the cookie. */
  expires?: Date;
  /** Set `Secure` attribute. @default false */
  secure?: boolean;
  /** Set `HttpOnly` attribute. @default false */
  httpOnly?: boolean;
  /** Set `SameSite` attribute. */
  sameSite?: "Strict" | "Lax" | "None";
}

// =============================================================================
// Internal Helpers
// =============================================================================

/**
 * Extract all `Set-Cookie` header strings from a `Response`.
 *
 * Uses the Fetch standard `Headers.prototype.getSetCookie()` so multiple
 * `Set-Cookie` headers with commas in `Expires` dates are never corrupted.
 */
export function extractSetCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const combined = headers.get("set-cookie");
  return combined ? [combined] : [];
}

/**
 * Parse a single `Set-Cookie` header line into a {@link StoredCookie} plus an
 * explicit `deleted` flag when `Max-Age <= 0` or `Expires` is in the past.
 */
export function parseSetCookieHeader(
  headerValue: string,
  now: number = Date.now(),
): { cookie: StoredCookie; deleted: boolean } | null {
  const segments = headerValue.split(";").map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return null;

  const first = segments[0];
  const eqIndex = first.indexOf("=");
  if (eqIndex <= 0) return null;

  const name = first.slice(0, eqIndex).trim();
  if (!name) return null;
  const value = first.slice(eqIndex + 1).trim();

  let path = "/";
  let domain: string | undefined;
  let expires: Date | undefined;
  let maxAgeSeen = false;
  let deleted = false;
  let secure = false;
  let httpOnly = false;
  let sameSite: "Strict" | "Lax" | "None" | undefined;

  for (let i = 1; i < segments.length; i++) {
    const attr = segments[i];
    const attrEq = attr.indexOf("=");
    const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq))
      .trim()
      .toLowerCase();
    const attrVal = attrEq === -1 ? "" : attr.slice(attrEq + 1).trim();

    switch (attrName) {
      case "path": {
        if (attrVal.startsWith("/")) {
          path = attrVal;
        }
        break;
      }
      case "domain": {
        if (attrVal) {
          domain = attrVal.replace(/^\./, "").toLowerCase();
        }
        break;
      }
      case "max-age": {
        const seconds = Number(attrVal);
        if (!Number.isNaN(seconds)) {
          maxAgeSeen = true;
          if (seconds <= 0) {
            deleted = true;
            expires = new Date(0);
          } else {
            deleted = false;
            expires = new Date(now + seconds * 1000);
          }
        }
        break;
      }
      case "expires": {
        // RFC 6265 §5.3: Max-Age takes precedence over Expires
        if (!maxAgeSeen && attrVal) {
          const parsed = new Date(attrVal);
          if (!Number.isNaN(parsed.getTime())) {
            expires = parsed;
            if (parsed.getTime() <= now) {
              deleted = true;
            }
          }
        }
        break;
      }
      case "secure": {
        secure = true;
        break;
      }
      case "httponly": {
        httpOnly = true;
        break;
      }
      case "samesite": {
        const lower = attrVal.toLowerCase();
        if (lower === "strict") sameSite = "Strict";
        else if (lower === "lax") sameSite = "Lax";
        else if (lower === "none") sameSite = "None";
        break;
      }
    }
  }

  return {
    cookie: {
      name,
      value,
      path,
      ...(domain !== undefined ? { domain } : {}),
      ...(expires !== undefined ? { expires } : {}),
      secure,
      httpOnly,
      ...(sameSite !== undefined ? { sameSite } : {}),
    },
    deleted,
  };
}

function _pathMatches(requestPath: string, cookiePath: string): boolean {
  if (cookiePath === "/" || requestPath === cookiePath) return true;
  if (cookiePath.endsWith("/")) {
    return requestPath.startsWith(cookiePath);
  }
  return requestPath.startsWith(`${cookiePath}/`);
}

function _domainMatches(requestHost: string, cookieDomain?: string): boolean {
  if (!cookieDomain) return true;
  const host = requestHost.toLowerCase();
  return host === cookieDomain || host.endsWith(`.${cookieDomain}`);
}

// =============================================================================
// CookieJar
// =============================================================================

/**
 * Persistent in-memory cookie jar used by {@link TestClient}.
 */
export class CookieJar {
  private readonly _cookies: Map<string, StoredCookie> = new Map();

  /**
   * Return the current string value of cookie `name`, or `undefined` if absent
   * or expired.
   */
  get(name: string): string | undefined {
    const cookie = this.getCookie(name);
    return cookie?.value;
  }

  /**
   * Return the full {@link StoredCookie} metadata for `name`, or `undefined`
   * if absent or expired.
   */
  getCookie(name: string): StoredCookie | undefined {
    const cookie = this._cookies.get(name);
    if (!cookie) return undefined;
    if (cookie.expires && cookie.expires.getTime() <= Date.now()) {
      this._cookies.delete(name);
      return undefined;
    }
    return { ...cookie };
  }

  /**
   * Set (or update) a cookie in the jar.
   *
   * Passing `maxAge <= 0` or an `expires` date in the past deletes the cookie.
   */
  set(name: string, value: string, options: SetCookieOptions = {}): void {
    const now = Date.now();
    let expires = options.expires;

    if (options.maxAge !== undefined) {
      if (options.maxAge <= 0) {
        this._cookies.delete(name);
        return;
      }
      expires = new Date(now + options.maxAge * 1000);
    } else if (expires && expires.getTime() <= now) {
      this._cookies.delete(name);
      return;
    }

    const domain = options.domain
      ? options.domain.replace(/^\./, "").toLowerCase()
      : undefined;

    this._cookies.set(name, {
      name,
      value,
      path: options.path ?? "/",
      ...(domain !== undefined ? { domain } : {}),
      ...(expires !== undefined ? { expires } : {}),
      secure: options.secure ?? false,
      httpOnly: options.httpOnly ?? false,
      ...(options.sameSite !== undefined ? { sameSite: options.sameSite } : {}),
    });
  }

  /**
   * Remove cookie `name` from the jar.
   *
   * @returns `true` if the cookie existed and was removed.
   */
  delete(name: string): boolean {
    return this._cookies.delete(name);
  }

  /**
   * Return `true` if cookie `name` is present and not expired.
   */
  has(name: string): boolean {
    return this.getCookie(name) !== undefined;
  }

  /**
   * Remove all cookies from the jar.
   */
  clear(): void {
    this._cookies.clear();
  }

  /**
   * Number of active (non-expired) cookies currently stored.
   */
  get size(): number {
    this._pruneExpired();
    return this._cookies.size;
  }

  /**
   * Return a plain `{ [name]: value }` snapshot of all active cookies.
   */
  toRecord(): Record<string, string> {
    this._pruneExpired();
    const record: Record<string, string> = {};
    for (const [name, cookie] of this._cookies) {
      record[name] = cookie.value;
    }
    return record;
  }

  /**
   * Update the jar from all `Set-Cookie` headers on `response`.
   *
   * @returns A map of cookie names to values parsed from this response
   *   (deleted cookies are omitted).
   */
  updateFromResponse(response: Response): Record<string, string> {
    const responseCookies: Record<string, string> = {};
    const now = Date.now();
    const setCookies = extractSetCookieHeaders(response.headers);

    for (const header of setCookies) {
      const parsed = parseSetCookieHeader(header, now);
      if (!parsed) continue;

      if (parsed.deleted) {
        this._cookies.delete(parsed.cookie.name);
      } else {
        this._cookies.set(parsed.cookie.name, parsed.cookie);
        responseCookies[parsed.cookie.name] = parsed.cookie.value;
      }
    }

    return responseCookies;
  }

  /**
   * Serialize all cookies matching `url` into a `Cookie` header string,
   * optionally merged with an explicit caller-supplied `Cookie` header
   * (caller cookies take precedence on name collisions).
   */
  buildCookieHeader(url: URL, explicitCookieHeader?: string | null): string {
    this._pruneExpired();

    const pairs = new Map<string, string>();
    const isHttps = url.protocol === "https:";

    for (const cookie of this._cookies.values()) {
      if (cookie.secure && !isHttps) continue;
      if (!_pathMatches(url.pathname, cookie.path)) continue;
      if (!_domainMatches(url.hostname, cookie.domain)) continue;
      pairs.set(cookie.name, cookie.value);
    }

    if (explicitCookieHeader) {
      for (const part of explicitCookieHeader.split(";")) {
        const eqIndex = part.indexOf("=");
        if (eqIndex <= 0) continue;
        const name = part.slice(0, eqIndex).trim();
        if (!name) continue;
        const value = part.slice(eqIndex + 1).trim();
        pairs.set(name, value);
      }
    }

    const serialized: string[] = [];
    for (const [name, value] of pairs) {
      serialized.push(`${name}=${value}`);
    }
    return serialized.join("; ");
  }

  /** Remove expired cookies from the internal map. */
  private _pruneExpired(): void {
    const now = Date.now();
    for (const [name, cookie] of this._cookies) {
      if (cookie.expires && cookie.expires.getTime() <= now) {
        this._cookies.delete(name);
      }
    }
  }
}
