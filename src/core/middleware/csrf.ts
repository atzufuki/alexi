/**
 * CSRF Protection Middleware & Utilities for Alexi
 *
 * Implements Django-style double-submit cookie CSRF protection
 * (`django.middleware.csrf.CsrfViewMiddleware`).
 *
 * Pure TypeScript using Web Crypto (`crypto.getRandomValues`) — works across
 * Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/middleware/csrf
 */

import { BaseMiddleware } from "./types.ts";
import type { MiddlewareClass, NextFunction } from "./types.ts";

// =============================================================================
// Constants
// =============================================================================

/** Default cookie name storing the CSRF token. */
export const CSRF_COOKIE_NAME = "csrftoken";

/** Default HTTP header name carrying the CSRF token (e.g. AJAX / HTMX). */
export const CSRF_HEADER_NAME = "X-CSRFToken";

/** Default HTML form field name carrying the CSRF token. */
export const CSRF_FIELD_NAME = "csrfmiddlewaretoken";

/** HTTP methods considered safe per RFC 9110 (exempt from CSRF checks). */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

// =============================================================================
// Per-request state
// =============================================================================

const _requestCsrfTokens = new WeakMap<Request, string>();
// deno-lint-ignore ban-types
const _csrfExemptViews = new WeakSet<Function>();

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration options for {@link CsrfViewMiddleware} and
 * {@link csrfMiddleware}.
 */
export interface CsrfOptions {
  /**
   * Name of the CSRF cookie.
   * @default "csrftoken"
   */
  cookieName?: string;

  /**
   * Name of the HTTP request header checked for the CSRF token.
   * @default "X-CSRFToken"
   */
  headerName?: string;

  /**
   * Name of the form field checked for the CSRF token.
   * @default "csrfmiddlewaretoken"
   */
  fieldName?: string;

  /**
   * Cookie `Path` attribute.
   * @default "/"
   */
  cookiePath?: string;

  /**
   * Cookie `SameSite` attribute.
   * @default "Lax"
   */
  cookieSameSite?: "Strict" | "Lax" | "None";

  /**
   * Whether to set the `Secure` cookie attribute.
   * @default false
   */
  cookieSecure?: boolean;

  /**
   * Additional trusted origins allowed for cross-origin unsafe requests
   * (mirrors Django's `CSRF_TRUSTED_ORIGINS`).
   */
  trustedOrigins?: string[];

  /**
   * URL path prefixes or regular expressions exempt from CSRF checks
   * (e.g. stateless Bearer-token API endpoints such as `/^\/api\//`).
   */
  exemptPaths?: Array<string | RegExp>;
}

/**
 * Options for standalone {@link verifyCsrfToken}.
 */
export interface CsrfVerifyOptions {
  cookieName?: string;
  headerName?: string;
  fieldName?: string;
  trustedOrigins?: string[];
  /**
   * Pre-extracted form field token, if the caller already parsed the request
   * body (avoids cloning/re-parsing).
   */
  submittedToken?: string | null;
}

/**
 * Result returned by {@link verifyCsrfToken}.
 */
export interface CsrfVerifyResult {
  valid: boolean;
  reason?: string;
}

// =============================================================================
// Token & Cookie Helpers
// =============================================================================

/**
 * Generate a cryptographically random 32-byte (64-char hex) CSRF token.
 */
export function generateCsrfToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Read the CSRF token from the incoming request's `Cookie` header.
 *
 * @param request - Incoming HTTP request.
 * @param cookieName - Cookie name (defaults to `"csrftoken"`).
 * @returns The cookie value, or `null` if absent/empty.
 */
