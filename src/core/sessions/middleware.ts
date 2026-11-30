/**
 * Django-aligned `SessionMiddleware` and `getSession(request)` helper.
 *
 * Instantiated once at application startup (following Alexi's `BaseMiddleware`
 * contract). Reads incoming session cookies, loads the session into the unified
 * `RequestContext`, and persists modified/flushed sessions back to the response
 * with `HttpOnly`, `SameSite`, `Secure`, and `Vary: Cookie` headers.
 *
 * @module @alexi/core/sessions/middleware
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { getRequestContext, setRequestContext } from "../context.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";
import { BaseMiddleware } from "../middleware/types.ts";
import type { MiddlewareClass, NextFunction } from "../middleware/types.ts";
import { DatabaseSessionBackend } from "./backends/database.ts";
import { DenoKVSessionBackend } from "./backends/denokv.ts";
import { MemorySessionBackend } from "./backends/memory.ts";
import { SignedCookieSessionBackend } from "./backends/signed_cookie.ts";
import { DEFAULT_SESSION_COOKIE_AGE, Session } from "./session.ts";
import {
  appendResponseHeaders,
  getCookieValue,
  serializeCookie,
  serializeDeleteCookie,
} from "./signing.ts";
import type {
  SessionBackendSpec,
  SessionCookieOptions,
  SessionStore,
} from "./types.ts";

// =============================================================================
// Constants
// =============================================================================

/** Default session cookie name (mirrors Django's `SESSION_COOKIE_NAME`). */
export const DEFAULT_SESSION_COOKIE_NAME = "sessionid";

// =============================================================================
// Options & Store Resolution
// =============================================================================

/**
 * Configuration options for {@link SessionMiddleware},
 * {@link SessionMiddleware.configure}, and {@link sessionMiddleware}.
 */
export interface SessionMiddlewareOptions extends SessionCookieOptions {
  /**
   * Session storage backend instance or built-in backend key
   * (`"signed_cookie"`, `"memory"`, `"denokv"`, `"database"`).
   *
   * When omitted, reads `SESSION_ENGINE` (or `SESSION_BACKEND`) from
   * `@alexi/core/conf`, defaulting to `"signed_cookie"`.
   */
  store?: SessionBackendSpec;
}

function _isSessionStore(value: unknown): value is SessionStore {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as SessionStore).load === "function" &&
    typeof (value as SessionStore).save === "function" &&
    typeof (value as SessionStore).delete === "function" &&
    typeof (value as SessionStore).exists === "function"
  );
}

/**
 * Resolve a {@link SessionBackendSpec} into a concrete {@link SessionStore}
 * instance.
 */
export function resolveSessionStore(spec?: SessionBackendSpec): SessionStore {
  let effective = spec;
  if (effective === undefined && isSettingsConfigured()) {
    const fromConf = (conf as Record<string, unknown>)["SESSION_ENGINE"] ??
      (conf as Record<string, unknown>)["SESSION_BACKEND"];
    if (fromConf !== undefined) {
      effective = fromConf as SessionBackendSpec;
    }
  }

  if (effective === undefined) {
    effective = "signed_cookie";
  }

  if (_isSessionStore(effective)) {
    return effective;
  }

  switch (effective) {
    case "signed_cookie":
      return new SignedCookieSessionBackend();
    case "memory":
      return new MemorySessionBackend();
    case "denokv":
      return new DenoKVSessionBackend();
    case "database":
      return new DatabaseSessionBackend();
    default:
      throw new ImproperlyConfigured(
        `Unknown session backend "${
          String(effective)
        }". Expected "signed_cookie", "memory", "denokv", "database", or a SessionStore instance.`,
      );
  }
}

function _readSetting<T>(key: string, fallback: T): T {
  if (isSettingsConfigured()) {
    const val = (conf as Record<string, unknown>)[key];
    if (val !== undefined) {
      return val as T;
    }
  }
  return fallback;
}

// =============================================================================
// Request Context Accessor
// =============================================================================

/**
 * Retrieve the {@link Session} attached to `request` by
 * {@link SessionMiddleware}, or `undefined` if `SessionMiddleware` has not run.
 */
export function getSession(request: Request): Session | undefined {
  return getRequestContext(request).session;
}

// =============================================================================
// SessionMiddleware
// =============================================================================

/**
 * Django-style session middleware.
 *
 * Instantiated **once** at startup. On each request it:
 * 1. Reads the session cookie (`SESSION_COOKIE_NAME`, default `"sessionid"`).
 * 2. Loads the session into the unified `RequestContext` (accessible via
 *    {@link getSession} and `request.session`).
 * 3. Runs the downstream middleware/view.
 * 4. Patches `Vary: Cookie` if the session was accessed.
 * 5. Saves modified sessions (or deletes the cookie after `flush()`) with
 *    `HttpOnly`, `SameSite`, `Secure`, `Path`, `Domain`, and `Max-Age`.
 *
 * @example Using global settings
 * ```ts
 * import { SessionMiddleware } from "@alexi/core/sessions";
 *
 * export const MIDDLEWARE = [
 *   SessionMiddleware,
 * ];
 * ```
 *
 * @example Configuring explicitly
 * ```ts
 * import { SessionMiddleware, MemorySessionBackend } from "@alexi/core/sessions";
 *
 * export const MIDDLEWARE = [
 *   SessionMiddleware.configure({
 *     store: new MemorySessionBackend(),
 *     cookieSecure: true,
 *     cookieSameSite: "Lax",
 *   }),
 * ];
 * ```
 */
