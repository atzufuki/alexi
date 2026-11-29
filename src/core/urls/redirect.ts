/**
 * HTTP Redirect utility for Alexi views.
 *
 * Provides Django-style `redirect()` returning a standard Web Fetch `Response`
 * with HTTP status `302` (Found, temporary — default) or `301` (Moved
 * Permanently, when `{ permanent: true }`) and a `Location` header.
 *
 * Supports both direct URLs/paths (`redirect("/login/")`,
 * `redirect("https://example.com/")`) and named URL reversal against the
 * active `ROOT_URLCONF` (`redirect("blog:detail", { id: 42 })`).
 *
 * @module @alexi/core/urls/redirect
 */

import { getUrlConf, reverse } from "./resolver.ts";
import type { URLPattern } from "./types.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Options for {@link redirect}.
 */
export interface RedirectOptions {
  /**
   * When `true`, returns HTTP `301 Moved Permanently`.
   * When `false` (default), returns HTTP `302 Found`.
   * @default false
   */
  permanent?: boolean;

  /**
   * Optional explicit URL patterns for reversing a named route when no global
   * `ROOT_URLCONF` is active.
   */
  urlpatterns?: URLPattern[];

  /**
   * Optional additional HTTP headers to include on the redirect response.
   */
  headers?: HeadersInit;
}

/**
 * Type alias representing an HTTP redirect `Response`.
 */
export type RedirectResponse = Response;

// ============================================================================
// Helpers
// ============================================================================

function _isRedirectOptions(value: unknown): value is RedirectOptions {
  if (typeof value !== "object" || value === null) return false;
  return (
    "permanent" in value ||
    "urlpatterns" in value ||
    "headers" in value
  );
}

function _looksLikeUrlOrPath(target: string): boolean {
  return (
    target === "" ||
    target.startsWith("/") ||
    target.startsWith("./") ||
    target.startsWith("../") ||
    /^(?:https?:\/\/|mailto:|tel:)/i.test(target)
  );
}

// ============================================================================
// Functions
// ============================================================================

/**
 * Create a standard HTTP `302` (or `301` when `permanent: true`) redirect
 * `Response`, mirroring `django.shortcuts.redirect()`.
 *
 * - Direct path or URL: `redirect("/auth/signin/")`
 * - Permanent redirect: `redirect("/new-page/", { permanent: true })`
 * - Named route reversal: `redirect("blog:detail", { id: 42 })`
 * - Named route with options: `redirect("blog:detail", { id: 42 }, { permanent: true })`
 *
 * Unlike `Response.redirect()`, relative paths (e.g. `"/login/"`) are fully
 * supported without throwing `TypeError: Invalid URL`.
 *
 * @param to - Target URL/path or named route (e.g. `"blog:detail"`).
 * @param paramsOrOptions - Route params for named reversal, or redirect options.
 * @param options - Redirect options when passing route params as second argument.
 * @returns An HTTP `302` or `301` `Response` with the `Location` header set.
 */
export function redirect(
  to: string,
  paramsOrOptions?: Record<string, string | number> | RedirectOptions,
  options?: RedirectOptions,
): Response {
  let params: Record<string, string | number> | undefined;
  let opts: RedirectOptions;

  if (options !== undefined) {
    params = paramsOrOptions as Record<string, string | number> | undefined;
    opts = options;
  } else if (_isRedirectOptions(paramsOrOptions)) {
    opts = paramsOrOptions;
  } else {
    params = paramsOrOptions;
    opts = {};
  }

  let location = to;

  // Attempt named route reversal if `to` doesn't look like a URL/path
  if (!_looksLikeUrlOrPath(to)) {
    const patterns = opts.urlpatterns ?? getUrlConf();
    if (patterns) {
      try {
        location = reverse(to, params ?? {}, patterns);
      } catch (err) {
        // If explicit params were passed, propagate the reversal error
        if (params !== undefined && Object.keys(params).length > 0) {
          throw err;
        }
        // Otherwise treat `to` as a literal relative path
      }
    }
  }

  const headers = new Headers(opts.headers);
  headers.set("Location", location);

  return new Response(null, {
    status: opts.permanent ? 301 : 302,
    headers,
  });
}

/**
 * Check whether a value is an HTTP redirect `Response` (status 300–399 with a
 * `Location` header).
 *
 * @param value - The value to check
 * @returns `true` if `value` is a redirect `Response`
 */
export function isRedirectResponse(value: unknown): value is Response {
  return (
    value instanceof Response &&
    value.status >= 300 &&
    value.status < 400 &&
    value.headers.has("Location")
  );
}
