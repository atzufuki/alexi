/**
 * Per-request `Session` wrapper class for Alexi.
 *
 * Mirrors Django's `django.contrib.sessions.backends.base.SessionBase`:
 * - Synchronous `get()`, `set()`, `delete()`, `has()`, `keys()`, `clear()`,
 *   `setExpiry()`, `isEmpty()` once loaded by `SessionMiddleware`.
 * - Asynchronous `load()`, `save()`, `flush()`, and `cycleKey()`.
 * - Tracks `accessed` (for `Vary: Cookie`) and `modified` (to avoid redundant
 *   writes and `Set-Cookie` headers when unchanged).
 *
 * @module @alexi/core/sessions/session
 */

import { generateSessionKey } from "./signing.ts";
import type { SessionData, SessionStore } from "./types.ts";

/** Default session lifetime in seconds (2 weeks, matching Django). */
export const DEFAULT_SESSION_COOKIE_AGE = 1_209_600;

/** Internal key storing per-session expiry override (seconds or 0 for browser close). */
const EXPIRY_AGE_KEY = "_session_expiry";

/**
 * Options for constructing a {@link Session} instance.
 */
export interface SessionOptions {
  /** Backing session store implementation. */
  store: SessionStore;
  /** Existing session key or signed cookie value from the incoming request. */
  sessionKey?: string | null;
  /** Default session age in seconds (defaults to `1209600`). */
  defaultExpiryAge?: number;
  /** Default browser-close expiration setting (defaults to `false`). */
  defaultExpireAtBrowserClose?: boolean;
}

/**
 * Per-request session object attached to `RequestContext` by
 * {@link SessionMiddleware} and retrieved via {@link getSession}.
 */
export class Session {
  private readonly _store: SessionStore;
  private _sessionKey: string | null;
  private _data: SessionData = {};
  private _loaded = false;
  private _accessed = false;
  private _modified = false;
  private _flushed = false;
  private _cookieValue: string | null = null;
  private readonly _defaultExpiryAge: number;
  private readonly _defaultExpireAtBrowserClose: boolean;

  constructor(options: SessionOptions) {
    this._store = options.store;
    this._sessionKey = options.sessionKey ?? null;
    this._defaultExpiryAge = options.defaultExpiryAge ??
      DEFAULT_SESSION_COOKIE_AGE;
    this._defaultExpireAtBrowserClose = options.defaultExpireAtBrowserClose ??
      false;
  }

  /**
   * The current session key (or `null` if no session exists yet).
   */
  get sessionKey(): string | null {
    return this._sessionKey;
  }

  /**
   * Whether the session has been accessed (read or written) during this
   * request. Used by `SessionMiddleware` to add `Vary: Cookie`.
   */
  get accessed(): boolean {
    return this._accessed;
  }

  /**
   * Whether the session has been modified during this request and needs to be
   * saved by `SessionMiddleware`.
   */
  get modified(): boolean {
    return this._modified;
  }

  set modified(value: boolean) {
    this._modified = value;
  }

  /**
   * Whether `flush()` was called and no new data has been written since.
   * Used by `SessionMiddleware` to expire the session cookie on the response.
   */
  get isFlushed(): boolean {
    return this._flushed;
  }

  /**
   * The most recent cookie value produced by `save()`, if any.
   * @internal
   */
  get savedCookieValue(): string | null {
    return this._cookieValue;
  }

  /**
   * Load session data from the backing store.
   *
   * Called automatically by `SessionMiddleware` when a session cookie is
   * present on the incoming request. Idempotent once loaded.
   */
  async load(): Promise<SessionData> {
    if (this._loaded) {
      return this._data;
    }
    this._loaded = true;
    if (!this._sessionKey) {
      this._data = {};
      return this._data;
    }

    if (this._store.loadWithKey) {
      const loaded = await this._store.loadWithKey(this._sessionKey);
      if (loaded === null) {
        // Invalid, unknown, or expired session key — treat as fresh empty session
        this._sessionKey = null;
        this._data = {};
      } else {
        this._sessionKey = loaded.sessionKey;
        this._data = { ...loaded.data };
      }
      return this._data;
    }

    const loaded = await this._store.load(this._sessionKey);
    if (loaded === null) {
      // Invalid, unknown, or expired session key — treat as fresh empty session
      this._sessionKey = null;
      this._data = {};
    } else {
      this._data = { ...loaded };
    }
    return this._data;
  }

  /**
   * Return `true` when the session has no session key and no stored data.
   */
  isEmpty(): boolean {
    return (
      !this._sessionKey &&
      Object.keys(this._data).length === 0
    );
  }

  /**
   * Retrieve a value from the session, or `defaultValue` if not present.
   */
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T = unknown>(key: string, defaultValue?: T): T | undefined {
    this._accessed = true;
    if (Object.prototype.hasOwnProperty.call(this._data, key)) {
      return this._data[key] as T;
    }
    return defaultValue;
  }

