/**
 * Security Middleware for Alexi
 *
 * Mirrors Django's `django.middleware.security.SecurityMiddleware` and
 * `ALLOWED_HOSTS` host-header validation (`validate_host`).
 *
 * Enforces:
 * - `ALLOWED_HOSTS` validation (returns HTTP 400 for disallowed/invalid `Host` headers)
 * - Optional HTTP → HTTPS redirect (`SECURE_SSL_REDIRECT`)
 * - Security response headers:
 *   - `X-Content-Type-Options: nosniff` (`SECURE_CONTENT_TYPE_NOSNIFF`)
 *   - `Referrer-Policy` (`SECURE_REFERRER_POLICY`)
 *   - `X-Frame-Options` (`X_FRAME_OPTIONS`)
 *   - `Strict-Transport-Security` (`SECURE_HSTS_SECONDS`,
 *     `SECURE_HSTS_INCLUDE_SUBDOMAINS`, `SECURE_HSTS_PRELOAD`)
 *
 * @module @alexi/core/middleware/security
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { BaseMiddleware } from "./types.ts";
import type { MiddlewareClass, NextFunction } from "./types.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration options for {@link SecurityMiddleware} and
 * {@link securityMiddleware}.
 *
 * Any omitted option falls back lazily to the active `@alexi/core/conf`
 * settings (or Django-aligned defaults if settings are not configured).
 */
export interface SecurityOptions {
  /** Allowed `Host` header values. Falls back to `settings.ALLOWED_HOSTS`. */
  allowedHosts?: string[];
  /** Debug mode flag. When `true` and `allowedHosts` is empty, localhost hosts are allowed. */
  debug?: boolean;
  /** Redirect non-HTTPS requests to HTTPS with HTTP 301. Falls back to `settings.SECURE_SSL_REDIRECT`. */
  sslRedirect?: boolean;
  /** HSTS max-age in seconds (0 disables HSTS). Falls back to `settings.SECURE_HSTS_SECONDS`. */
  hstsSeconds?: number;
  /** Include `includeSubDomains` in HSTS header. Falls back to `settings.SECURE_HSTS_INCLUDE_SUBDOMAINS`. */
  hstsIncludeSubdomains?: boolean;
  /** Include `preload` in HSTS header. Falls back to `settings.SECURE_HSTS_PRELOAD`. */
  hstsPreload?: boolean;
  /** Set `X-Content-Type-Options: nosniff`. Falls back to `settings.SECURE_CONTENT_TYPE_NOSNIFF` (`true`). */
  contentTypeNosniff?: boolean;
  /** `Referrer-Policy` header value (or `false` to omit). Falls back to `settings.SECURE_REFERRER_POLICY` (`"same-origin"`). */
  referrerPolicy?: string | false;
  /** `X-Frame-Options` header value (or `false` to omit). Falls back to `settings.X_FRAME_OPTIONS` (`"DENY"`). */
  xFrameOptions?: string | false;
}

/** Django's default `ALLOWED_HOSTS` when `DEBUG = true` and `ALLOWED_HOSTS = []`. */
const DEBUG_DEFAULT_ALLOWED_HOSTS = [".localhost", "127.0.0.1", "[::1]"];

// =============================================================================
// Host Parsing & Validation (mirrors django.http.request.validate_host)
// =============================================================================

/**
 * Extract and normalize the hostname (without port) from a `Host` header or
 * request URL. Returns `null` if the host value is syntactically invalid.
 */
