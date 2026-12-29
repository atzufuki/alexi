/**
 * View & Middleware Caching Helpers
 *
 * Provides Django-aligned HTTP response caching:
 * - {@link cachePage} view decorator respecting HTTP `Cache-Control`, `Vary`,
 *   `Set-Cookie`, and safe HTTP methods (`GET` / `HEAD`).
 * - {@link cacheControl} and {@link neverCache} response header decorators.
 * - {@link CacheMiddleware} site-wide class-based middleware (instantiated once
 *   at startup per Alexi's `BaseMiddleware` contract).
 *
 * 100% pure TypeScript — zero FFI/npm dependencies.
 *
 * @module @alexi/core/cache/decorators
 */

import {
  BaseMiddleware,
  type MiddlewareClass,
  type NextFunction,
} from "../middleware/types.ts";
import type { View } from "../urls/types.ts";
import { BaseCache, DEFAULT_CACHE_TIMEOUT } from "./base.ts";
import { getCache } from "./setup.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Options for {@link cachePage}.
 */
export interface CachePageOptions {
  /**
   * Cache alias in `CACHES` (default `"default"`) or a direct {@link BaseCache}
   * backend instance.
   *
   * @default "default"
   */
  cache?: string | BaseCache;

  /**
   * Additional key prefix scoped to this cached view.
   *
   * @default ""
   */
  keyPrefix?: string;

  /**
   * Request header names to vary cached responses on (in addition to any `Vary`
   * header emitted by the view itself).
   */
  varyHeaders?: string[];
}

/**
 * Options for {@link CacheMiddleware.configure}.
 */
export interface CacheMiddlewareOptions extends CachePageOptions {
  /**
   * Default cache duration in seconds (`null` = cache forever, `0` = disable).
   *
   * @default 300
   */
  timeout?: number | null;
}

/**
 * Structured `Cache-Control` directives accepted by {@link cacheControl}.
 */
export interface CacheControlDirectives {
  public?: boolean;
  private?: boolean;
  noCache?: boolean;
  noStore?: boolean;
  noTransform?: boolean;
  mustRevalidate?: boolean;
  proxyRevalidate?: boolean;
  immutable?: boolean;
  maxAge?: number;
  sMaxAge?: number;
  staleWhileRevalidate?: number;
  staleIfError?: number;
}

interface CachedResponseRecord {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: Uint8Array;
}

// =============================================================================
// Cache-Control & Vary Helpers
// =============================================================================

/**
 * Parse a `Cache-Control` header string into a lowercase directive map.
 *
 * Directives without values map to `true`; key=value directives map to their
 * unquoted string values.
 *
 * @param header - Raw `Cache-Control` header value (or `null`).
 */
export function parseCacheControl(
  header: string | null,
): Map<string, string | true> {
  const directives = new Map<string, string | true>();
  if (!header) return directives;

  // Match directive tokens with optional =value (quoted or unquoted).
  const regex = /([a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|([^\s,]*)))?/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(header)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3];
    directives.set(name, val !== undefined ? val : true);
  }
  return directives;
}

/**
 * Parse a numeric directive value (e.g. `max-age=60`) as a non-negative number.
 */
function _parseSecondsDirective(
  value: string | true | undefined,
): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

/**
 * Parse a `Vary` header string into normalized lowercase header names.
 */
function _parseVaryHeader(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

/**
 * Merge and deduplicate vary header names in deterministic sorted order.
 */
function _mergeVaryHeaders(
  ...lists: Array<readonly string[] | undefined>
): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const h of list) {
      const normalized = h.trim().toLowerCase();
      if (normalized.length > 0) {
        set.add(normalized);
      }
    }
  }
  return Array.from(set).sort();
}

/**
 * Resolve the configured {@link BaseCache} backend from `options.cache`.
 */