export function getCsrfTokenFromCookie(
  request: Request,
  cookieName: string = CSRF_COOKIE_NAME,
): string | null {
  const cookieHeader = request.headers.get("Cookie") ??
    request.headers.get("cookie");
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    if (name === cookieName) {
      const value = part.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * Return the active CSRF token for `request`.
 *
 * Reuses the cached token for this request if already assigned, otherwise reads
 * the incoming cookie, or generates a fresh token and caches it on the request.
 *
 * @param request - Incoming HTTP request.
 * @param cookieName - Cookie name (defaults to `"csrftoken"`).
 */
export function getCsrfToken(
  request: Request,
  cookieName: string = CSRF_COOKIE_NAME,
): string {
  const existing = _requestCsrfTokens.get(request);
  if (existing) return existing;

  const fromCookie = getCsrfTokenFromCookie(request, cookieName);
  const token = fromCookie ?? generateCsrfToken();
  _requestCsrfTokens.set(request, token);
  (request as unknown as Record<string, unknown>)["csrfToken"] = token;
  return token;
}

/**
 * Build a `Set-Cookie` header value for the CSRF cookie.
 */
export function buildCsrfCookieHeader(
  token: string,
  options: {
    cookieName?: string;
    cookiePath?: string;
    cookieSameSite?: "Strict" | "Lax" | "None";
    cookieSecure?: boolean;
  } = {},
): string {
  const name = options.cookieName ?? CSRF_COOKIE_NAME;
  const path = options.cookiePath ?? "/";
  const sameSite = options.cookieSameSite ?? "Lax";
  const secure = options.cookieSecure ? "; Secure" : "";
  return `${name}=${token}; Path=${path}; SameSite=${sameSite}${secure}`;
}

/**
 * Render an HTML hidden input element for a CSRF token.
 */
export function csrfInputHtml(
  token: string,
  fieldName: string = CSRF_FIELD_NAME,
): string {
  const escapedName = escapeAttr(fieldName);
  const escapedToken = escapeAttr(token);
  return `<input type="hidden" name="${escapedName}" value="${escapedToken}">`;
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

// =============================================================================
// View exemption decorator
// =============================================================================

/**
 * Mark a view function as exempt from {@link CsrfViewMiddleware} validation.
 *
 * Mirrors Django's `@csrf_exempt` decorator.
 */
// deno-lint-ignore ban-types
export function csrfExempt<T extends Function>(view: T): T {
  _csrfExemptViews.add(view);
  return view;
}

/**
 * Check whether a view function has been marked with {@link csrfExempt}.
 */
export function isCsrfExempt(view: unknown): boolean {
  // deno-lint-ignore ban-types
  return typeof view === "function" && _csrfExemptViews.has(view as Function);
}

// =============================================================================
// Verification
// =============================================================================

/**
 * Validate the CSRF token on an incoming HTTP request.
 *
 * Safe methods (`GET`, `HEAD`, `OPTIONS`, `TRACE`) always pass.
 * Unsafe methods require:
 * 1. If an `Origin` header is present, it must match the request origin (or be
 *    listed in `trustedOrigins`).
 * 2. A non-empty CSRF cookie must be present on the request.
 * 3. A matching CSRF token must be submitted in either the `X-CSRFToken` header
 *    or the `csrfmiddlewaretoken` form body field (using constant-time
 *    comparison).
 */
export async function verifyCsrfToken(
  request: Request,
  options: CsrfVerifyOptions = {},
): Promise<CsrfVerifyResult> {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return { valid: true };
  }

  const cookieName = options.cookieName ?? CSRF_COOKIE_NAME;
  const headerName = options.headerName ?? CSRF_HEADER_NAME;
  const fieldName = options.fieldName ?? CSRF_FIELD_NAME;
  const trustedOrigins = options.trustedOrigins ?? [];

  // 1. Origin check (when Origin header is sent by browser)
  const originHeader = request.headers.get("Origin");
  if (originHeader && originHeader !== "null") {
    let requestOrigin: string;
    try {
      requestOrigin = new URL(request.url).origin;
    } catch {
      return { valid: false, reason: "Invalid request URL." };
    }
    if (
      originHeader !== requestOrigin &&
      !trustedOrigins.includes(originHeader)
    ) {
      return { valid: false, reason: "Origin checking failed." };
    }
  } else if (originHeader === "null") {
    return { valid: false, reason: "Origin checking failed." };
  }

  // 2. Cookie token must exist
  const cookieToken = getCsrfTokenFromCookie(request, cookieName);
  if (!cookieToken) {
    return { valid: false, reason: "CSRF cookie not set." };
  }

  // 3. Extract submitted token (header first, then pre-extracted or form body)
  let submittedToken: string | null = request.headers.get(headerName);

  if (!submittedToken && options.submittedToken !== undefined) {
    submittedToken = options.submittedToken;
  }

  if (!submittedToken) {
    const contentType = (request.headers.get("Content-Type") ?? "")
      .toLowerCase();
    try {
      if (contentType.includes("application/x-www-form-urlencoded")) {
        const cloned = request.clone();
        const text = await cloned.text();
        const params = new URLSearchParams(text);
        submittedToken = params.get(fieldName);
      } else if (contentType.includes("multipart/form-data")) {
        const cloned = request.clone();
        const formData = await cloned.formData();
        const fieldVal = formData.get(fieldName);
        submittedToken = typeof fieldVal === "string" ? fieldVal : null;
      }
    } catch {
      // Unparseable body -> treat as missing token
      submittedToken = null;
    }
  }

  if (!submittedToken) {
    return { valid: false, reason: "CSRF token missing." };
  }

  if (!constantTimeEqual(submittedToken, cookieToken)) {
    return { valid: false, reason: "CSRF token incorrect." };
  }

  return { valid: true };
}

// =============================================================================
// CsrfViewMiddleware
// =============================================================================

/**
 * Django-style CSRF protection middleware.
 *
 * Sets a `csrftoken` cookie on responses when absent, attaches `request.csrfToken`
 * for templates (`{% csrf_token %}`), and rejects unsafe HTTP methods
 * (`POST`, `PUT`, `PATCH`, `DELETE`) with `403 Forbidden` unless a matching
 * CSRF token is supplied via the `X-CSRFToken` header or `csrfmiddlewaretoken`
 * form field.
 *
 * @example Add to MIDDLEWARE directly
 * ```ts
 * import { CsrfViewMiddleware } from "@alexi/middleware";
 *
 * export const MIDDLEWARE = [CsrfViewMiddleware];
 * ```
 *
 * @example Configure with options
 * ```ts
 * import { csrfMiddleware } from "@alexi/middleware";
 *
 * export const MIDDLEWARE = [
 *   csrfMiddleware({
 *     trustedOrigins: ["https://app.example.com"],
 *     exemptPaths: [/^\/api\//],
 *   }),
 * ];
 * ```
 */
export class CsrfViewMiddleware extends BaseMiddleware {
  protected options: CsrfOptions;

  constructor(getResponse: NextFunction, options: CsrfOptions = {}) {
    super(getResponse);
    this.options = options;
  }

  private _isPathExempt(pathname: string): boolean {
    const exemptPaths = this.options.exemptPaths;
    if (!exemptPaths || exemptPaths.length === 0) return false;
    return exemptPaths.some((rule) =>
      typeof rule === "string" ? pathname.startsWith(rule) : rule.test(pathname)
    );
  }

  override async call(request: Request): Promise<Response> {
    const cookieName = this.options.cookieName ?? CSRF_COOKIE_NAME;
    const hadCookie = getCsrfTokenFromCookie(request, cookieName) !== null;
    const token = getCsrfToken(request, cookieName);

    const pathname = new URL(request.url).pathname;
    if (
      !SAFE_METHODS.has(request.method.toUpperCase()) &&
      !this._isPathExempt(pathname)
    ) {
      const verification = await verifyCsrfToken(request, {
        cookieName,
        headerName: this.options.headerName,
        fieldName: this.options.fieldName,
        trustedOrigins: this.options.trustedOrigins,
      });

      if (!verification.valid) {
        return new Response(
          `Forbidden (CSRF verification failed: ${verification.reason})`,
          {
            status: 403,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          },
        );
      }
    }

    const response = await this.getResponse(request);

    // Preserve 101 Switching Protocols (WebSocket upgrade) responses verbatim.
    if (response.status === 101) {
      return response;
    }

    // Ensure the client receives the CSRF cookie if it wasn't already set
    if (!hadCookie) {
      const headers = new Headers(response.headers);
      headers.append(
        "Set-Cookie",
        buildCsrfCookieHeader(token, {
          cookieName,
          cookiePath: this.options.cookiePath,
          cookieSameSite: this.options.cookieSameSite,
          cookieSecure: this.options.cookieSecure,
        }),
      );
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    return response;
  }
}

/**
 * Factory function returning a configured {@link CsrfViewMiddleware} class.
 *
 * @param options - CSRF middleware options.
 * @returns A `MiddlewareClass` constructor ready for `MIDDLEWARE`.
 */
export function csrfMiddleware(options: CsrfOptions = {}): MiddlewareClass {
  return class ConfiguredCsrfViewMiddleware extends CsrfViewMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse, options);
    }
  };
}