export class SessionMiddleware extends BaseMiddleware {
  protected static _defaultOptions: SessionMiddlewareOptions = {};

  protected readonly options: SessionMiddlewareOptions;
  private _store: SessionStore | null = null;

  constructor(
    getResponse: NextFunction,
    options?: SessionMiddlewareOptions,
  ) {
    super(getResponse);
    const Ctor = this.constructor as typeof SessionMiddleware;
    this.options = { ...Ctor._defaultOptions, ...(options ?? {}) };
  }

  /**
   * Return a configured subclass of {@link SessionMiddleware} ready to drop
   * into `MIDDLEWARE`.
   */
  static configure(
    options: SessionMiddlewareOptions,
  ): typeof SessionMiddleware {
    class ConfiguredSessionMiddleware extends SessionMiddleware {
      protected static override _defaultOptions: SessionMiddlewareOptions =
        options;
    }
    return ConfiguredSessionMiddleware;
  }

  private _getStore(): SessionStore {
    if (!this._store) {
      this._store = resolveSessionStore(this.options.store);
    }
    return this._store;
  }

  /**
   * Return the active {@link SessionStore} backing this middleware instance.
   */
  getStore(): SessionStore {
    return this._getStore();
  }

  /**
   * Return the resolved session cookie name for this middleware instance.
   */
  getCookieName(): string {
    return this.options.cookieName ??
      _readSetting<string>("SESSION_COOKIE_NAME", DEFAULT_SESSION_COOKIE_NAME);
  }

  override async call(request: Request): Promise<Response> {
    const store = this._getStore();

    const cookieName = this.options.cookieName ??
      _readSetting<string>("SESSION_COOKIE_NAME", DEFAULT_SESSION_COOKIE_NAME);
    const cookieAge = this.options.cookieAge ??
      _readSetting<number>("SESSION_COOKIE_AGE", DEFAULT_SESSION_COOKIE_AGE);
    const cookiePath = this.options.cookiePath ??
      _readSetting<string>("SESSION_COOKIE_PATH", "/");
    const cookieDomain = this.options.cookieDomain ??
      _readSetting<string | undefined>("SESSION_COOKIE_DOMAIN", undefined);
    const cookieSecure = this.options.cookieSecure ??
      _readSetting<boolean>("SESSION_COOKIE_SECURE", false);
    const cookieHttpOnly = this.options.cookieHttpOnly ??
      _readSetting<boolean>("SESSION_COOKIE_HTTPONLY", true);
    const cookieSameSite = this.options.cookieSameSite ??
      _readSetting<"Strict" | "Lax" | "None">("SESSION_COOKIE_SAMESITE", "Lax");
    const expireAtBrowserClose = this.options.expireAtBrowserClose ??
      _readSetting<boolean>("SESSION_EXPIRE_AT_BROWSER_CLOSE", false);
    const saveEveryRequest = this.options.saveEveryRequest ??
      _readSetting<boolean>("SESSION_SAVE_EVERY_REQUEST", false);

    const incomingCookie = getCookieValue(request, cookieName);
    const session = new Session({
      store,
      sessionKey: incomingCookie,
      defaultExpiryAge: cookieAge,
      defaultExpireAtBrowserClose: expireAtBrowserClose,
    });

    if (incomingCookie !== null) {
      await session.load();
    }

    setRequestContext(request, { session });
    (request as unknown as Record<string, unknown>)["session"] = session;

    const response = await this.getResponse(request);

    const vary = session.accessed ? ["Cookie"] : undefined;
    let setCookie: string | undefined;

    if (session.isFlushed && session.isEmpty()) {
      // Session was flushed — clear the browser cookie if one was sent
      if (incomingCookie !== null) {
        setCookie = serializeDeleteCookie(cookieName, {
          path: cookiePath,
          domain: cookieDomain,
          httpOnly: cookieHttpOnly,
          secure: cookieSecure,
          sameSite: cookieSameSite,
        });
      }
    } else if (
      response.status !== 500 &&
      (session.modified || (saveEveryRequest && !session.isEmpty()))
    ) {
      const cookieValue = await session.save();
      const browserClose = session.getExpireAtBrowserClose();
      const maxAge = browserClose ? undefined : session.getExpiryAge();
      const expires = maxAge !== undefined
        ? new Date(Date.now() + maxAge * 1000)
        : undefined;

      setCookie = serializeCookie(cookieName, cookieValue, {
        path: cookiePath,
        domain: cookieDomain,
        maxAge,
        expires,
        httpOnly: cookieHttpOnly,
        secure: cookieSecure,
        sameSite: cookieSameSite,
      });
    }

    if (setCookie !== undefined || vary !== undefined) {
      return appendResponseHeaders(response, { setCookie, vary });
    }

    return response;
  }
}

/**
 * Factory function returning a configured {@link SessionMiddleware} class
 * ready for `MIDDLEWARE`.
 */
export function sessionMiddleware(
  options: SessionMiddlewareOptions = {},
): MiddlewareClass {
  return SessionMiddleware.configure(options);
}