export function extractHost(request: Request): string | null {
  const rawHost = request.headers.get("Host") ?? (() => {
    try {
      return new URL(request.url).host;
    } catch {
      return "";
    }
  })();

  if (!rawHost) return null;

  const trimmed = rawHost.trim();
  // Reject whitespace, path separators, or userinfo injection
  if (/[\s/@\\]/.test(trimmed)) {
    return null;
  }

  let domain: string;
  if (trimmed.startsWith("[")) {
    // IPv6 literal: [::1] or [::1]:8000
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    domain = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx !== -1) {
      domain = trimmed.slice(0, colonIdx);
      const port = trimmed.slice(colonIdx + 1);
      if (!/^\d+$/.test(port)) return null;
    } else {
      domain = trimmed;
    }
  }

  if (!domain) return null;

  // Lowercase and strip trailing FQDN dot (e.g. "example.com." → "example.com")
  return domain.toLowerCase().replace(/\.$/, "");
}

/**
 * Validate a normalized hostname against Django-style `ALLOWED_HOSTS` patterns.
 *
 * Rules (matching `django.http.request.validate_host`):
 * - `"*"` matches any valid host.
 * - A leading dot (e.g. `".example.com"`) matches both `"example.com"` and
 *   any subdomain (`"sub.example.com"`), but NOT `"notexample.com"`.
 * - Any other entry performs an exact case-insensitive match.
 *
 * @param host - Normalized lowercase hostname (without port)
 * @param allowedHosts - List of allowed host patterns
 */
export function validateHost(host: string, allowedHosts: string[]): boolean {
  if (!host) return false;
  const normalizedHost = host.toLowerCase().replace(/\.$/, "");

  for (const rawPattern of allowedHosts) {
    const pattern = rawPattern.toLowerCase().trim();
    if (!pattern) continue;

    if (pattern === "*") {
      return true;
    }

    if (pattern.startsWith(".")) {
      const bare = pattern.slice(1);
      if (normalizedHost === bare || normalizedHost.endsWith(pattern)) {
        return true;
      }
    } else if (normalizedHost === pattern) {
      return true;
    }
  }

  return false;
}

// =============================================================================
// SecurityMiddleware
// =============================================================================

/**
 * Django-style security middleware enforcing `ALLOWED_HOSTS`, optional HTTPS
 * redirection, and secure HTTP response headers.
 *
 * Add to the top of `MIDDLEWARE` in your project settings:
 *
 * ```ts
 * import { SecurityMiddleware } from "@alexi/core/middleware";
 *
 * export const ALLOWED_HOSTS = ["example.com", ".example.com"];
 * export const MIDDLEWARE = [SecurityMiddleware, ...];
 * ```
 */
export class SecurityMiddleware extends BaseMiddleware {
  protected readonly options: SecurityOptions;

  constructor(getResponse: NextFunction, options: SecurityOptions = {}) {
    super(getResponse);
    this.options = options;
  }

  private _isDebug(): boolean {
    if (this.options.debug !== undefined) return this.options.debug;
    if (isSettingsConfigured()) return Boolean(conf.DEBUG);
    return false;
  }

  private _getAllowedHosts(): string[] {
    const configured = this.options.allowedHosts ??
      (isSettingsConfigured() ? (conf.ALLOWED_HOSTS ?? []) : []);

    if (configured.length === 0 && this._isDebug()) {
      return DEBUG_DEFAULT_ALLOWED_HOSTS;
    }

    return configured;
  }

  private _isSecureRequest(request: Request, url: URL): boolean {
    if (url.protocol === "https:" || url.protocol === "wss:") return true;
    const forwarded = request.headers.get("X-Forwarded-Proto");
    const proto = forwarded?.split(",")[0].trim().toLowerCase();
    return proto === "https" || proto === "wss";
  }

