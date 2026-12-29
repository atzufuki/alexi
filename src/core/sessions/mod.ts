/**
 * Alexi's Django-aligned session framework (`@alexi/core/sessions`).
 *
 * Provides:
 * - {@link SessionStore} base interface and 4 built-in backends:
 *   - {@link SignedCookieSessionBackend} (HMAC-SHA256 via Web Crypto + `SECRET_KEY`)
 *   - {@link DenoKVSessionBackend}
 *   - {@link DatabaseSessionBackend} (backed by {@link SessionModel})
 *   - {@link MemorySessionBackend}
 * - {@link Session} per-request session object with `cycleKey()`, `flush()`,
 *   `setExpiry()`, and `accessed`/`modified` tracking.
 * - {@link SessionMiddleware} (instantiated once at startup) attaching
 *   `session` to the unified `RequestContext` ({@link getSession}).
 * - Session-backed auth integration: {@link login}, {@link logout},
 *   {@link getSessionUser}, and {@link SessionAuthentication}.
 *
 * 100% pure TypeScript — zero FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/sessions
 */

import type { AppConfig } from "../apps/mod.ts";

/**
 * App configuration for `@alexi/core/sessions`.
 *
 * Add to `INSTALLED_APPS` in project settings (mirrors
 * `django.contrib.sessions`).
 */
export const SessionsConfig: AppConfig = {
  name: "alexi_sessions",
  verboseName: "Alexi Sessions",
  appPath: new URL("./", import.meta.url).href,
};

// Core types
export type {
  SessionBackendSpec,
  SessionCookieOptions,
  SessionData,
  SessionRecord,
  SessionStore,
} from "./types.ts";

// Session wrapper
export { DEFAULT_SESSION_COOKIE_AGE, Session } from "./session.ts";
export type { SessionOptions } from "./session.ts";

// Backends
export { MemorySessionBackend } from "./backends/memory.ts";
export { SignedCookieSessionBackend } from "./backends/signed_cookie.ts";
export type { SignedCookieSessionOptions } from "./backends/signed_cookie.ts";
export { DenoKVSessionBackend } from "./backends/denokv.ts";
export type { DenoKvLike, DenoKVSessionOptions } from "./backends/denokv.ts";
export { DatabaseSessionBackend, SessionModel } from "./backends/database.ts";
export type { DatabaseSessionOptions } from "./backends/database.ts";

// Middleware & RequestContext accessor
export {
  DEFAULT_SESSION_COOKIE_NAME,
  getSession,
  resolveSessionStore,
  SessionMiddleware,
  sessionMiddleware,
} from "./middleware.ts";
export type { SessionMiddlewareOptions } from "./middleware.ts";

// Session-backed authentication integration
export {
  computeSessionAuthHash,
  getSessionUser,
  login,
  logout,
  SESSION_AUTH_USER_ADMIN_KEY,
  SESSION_AUTH_USER_EMAIL_KEY,
  SESSION_AUTH_USER_HASH_KEY,
  SESSION_AUTH_USER_ID_KEY,
  SessionAuthentication,
  verifySessionAuthHash,
} from "./auth.ts";
export type {
  SessionAuthenticationOptions,
  SessionAuthModelLike,
  SessionLoginUser,
} from "./auth.ts";

// Signing & cookie utilities
export {
  generateSessionKey,
  getCookieValue,
  parseCookieHeader,
  serializeCookie,
  serializeDeleteCookie,
} from "./signing.ts";
export type { SerializeCookieOptions } from "./signing.ts";