function _resolveBackend(cacheOption?: string | BaseCache): BaseCache {
  if (cacheOption instanceof BaseCache) {
    return cacheOption;
  }
  return getCache(cacheOption ?? "default");
}

/**
 * Build the key used to store learned `Vary` header names for a URL.
 */
function _makeHeaderKey(keyPrefix: string, url: string): string {
  return `views.cache_header.${keyPrefix}.${url}`;
}

/**
 * Build the key used to store a cached HTTP response for a method, URL, and
 * normalized `Vary` header values.
 */
function _makePageKey(
  keyPrefix: string,
  method: string,
  url: string,
  varyHeaderNames: readonly string[],
  request: Request,
): string {
  if (varyHeaderNames.length === 0) {
    return `views.cache_page.${keyPrefix}.${method}.${url}`;
  }
  const varyPairs = varyHeaderNames.map((name) => [
    name,
    request.headers.get(name) ?? "",
  ]);
  return `views.cache_page.${keyPrefix}.${method}.${url}.${
    JSON.stringify(varyPairs)
  }`;
}

/**
 * Reconstruct a fresh Web `Response` from a {@link CachedResponseRecord}.
 */
function _buildCachedResponse(
  record: CachedResponseRecord,
  isHead: boolean,
): Response {
  const headers = new Headers(record.headers);
  const body = isHead ? null : new Uint8Array(record.body);
  return new Response(body, {
    status: record.status,
    statusText: record.statusText,
    headers,
  });
}

/**
 * Format a {@link CacheControlDirectives} object into `Cache-Control` tokens.
 */
function _formatDirectives(
  directives: CacheControlDirectives,
): Array<[string, string | true]> {
  const entries: Array<[string, string | true]> = [];
  if (directives.public) entries.push(["public", true]);
  if (directives.private) entries.push(["private", true]);
  if (directives.noCache) entries.push(["no-cache", true]);
  if (directives.noStore) entries.push(["no-store", true]);
  if (directives.noTransform) entries.push(["no-transform", true]);
  if (directives.mustRevalidate) entries.push(["must-revalidate", true]);
  if (directives.proxyRevalidate) entries.push(["proxy-revalidate", true]);
  if (directives.immutable) entries.push(["immutable", true]);
  if (directives.maxAge !== undefined) {
    entries.push([
      "max-age",
      String(Math.max(0, Math.floor(directives.maxAge))),
    ]);
  }
  if (directives.sMaxAge !== undefined) {
    entries.push([
      "s-maxage",
      String(Math.max(0, Math.floor(directives.sMaxAge))),
    ]);
  }
  if (directives.staleWhileRevalidate !== undefined) {
    entries.push([
      "stale-while-revalidate",
      String(Math.max(0, Math.floor(directives.staleWhileRevalidate))),
    ]);
  }
  if (directives.staleIfError !== undefined) {
    entries.push([
      "stale-if-error",
      String(Math.max(0, Math.floor(directives.staleIfError))),
    ]);
  }
  return entries;
}

/**
 * Patch `Cache-Control` directives onto a `Response`, preserving existing
 * headers and status.
 */