  override async call(request: Request): Promise<Response> {
    // 1. Validate Host header against ALLOWED_HOSTS
    const host = extractHost(request);
    const allowedHosts = this._getAllowedHosts();

    if (!host || !validateHost(host, allowedHosts)) {
      return new Response(
        `Bad Request (400): Invalid HTTP_HOST header: '${
          request.headers.get("Host") ?? ""
        }'. You may need to add it to ALLOWED_HOSTS.`,
        {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        },
      );
    }

    const url = new URL(request.url);
    const isSecure = this._isSecureRequest(request, url);

    // 2. Optional HTTP -> HTTPS redirect
    const sslRedirect = this.options.sslRedirect ??
      (isSettingsConfigured() ? Boolean(conf.SECURE_SSL_REDIRECT) : false);

    if (sslRedirect && !isSecure) {
      const httpsUrl = new URL(request.url);
      httpsUrl.protocol = "https:";
      return new Response(null, {
        status: 301,
        headers: { Location: httpsUrl.toString() },
      });
    }

    // 3. Call downstream middleware / view
    const response = await this.getResponse(request);

    // Preserve 101 Switching Protocols (WebSocket upgrade) responses verbatim:
    // Fetch's Response constructor rejects status 101, and Deno requires the
    // exact Response object returned by Deno.upgradeWebSocket().
    if (response.status === 101) {
      return response;
    }

    // 4. Apply security response headers (without clobbering headers already set by views)
    const headers = new Headers(response.headers);
    let modified = false;

    const nosniff = this.options.contentTypeNosniff ??
      (isSettingsConfigured()
        ? (conf.SECURE_CONTENT_TYPE_NOSNIFF ?? true)
        : true);
    if (nosniff && !headers.has("X-Content-Type-Options")) {
      headers.set("X-Content-Type-Options", "nosniff");
      modified = true;
    }

    const referrerPolicy = this.options.referrerPolicy !== undefined
      ? this.options.referrerPolicy
      : (isSettingsConfigured()
        ? (conf.SECURE_REFERRER_POLICY ?? "same-origin")
        : "same-origin");
    if (
      typeof referrerPolicy === "string" &&
      referrerPolicy.length > 0 &&
      !headers.has("Referrer-Policy")
    ) {
      headers.set("Referrer-Policy", referrerPolicy);
      modified = true;
    }

    const xFrameOptions = this.options.xFrameOptions !== undefined
      ? this.options.xFrameOptions
      : (isSettingsConfigured() ? (conf.X_FRAME_OPTIONS ?? "DENY") : "DENY");
    if (
      typeof xFrameOptions === "string" &&
      xFrameOptions.length > 0 &&
      !headers.has("X-Frame-Options")
    ) {
      headers.set("X-Frame-Options", xFrameOptions);
      modified = true;
    }

    const hstsSeconds = this.options.hstsSeconds ??
      (isSettingsConfigured() ? (conf.SECURE_HSTS_SECONDS ?? 0) : 0);
    if (
      hstsSeconds > 0 &&
      isSecure &&
      !headers.has("Strict-Transport-Security")
    ) {
      const includeSubdomains = this.options.hstsIncludeSubdomains ??
        (isSettingsConfigured()
          ? Boolean(conf.SECURE_HSTS_INCLUDE_SUBDOMAINS)
          : false);
      const preload = this.options.hstsPreload ??
        (isSettingsConfigured() ? Boolean(conf.SECURE_HSTS_PRELOAD) : false);

      let hsts = `max-age=${hstsSeconds}`;
      if (includeSubdomains) hsts += "; includeSubDomains";
      if (preload) hsts += "; preload";
      headers.set("Strict-Transport-Security", hsts);
      modified = true;
    }

    if (!modified) {
      return response;
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

/**
 * Factory returning a configured {@link SecurityMiddleware} subclass.
 *
 * @example
 * ```ts
 * import { securityMiddleware } from "@alexi/core/middleware";
 *
 * export const MIDDLEWARE = [
 *   securityMiddleware({
 *     allowedHosts: ["example.com", ".example.com"],
 *     hstsSeconds: 31536000,
 *   }),
 * ];
 * ```
 */
export function securityMiddleware(
  options: SecurityOptions = {},
): MiddlewareClass {
  return class ConfiguredSecurityMiddleware extends SecurityMiddleware {
    constructor(getResponse: NextFunction) {
      super(getResponse, options);
    }
  };
}
