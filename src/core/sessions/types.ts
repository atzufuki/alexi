/**
 * Core interfaces and types for Alexi's session framework.
 *
 * Mirrors Django's `django.contrib.sessions` backend contract while staying
 * 100% pure TypeScript and isomorphic across Deno, Deno Deploy, and Service
 * Workers.
 *
 * @module @alexi/core/sessions/types
 */

/**
 * Plain JSON-serializable dictionary of values stored inside a session.
 */
export type SessionData = Record<string, unknown>;

/**
 * Persisted session record used by server-side session backends.
 */
export interface SessionRecord {
  /** Session payload data. */
  data: SessionData;
  /** Expiration timestamp in Unix milliseconds. */
  expiresAt: number;
}

/**
 * Base interface implemented by all Alexi session storage backends.
 *
 * Both server-side backends (`MemorySessionBackend`, `DenoKVSessionBackend`,
 * `DatabaseSessionBackend`) and stateless cookie backends
 * (`SignedCookieSessionBackend`) implement this contract:
 *
 * - For server-side backends, `save()` stores the session under `sessionKey`
 *   and returns `sessionKey` as the cookie value.
 * - For `SignedCookieSessionBackend`, `save()` encodes and signs the session
 *   payload with HMAC-SHA256 and returns the signed token as the cookie value.
 */
export interface SessionStore {
  /**
   * Load session data for the given session key or signed cookie token.
   *
   * Returns `null` when the session does not exist, has expired, or fails
   * cryptographic verification.
   */
  load(sessionKey: string): Promise<SessionData | null>;

  /**
   * Optional variant of {@link load} for stateless backends (such as
   * `SignedCookieSessionBackend`) whose cookie value wraps a separate logical
   * session identifier. Returns both the decoded session data and the logical
   * `sessionKey` to keep on the `Session` instance for subsequent saves.
   */
  loadWithKey?(
    sessionKey: string,
  ): Promise<{ data: SessionData; sessionKey: string } | null>;

  /**
   * Persist session data with a TTL of `maxAgeSeconds` and return the cookie
   * value to emit in the `Set-Cookie` header.
   */
  save(
    sessionKey: string,
    data: SessionData,
    maxAgeSeconds: number,
  ): Promise<string>;

  /**
   * Delete the session entry from the backend store (no-op for stateless
   * cookie backends).
   */
  delete(sessionKey: string): Promise<void>;

  /**
   * Check whether a valid, non-expired session exists for `sessionKey`.
   */
  exists(sessionKey: string): Promise<boolean>;

  /**
   * Optional cleanup method to purge expired sessions from the backing store.
   */
  clearExpired?(): Promise<void>;
}

/**
 * Valid values for `SESSION_ENGINE` / `SESSION_BACKEND` in settings or
 * `SessionMiddleware` options.
 *
 * - `"signed_cookie"` — {@link SignedCookieSessionBackend} (stateless HMAC-SHA256 cookies)
 * - `"memory"` — {@link MemorySessionBackend} (in-memory process store)
 * - `"denokv"` — {@link DenoKVSessionBackend} (Deno KV store)
 * - `"database"` — {@link DatabaseSessionBackend} (Alexi ORM `SessionModel` table)
 * - Or any pre-constructed {@link SessionStore} instance.
 */
export type SessionBackendSpec =
  | "signed_cookie"
  | "memory"
  | "denokv"
  | "database"
  | SessionStore;

/**
 * Cookie and lifecycle options for {@link SessionMiddleware}.
 */
export interface SessionCookieOptions {
  /**
   * Name of the session cookie.
   * Mirrors Django's `SESSION_COOKIE_NAME`.
   * @default "sessionid"
   */
  cookieName?: string;

  /**
   * Session lifetime in seconds.
   * Mirrors Django's `SESSION_COOKIE_AGE`.
   * @default 1209600 (2 weeks)
   */
  cookieAge?: number;

  /**
   * Cookie `Path` attribute.
   * Mirrors Django's `SESSION_COOKIE_PATH`.
   * @default "/"
   */
  cookiePath?: string;

  /**
   * Cookie `Domain` attribute.
   * Mirrors Django's `SESSION_COOKIE_DOMAIN`.
   */
  cookieDomain?: string;

  /**
   * Whether to set the `Secure` cookie attribute.
   * Mirrors Django's `SESSION_COOKIE_SECURE`.
   * @default false
   */
  cookieSecure?: boolean;

  /**
   * Whether to set the `HttpOnly` cookie attribute.
   * Mirrors Django's `SESSION_COOKIE_HTTPONLY`.
   * @default true
   */
  cookieHttpOnly?: boolean;

  /**
   * Cookie `SameSite` attribute.
   * Mirrors Django's `SESSION_COOKIE_SAMESITE`.
   * @default "Lax"
   */
  cookieSameSite?: "Strict" | "Lax" | "None";

  /**
   * When `true`, omit `Max-Age`/`Expires` so the session cookie expires when
   * the user closes their browser.
   * Mirrors Django's `SESSION_EXPIRE_AT_BROWSER_CLOSE`.
   * @default false
   */
  expireAtBrowserClose?: boolean;

  /**
   * When `true`, save the session and refresh the cookie on every request
   * (rolling expiry) whenever the session is non-empty.
   * Mirrors Django's `SESSION_SAVE_EVERY_REQUEST`.
   * @default false
   */
  saveEveryRequest?: boolean;
}