export function patchCacheControl(
  response: Response,
  directives: CacheControlDirectives,
): Response {
  // Preserve 101 Switching Protocols (WebSocket upgrade) responses verbatim.
  if (response.status === 101) {
    return response;
  }

  const headers = new Headers(response.headers);
  const existing = parseCacheControl(headers.get("Cache-Control"));

  for (const [key, value] of _formatDirectives(directives)) {
    existing.set(key, value);
  }

  const serialized = Array.from(existing.entries())
    .map(([k, v]) => (v === true ? k : `${k}=${v}`))
    .join(", ");

  if (serialized.length > 0) {
    headers.set("Cache-Control", serialized);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// =============================================================================
// Shared Page Caching Core
// =============================================================================

async function _handleCachedRequest(
  request: Request,
  produceResponse: () => Response | Promise<Response>,
  timeout: number | null,
  options: CachePageOptions,
): Promise<Response> {
  const method = request.method.toUpperCase();

  // Only safe read methods (GET, HEAD) are eligible for caching.
  if (method !== "GET" && method !== "HEAD") {
    return await produceResponse();
  }

  // Never cache WebSocket upgrade requests.
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return await produceResponse();
  }

  // Disabled timeout (<= 0) skips caching entirely.
  if (timeout !== null && timeout <= 0) {
    return await produceResponse();
  }

  const reqCacheControl = parseCacheControl(
    request.headers.get("Cache-Control"),
  );
  const reqPragma = request.headers.get("Pragma")?.toLowerCase() ?? "";
  const reqNoStore = reqCacheControl.has("no-store");
  const reqMaxAge = _parseSecondsDirective(reqCacheControl.get("max-age"));
  const skipLookup = reqNoStore ||
    reqCacheControl.has("no-cache") ||
    reqMaxAge === 0 ||
    (reqCacheControl.size === 0 && reqPragma.includes("no-cache"));

  const backend = _resolveBackend(options.cache);
  const keyPrefix = options.keyPrefix ?? "";
  const url = request.url;
  const headerKey = _makeHeaderKey(keyPrefix, url);

  // 1. Attempt cache lookup (unless client explicitly bypassed cache).
  if (!skipLookup) {
    const learnedHeaders = await backend.get<string[]>(headerKey);
    const varyNames = _mergeVaryHeaders(
      options.varyHeaders,
      learnedHeaders ?? undefined,
    );

    if (method === "GET") {
      const pageKey = _makePageKey(keyPrefix, "GET", url, varyNames, request);
      const cached = await backend.get<CachedResponseRecord>(pageKey);
      if (cached) {
        return _buildCachedResponse(cached, false);
      }
    } else {
      // HEAD can be served from a cached GET response (with empty body),
      // or from a dedicated HEAD entry.
      const getPageKey = _makePageKey(
        keyPrefix,
        "GET",
        url,
        varyNames,
        request,
      );
      const cachedGet = await backend.get<CachedResponseRecord>(getPageKey);
      if (cachedGet) {
        return _buildCachedResponse(cachedGet, true);
      }
      const headPageKey = _makePageKey(
        keyPrefix,
        "HEAD",
        url,
        varyNames,
        request,
      );
      const cachedHead = await backend.get<CachedResponseRecord>(headPageKey);
      if (cachedHead) {
        return _buildCachedResponse(cachedHead, true);
      }
    }
  }

  // 2. Cache miss (or bypassed): invoke the underlying view / middleware chain.
  const response = await produceResponse();

  // Do not store if request forbade storage or status is not 200 OK.
  if (reqNoStore || response.status !== 200) {
    return response;
  }

  // Security: never cache responses that set cookies.
  if (response.headers.has("Set-Cookie")) {
    return response;
  }

  // Never buffer/cache streaming Server-Sent Events responses.
  if (
    response.headers.get("Content-Type")?.toLowerCase().includes(
      "text/event-stream",
    )
  ) {
    return response;
  }

  // Respect response Cache-Control directives.
  const resCacheControl = parseCacheControl(
    response.headers.get("Cache-Control"),
  );
  if (
    resCacheControl.has("no-store") ||
    resCacheControl.has("no-cache") ||
    resCacheControl.has("private")
  ) {
    return response;
  }

  // Respect Vary: * (uncacheable per RFC 9111).
  const responseVary = _parseVaryHeader(response.headers.get("Vary"));
  if (responseVary.includes("*")) {
    return response;
  }

  // Compute effective TTL respecting response s-maxage / max-age.
  const resSMaxAge = _parseSecondsDirective(resCacheControl.get("s-maxage"));
  const resMaxAge = _parseSecondsDirective(resCacheControl.get("max-age"));
  const responseMaxAge = resSMaxAge ?? resMaxAge;

  if (responseMaxAge !== null && responseMaxAge <= 0) {
    return response;
  }

  let effectiveTimeout: number | null;
  if (timeout === null) {
    effectiveTimeout = responseMaxAge;
  } else if (responseMaxAge !== null) {
    effectiveTimeout = Math.min(timeout, responseMaxAge);
  } else {
    effectiveTimeout = timeout;
  }

  if (effectiveTimeout !== null && effectiveTimeout <= 0) {
    return response;
  }

  // Patch max-age onto response headers if not already present.
  const headers = new Headers(response.headers);
  if (
    effectiveTimeout !== null &&
    !resCacheControl.has("max-age") &&
    !resCacheControl.has("s-maxage")
  ) {
    const existingCC = headers.get("Cache-Control");
    const maxAgeDirective = `max-age=${
      Math.max(0, Math.floor(effectiveTimeout))
    }`;
    headers.set(
      "Cache-Control",
      existingCC ? `${existingCC}, ${maxAgeDirective}` : maxAgeDirective,
    );
  }

  // Materialize response body so it can be stored and also returned cleanly.
  const isHead = method === "HEAD";
  const bodyBytes = isHead
    ? new Uint8Array(0)
    : new Uint8Array(await response.arrayBuffer());

  const varyNames = _mergeVaryHeaders(options.varyHeaders, responseVary);
  if (varyNames.length > 0) {
    await backend.set(headerKey, varyNames, effectiveTimeout);
  }

  const pageKey = _makePageKey(keyPrefix, method, url, varyNames, request);
  const record: CachedResponseRecord = {
    status: response.status,
    statusText: response.statusText,
    headers: Array.from(headers.entries()),
    body: bodyBytes,
  };
  await backend.set(pageKey, record, effectiveTimeout);

  return new Response(isHead ? null : new Uint8Array(bodyBytes), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// =============================================================================
// View Decorators
// =============================================================================

/**
 * Decorator for views that caches `GET` / `HEAD` responses for `timeout`
 * seconds.
 *
 * Mirrors Django's `@cache_page(timeout, *, cache=None, key_prefix=None)`.
 *
 * - Only caches safe `GET` and `HEAD` requests returning HTTP `200`.
 * - Respects request `Cache-Control: no-cache` / `no-store` and `Pragma: no-cache`.
 * - Respects response `Cache-Control` (`no-store`, `no-cache`, `private`,
 *   `max-age`, `s-maxage`), `Set-Cookie`, and `Vary` headers (including `Vary: *`).
 * - Patches `Cache-Control: max-age=<timeout>` onto cached responses when not
 *   already set by the view.
 *
 * @param timeout - Cache TTL in seconds (`null` = cache forever, `<= 0` = no caching).
 * @param options - Optional cache alias/instance, key prefix, and vary headers.
 * @returns A view wrapper function `(view) => cachedView`.
 *
 * @example In a URLconf
 * ```ts
 * import { path } from "@alexi/core/urls";
 * import { cachePage } from "@alexi/core/cache";
 * import { ArticleListView } from "./views.ts";
 *
 * export const urlpatterns = [
 *   path("articles/", cachePage(60 * 15)(ArticleListView.asView())),
 * ];
 * ```
 *
 * @example With a named cache alias and key prefix
 * ```ts
 * const cachedFeed = cachePage(300, {
 *   cache: "pages",
 *   keyPrefix: "rss",
 * })(feedView);
 * ```
 */
export function cachePage(
  timeout: number | null,
  options: CachePageOptions = {},
): (view: View) => View {
  return (view: View): View => {
    return async (
      request: Request,
      params: Record<string, string>,
    ): Promise<Response> => {
      return await _handleCachedRequest(
        request,
        () => view(request, params),
        timeout,
        options,
      );
    };
  };
}

/**
 * Decorator that patches `Cache-Control` directives onto a view's response.
 *
 * Mirrors Django's `@cache_control(...)`.
 *
 * @param directives - Directives to add to the response `Cache-Control` header.
 * @returns A view wrapper function `(view) => decoratedView`.
 *
 * @example
 * ```ts
 * import { cacheControl } from "@alexi/core/cache";
 *
 * const privateView = cacheControl({ private: true, maxAge: 60 })(myView);
 * ```
 */
export function cacheControl(
  directives: CacheControlDirectives,
): (view: View) => View {
  return (view: View): View => {
    return async (
      request: Request,
      params: Record<string, string>,
    ): Promise<Response> => {
      const response = await view(request, params);
      return patchCacheControl(response, directives);
    };
  };
}

/**
 * Decorator that adds `Cache-Control: max-age=0, no-cache, no-store,
 * must-revalidate, private` headers to prevent client and proxy caching.
 *
 * Mirrors Django's `@never_cache`.
 *
 * @param view - The view function to decorate.
 * @returns A wrapped view that emits non-cacheable headers.
 */
export function neverCache(view: View): View {
  return cacheControl({
    maxAge: 0,
    noCache: true,
    noStore: true,
    mustRevalidate: true,
    private: true,
  })(view);
}

// =============================================================================
// Site-Wide Cache Middleware
// =============================================================================

/**
 * Django-style site-wide HTTP response caching middleware.
 *
 * Instantiated **once** at application startup (per Alexi's `BaseMiddleware`
 * contract) and caches eligible `GET` / `HEAD` responses across the entire
 * site using the same `Cache-Control` / `Vary` / `Set-Cookie` rules as
 * {@link cachePage}.
 *
 * @example Default configuration (300s TTL on `"default"` cache)
 * ```ts
 * import { CacheMiddleware } from "@alexi/core/cache";
 *
 * export const MIDDLEWARE = [CacheMiddleware];
 * ```
 *
 * @example Custom timeout and cache alias
 * ```ts
 * import { CacheMiddleware } from "@alexi/core/cache";
 *
 * export const MIDDLEWARE = [
 *   CacheMiddleware.configure({
 *     timeout: 60,
 *     cache: "pages",
 *     keyPrefix: "site",
 *   }),
 * ];
 * ```
 */
export class CacheMiddleware extends BaseMiddleware {
  /** Cache TTL in seconds (`null` = forever). */
  protected readonly _timeout: number | null;

  /** Cache options passed to the shared page-caching engine. */
  protected readonly _options: CachePageOptions;

  /**
   * Construct a {@link CacheMiddleware} instance.
   *
   * @param getResponse - Next layer in the middleware chain.
   * @param options - Optional cache timeout, backend/alias, keyPrefix, and varyHeaders.
   */
  constructor(
    getResponse: NextFunction,
    options: CacheMiddlewareOptions = {},
  ) {
    super(getResponse);
    this._timeout = options.timeout === undefined
      ? DEFAULT_CACHE_TIMEOUT
      : options.timeout;
    this._options = {
      cache: options.cache,
      keyPrefix: options.keyPrefix,
      varyHeaders: options.varyHeaders,
    };
  }

  /**
   * Create a pre-configured {@link CacheMiddleware} subclass for `MIDDLEWARE`
   * in `settings.ts`.
   *
   * @param options - Cache middleware options.
   * @returns A {@link MiddlewareClass} constructor ready for `MIDDLEWARE`.
   */
  static configure(options: CacheMiddlewareOptions): MiddlewareClass {
    return class ConfiguredCacheMiddleware extends CacheMiddleware {
      constructor(getResponse: NextFunction) {
        super(getResponse, options);
      }
    };
  }

  /** @inheritdoc */
  override async call(request: Request): Promise<Response> {
    return await _handleCachedRequest(
      request,
      () => this.getResponse(request),
      this._timeout,
      this._options,
    );
  }
}
