/**
 * Signed-cookie flash message storage backend for Alexi.
 *
 * Mirrors `django.contrib.messages.storage.cookie.CookieStorage`:
 * - Stores flash messages in an HMAC-SHA256 signed HTTP cookie (`"messages"`
 *   by default) using Web Crypto and `SECRET_KEY` with domain-separation salt
 *   `"alexi.messages.cookie"`.
 * - Enforces a safe maximum cookie payload size (`2048` bytes by default) to
 *   stay comfortably within browser 4KB cookie limits.
 *
 * @module @alexi/core/messages/storage/cookie
 */

import { getSecretKey } from "../../auth/jwt.ts";
import { conf, isSettingsConfigured } from "../../conf.ts";
import {
  appendResponseHeaders,
  getCookieValue,
  requireSecretKey,
  serializeCookie,
  serializeDeleteCookie,
  signJsonPayload,
  verifyJsonPayload,
} from "../../sessions/signing.ts";
import { Message, type SerializedMessage } from "../message.ts";
import {
  BaseStorage,
  type LoadMessagesResult,
  type StoreMessagesResult,
} from "./base.ts";

/** Default cookie name used by {@link CookieStorage}. */
export const DEFAULT_MESSAGES_COOKIE_NAME = "messages";

/** Default maximum encoded cookie size in bytes (mirrors Django's 2048 limit). */
export const DEFAULT_MAX_COOKIE_SIZE = 2048;

const MESSAGES_COOKIE_SALT = "alexi.messages.cookie";

interface CookieMessagesEnvelope {
  /** Serialized messages stored in the cookie. */
  m: SerializedMessage[];
  /** Non-zero when overflow messages were spilled into a fallback storage. */
  nf?: 1;
}

/**
 * Configuration options for {@link CookieStorage}.
 */
export interface CookieStorageOptions {
  /**
   * Cookie name for storing flash messages.
   * @default "messages"
   */
  cookieName?: string;

  /**
   * Maximum encoded cookie value length in bytes.
   * @default 2048
   */
  maxCookieSize?: number;

  /**
   * Explicit HMAC signing key override.
   * Defaults to `conf.SECRET_KEY` and then `Deno.env.get("SECRET_KEY")`.
   */
  secretKey?: string;

  /**
   * Cookie `Path` attribute.
   * @default "/"
   */
  cookiePath?: string;

  /**
   * Cookie `Domain` attribute (defaults to `SESSION_COOKIE_DOMAIN`).
   */
  cookieDomain?: string;

  /**
   * Whether to set `Secure` (defaults to `SESSION_COOKIE_SECURE` or `false`).
   */
  cookieSecure?: boolean;

  /**
   * Whether to set `HttpOnly`.
   * @default true
   */
  cookieHttpOnly?: boolean;

  /**
   * Cookie `SameSite` attribute (defaults to `SESSION_COOKIE_SAMESITE` or `"Lax"`).
   */
  cookieSameSite?: "Strict" | "Lax" | "None";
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

/**
 * Flash message storage backed by an HMAC-SHA256 signed HTTP cookie.
 */
export class CookieStorage extends BaseStorage {
  readonly cookieName: string;
  readonly maxCookieSize: number;
  private readonly _secretKeyOverride?: string;
  private readonly _cookiePath: string;
  private readonly _cookieDomain?: string;
  private readonly _cookieSecure: boolean;
  private readonly _cookieHttpOnly: boolean;
  private readonly _cookieSameSite: "Strict" | "Lax" | "None";
  private _hadCookie = false;

  constructor(request: Request, options: CookieStorageOptions = {}) {
    super(request);
    this.cookieName = options.cookieName ?? DEFAULT_MESSAGES_COOKIE_NAME;
    this.maxCookieSize = options.maxCookieSize ?? DEFAULT_MAX_COOKIE_SIZE;
    this._secretKeyOverride = options.secretKey;
    this._cookiePath = options.cookiePath ?? "/";
    this._cookieDomain = options.cookieDomain ??
      _readSetting<string | undefined>("SESSION_COOKIE_DOMAIN", undefined);
    this._cookieSecure = options.cookieSecure ??
      _readSetting<boolean>("SESSION_COOKIE_SECURE", false);
    this._cookieHttpOnly = options.cookieHttpOnly ?? true;
    this._cookieSameSite = options.cookieSameSite ??
      _readSetting<"Strict" | "Lax" | "None">("SESSION_COOKIE_SAMESITE", "Lax");
  }

