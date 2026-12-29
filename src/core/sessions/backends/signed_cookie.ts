/**
 * Signed-cookie session backend for Alexi.
 *
 * Mirrors Django's `django.contrib.sessions.backends.signed_cookies`:
 * stores session data directly inside an HMAC-SHA256 signed HTTP cookie using
 * the Web Crypto API and `SECRET_KEY`.
 *
 * Zero server-side storage required — ideal for stateless deployments on
 * Deno Deploy and edge runtimes.
 *
 * @module @alexi/core/sessions/backends/signed_cookie
 */

import { getSecretKey } from "../../auth/jwt.ts";
import {
  generateSessionKey,
  requireSecretKey,
  signJsonPayload,
  verifyJsonPayload,
} from "../signing.ts";
import type { SessionData, SessionStore } from "../types.ts";

/** Default domain-separation salt for signed session cookies. */
const DEFAULT_SALT = "alexi.sessions.signed_cookie";

/** Maximum length permitted for the logical session identifier `k`. */
const MAX_SESSION_KEY_LENGTH = 128;

function isSafeSessionKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.length <= MAX_SESSION_KEY_LENGTH &&
    !key.includes(".")
  );
}

interface SignedCookieEnvelope {
  /** Session data dictionary. */
  d: SessionData;
  /** Expiration timestamp in Unix milliseconds. */
  e: number;
  /** Session identifier (changes on cycleKey()). */
  k: string;
}

/**
 * Configuration options for {@link SignedCookieSessionBackend}.
 */
export interface SignedCookieSessionOptions {
  /**
   * Explicit HMAC signing key override.
   * When omitted, resolved lazily from `conf.SECRET_KEY` and then the
   * `SECRET_KEY` environment variable.
   */
  secretKey?: string;

  /**
   * Domain-separation salt mixed into HMAC signing.
   * @default "alexi.sessions.signed_cookie"
   */
  salt?: string;
}

/**
 * Stateless HMAC-SHA256 signed cookie {@link SessionStore} implementation.
 */
export class SignedCookieSessionBackend implements SessionStore {
  private readonly _secretKeyOverride?: string;
  private readonly _salt: string;

  constructor(options: SignedCookieSessionOptions = {}) {
    this._secretKeyOverride = options.secretKey;
    this._salt = options.salt ?? DEFAULT_SALT;
  }

  private _resolveSecretKeyForVerify(): string {
    return getSecretKey(this._secretKeyOverride);
  }

  private _resolveSecretKeyForSign(): string {
    return requireSecretKey(
      this._secretKeyOverride,
      "SignedCookieSessionBackend",
    );
  }

  private async _verifyEnvelope(
    cookieValue: string,
  ): Promise<SignedCookieEnvelope | null> {
    const secretKey = this._resolveSecretKeyForVerify();
    if (!secretKey) return null;

    const envelope = await verifyJsonPayload<SignedCookieEnvelope>(
      cookieValue,
      secretKey,
      this._salt,
    );
    if (!envelope || typeof envelope !== "object") return null;
    if (
      typeof envelope.e !== "number" ||
      envelope.d === null ||
      typeof envelope.d !== "object" ||
      Array.isArray(envelope.d)
    ) {
      return null;
    }

    if (Date.now() > envelope.e) {
      return null;
    }

    return envelope;
  }

  private async _resolveSessionKey(
    sessionKey: string,
    secretKey: string,
  ): Promise<string> {
    if (!sessionKey) {
      return generateSessionKey();
    }
    if (sessionKey.includes(".")) {
      const existing = await verifyJsonPayload<SignedCookieEnvelope>(
        sessionKey,
        secretKey,
        this._salt,
      );
      if (
        existing &&
        typeof existing === "object" &&
        isSafeSessionKey(existing.k)
      ) {
        return existing.k;
      }
      return generateSessionKey();
    }
    if (!isSafeSessionKey(sessionKey)) {
      return generateSessionKey();
    }
    return sessionKey;
  }

  /**
   * Verify the HMAC-SHA256 signature and expiration of `cookieValue` and return
   * the decoded session data, or `null` if invalid/tampered/expired.
   */
  async load(cookieValue: string): Promise<SessionData | null> {
    const envelope = await this._verifyEnvelope(cookieValue);
    if (!envelope) return null;
    return { ...envelope.d };
  }

  /**
   * Verify the HMAC-SHA256 signature and expiration of `cookieValue` and return
   * both the decoded session data and the logical session identifier to reuse
   * on subsequent saves.
   */
  async loadWithKey(
    cookieValue: string,
  ): Promise<{ data: SessionData; sessionKey: string } | null> {
    const envelope = await this._verifyEnvelope(cookieValue);
    if (!envelope) return null;
    return {
      data: { ...envelope.d },
      sessionKey: isSafeSessionKey(envelope.k)
        ? envelope.k
        : generateSessionKey(),
    };
  }

  /**
   * Encode and sign `data` with HMAC-SHA256 and return the signed cookie value.
   *
   * Never nests a previously signed cookie token inside the envelope key `k`;
   * if a signed token is passed as `sessionKey`, its logical key is reused
   * (or replaced with a fresh random key when invalid or already nested).
   */
  async save(
    sessionKey: string,
    data: SessionData,
    maxAgeSeconds: number,
  ): Promise<string> {
    const secretKey = this._resolveSecretKeyForSign();
    const logicalKey = await this._resolveSessionKey(sessionKey, secretKey);
    const envelope: SignedCookieEnvelope = {
      d: { ...data },
      e: Date.now() + Math.max(0, maxAgeSeconds) * 1000,
      k: logicalKey,
    };
    return await signJsonPayload(envelope, secretKey, this._salt);
  }

  /**
   * No-op for stateless signed cookies (the middleware removes the browser
   * cookie via `Set-Cookie: ...; Max-Age=0`).
   */
  async delete(_sessionKey: string): Promise<void> {
    // Stateless — nothing to delete on the server.
  }

  /**
   * Return `true` when `cookieValue` is validly signed and not expired.
   */
  async exists(cookieValue: string): Promise<boolean> {
    const data = await this.load(cookieValue);
    return data !== null;
  }
}