  /**
   * Set a value in the session and mark the session as modified.
   */
  set(key: string, value: unknown): void {
    this._accessed = true;
    this._modified = true;
    this._flushed = false;
    this._data[key] = value;
  }

  /**
   * Delete a key from the session. Returns `true` if the key existed.
   */
  delete(key: string): boolean {
    this._accessed = true;
    if (Object.prototype.hasOwnProperty.call(this._data, key)) {
      delete this._data[key];
      this._modified = true;
      return true;
    }
    return false;
  }

  /**
   * Check whether a key is present in the session.
   */
  has(key: string): boolean {
    this._accessed = true;
    return Object.prototype.hasOwnProperty.call(this._data, key);
  }

  /**
   * Return all user-visible keys currently stored in the session (excluding
   * internal metadata keys like `_session_expiry`).
   */
  keys(): string[] {
    this._accessed = true;
    return Object.keys(this._data).filter((k) => k !== EXPIRY_AGE_KEY);
  }

  /**
   * Return `[key, value]` entries stored in the session (excluding internal
   * metadata keys).
   */
  entries(): Array<[string, unknown]> {
    this._accessed = true;
    return Object.entries(this._data).filter(([k]) => k !== EXPIRY_AGE_KEY);
  }

  /**
   * Return a shallow copy of the current session data dictionary.
   */
  toJSON(): SessionData {
    this._accessed = true;
    const copy: SessionData = {};
    for (const [k, v] of Object.entries(this._data)) {
      if (k !== EXPIRY_AGE_KEY) {
        copy[k] = v;
      }
    }
    return copy;
  }

  /**
   * Remove all data from the session while keeping the current session key.
   */
  clear(): void {
    this._accessed = true;
    this._data = {};
    this._modified = true;
  }

  /**
   * Set a custom expiration for this session.
   *
   * Mirrors Django's `request.session.set_expiry(value)`:
   * - `number > 0`: expires after `value` seconds of inactivity.
   * - `0`: expires when the user closes their browser.
   * - `Date`: expires at the specified date/time.
   * - `null`: reverts to global `SESSION_COOKIE_AGE` /
   *   `SESSION_EXPIRE_AT_BROWSER_CLOSE` policy.
   */
  setExpiry(value: number | Date | null): void {
    this._accessed = true;
    this._modified = true;
    if (value === null) {
      delete this._data[EXPIRY_AGE_KEY];
      return;
    }
    if (value instanceof Date) {
      const diffSeconds = Math.max(
        0,
        Math.floor((value.getTime() - Date.now()) / 1000),
      );
      this._data[EXPIRY_AGE_KEY] = diffSeconds;
      return;
    }
    this._data[EXPIRY_AGE_KEY] = value;
  }

  /**
   * Return the session's lifetime in seconds.
   */
  getExpiryAge(): number {
    const custom = this._data[EXPIRY_AGE_KEY];
    if (typeof custom === "number") {
      return custom === 0 ? this._defaultExpiryAge : Math.max(0, custom);
    }
    return this._defaultExpiryAge;
  }

  /**
   * Return `true` if this session's cookie should expire when the browser
   * closes (i.e. omit `Max-Age`/`Expires`).
   */
  getExpireAtBrowserClose(): boolean {
    const custom = this._data[EXPIRY_AGE_KEY];
    if (typeof custom === "number") {
      return custom === 0;
    }
    return this._defaultExpireAtBrowserClose;
  }

  /**
   * Delete the current session data from the backing store and regenerate
   * session state so the old session cannot be reused.
   *
   * Mirrors Django's `request.session.flush()`.
   */
  async flush(): Promise<void> {
    this._accessed = true;
    const oldKey = this._sessionKey;
    this._data = {};
    this._sessionKey = null;
    this._cookieValue = null;
    this._flushed = true;
    this._modified = true;
    this._loaded = true;

    if (oldKey) {
      await this._store.delete(oldKey);
    }
  }

  /**
   * Rotate the session key while preserving all existing session data and
   * deleting the previous key from the backing store.
   *
   * Prevents session fixation attacks when privilege level changes (e.g. login).
   * Mirrors Django's `request.session.cycle_key()`.
   */
  async cycleKey(): Promise<void> {
    this._accessed = true;
    const dataCopy: SessionData = { ...this._data };
    const oldKey = this._sessionKey;

    this._sessionKey = generateSessionKey();
    this._data = dataCopy;
    this._flushed = false;
    this._modified = true;
    this._loaded = true;

    if (oldKey) {
      await this._store.delete(oldKey);
    }
  }

  /**
   * Persist the current session to the backing store and return the cookie
   * value to send to the client.
   */
  async save(): Promise<string> {
    if (!this._sessionKey) {
      this._sessionKey = generateSessionKey();
    }
    const maxAge = this.getExpiryAge();
    const cookieValue = await this._store.save(
      this._sessionKey,
      { ...this._data },
      maxAge,
    );
    this._cookieValue = cookieValue;
    return cookieValue;
  }
}