  /**
   * Read and verify messages from the incoming cookie.
   * Exposed as `readMessages()` so {@link FallbackStorage} can delegate cleanly.
   *
   * @internal
   */
  async readMessages(): Promise<LoadMessagesResult> {
    const rawCookie = getCookieValue(this.request, this.cookieName);
    if (!rawCookie) {
      this._hadCookie = false;
      return { messages: [], allRetrieved: true };
    }

    this._hadCookie = true;
    const secretKey = getSecretKey(this._secretKeyOverride);
    if (!secretKey) {
      return { messages: [], allRetrieved: true };
    }

    const envelope = await verifyJsonPayload<CookieMessagesEnvelope>(
      rawCookie,
      secretKey,
      MESSAGES_COOKIE_SALT,
    );
    if (!envelope || !Array.isArray(envelope.m)) {
      return { messages: [], allRetrieved: true };
    }

    const parsed: Message[] = [];
    for (const item of envelope.m) {
      const msg = Message.fromJSON(item);
      if (msg) parsed.push(msg);
    }

    return {
      messages: parsed,
      allRetrieved: envelope.nf !== 1,
    };
  }

  protected override async _get(): Promise<LoadMessagesResult> {
    return await this.readMessages();
  }

  /**
   * Encode, sign, and store as many messages as fit within `maxCookieSize`.
   *
   * @param messages - Messages to store.
   * @param response - Outgoing HTTP response.
   * @param removeOldest - When `true` (default), drops oldest messages first;
   *   when `false` (used by `FallbackStorage`), drops newest messages into
   *   `unstored` so FIFO order is preserved across cookie + session.
   *
   * @internal
   */
  async storeMessages(
    messages: Message[],
    response: Response,
    removeOldest = true,
  ): Promise<StoreMessagesResult> {
    const cookieOpts = {
      path: this._cookiePath,
      domain: this._cookieDomain,
      httpOnly: this._cookieHttpOnly,
      secure: this._cookieSecure,
      sameSite: this._cookieSameSite,
    };

    if (messages.length === 0) {
      if (this._hadCookie) {
        const deleted = serializeDeleteCookie(this.cookieName, cookieOpts);
        return {
          unstored: [],
          response: appendResponseHeaders(response, { setCookie: deleted }),
        };
      }
      return { unstored: [], response };
    }

    const secretKey = requireSecretKey(
      this._secretKeyOverride,
      "CookieStorage",
    );

    const remaining = [...messages];
    const dropped: Message[] = [];
    let signedValue = "";

    while (true) {
      const hasOverflow = !removeOldest && dropped.length > 0;
      const envelope: CookieMessagesEnvelope = hasOverflow
        ? { m: remaining.map((msg) => msg.toJSON()), nf: 1 }
        : { m: remaining.map((msg) => msg.toJSON()) };

      signedValue = await signJsonPayload(
        envelope,
        secretKey,
        MESSAGES_COOKIE_SALT,
      );

      if (signedValue.length <= this.maxCookieSize || remaining.length === 0) {
        break;
      }

      if (removeOldest) {
        dropped.push(remaining.shift()!);
      } else {
        dropped.push(remaining.pop()!);
      }
    }

    // When removing from the tail (`removeOldest = false`), restore FIFO order
    const unstored = removeOldest ? dropped : dropped.reverse();

    // If nothing fit and we are standalone (removeOldest = true), clear cookie
    if (remaining.length === 0 && removeOldest) {
      if (this._hadCookie) {
        const deleted = serializeDeleteCookie(this.cookieName, cookieOpts);
        return {
          unstored,
          response: appendResponseHeaders(response, { setCookie: deleted }),
        };
      }
      return { unstored, response };
    }

    const setCookie = serializeCookie(this.cookieName, signedValue, cookieOpts);
    return {
      unstored,
      response: appendResponseHeaders(response, { setCookie }),
    };
  }

  protected override async _store(
    messages: Message[],
    response: Response,
  ): Promise<StoreMessagesResult> {
    return await this.storeMessages(messages, response, true);
  }
}
