/**
 * Django-aligned `MessageMiddleware` for Alexi.
 *
 * Instantiated **once** at startup (following Alexi's `BaseMiddleware`
 * contract). Loads incoming flash messages into the unified `RequestContext`
 * before the view runs and persists/clears them on the outgoing `Response`.
 *
 * Place `MessageMiddleware` **after** `SessionMiddleware` in `MIDDLEWARE`
 * whenever using `SessionStorage` or `FallbackStorage`.
 *
 * @module @alexi/core/messages/middleware
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { setRequestContext } from "../context.ts";
import { ImproperlyConfigured } from "../exceptions/mod.ts";
import { BaseMiddleware } from "../middleware/types.ts";
import type { MiddlewareClass, NextFunction } from "../middleware/types.ts";
import type { BaseStorage } from "./storage/base.ts";
import { CookieStorage, type CookieStorageOptions } from "./storage/cookie.ts";
import {
  FallbackStorage,
  type FallbackStorageOptions,
} from "./storage/fallback.ts";
import {
  SessionStorage,
  type SessionStorageOptions,
} from "./storage/session.ts";

// =============================================================================
// Types
// =============================================================================

/** Constructor signature for a custom {@link BaseStorage} subclass. */
export type MessageStorageConstructor = new (request: Request) => BaseStorage;

/** Factory function producing a per-request {@link BaseStorage} instance. */
export type MessageStorageFactory = (request: Request) => BaseStorage;

/**
 * Valid values for `MESSAGE_STORAGE` in settings or `MessageMiddleware`
 * options:
 * - `"fallback"` (default) — {@link FallbackStorage} (cookie + session spillover)
 * - `"cookie"` — {@link CookieStorage} (HMAC-SHA256 signed cookies)
 * - `"session"` — {@link SessionStorage} (stored in `request.session`)
 * - A {@link BaseStorage} subclass constructor or factory function.
 */
export type MessageStorageSpec =
  | "fallback"
  | "cookie"
  | "session"
  | MessageStorageConstructor
  | MessageStorageFactory;

/**
 * Configuration options for {@link MessageMiddleware},
 * {@link MessageMiddleware.configure}, and {@link messageMiddleware}.
 */
export interface MessageMiddlewareOptions
  extends FallbackStorageOptions, CookieStorageOptions, SessionStorageOptions {
  /**
   * Storage backend key (`"fallback"`, `"cookie"`, `"session"`), constructor,
   * or factory function.
   *
   * Defaults to `settings.MESSAGE_STORAGE` (or `"fallback"`).
   */
  storage?: MessageStorageSpec;
}

// =============================================================================
// Storage Resolution
// =============================================================================

/**
 * Instantiate the configured {@link BaseStorage} for a single `request`.
 */
export function createMessageStorage(
  request: Request,
  options: MessageMiddlewareOptions = {},
): BaseStorage {
  let spec = options.storage;
  if (spec === undefined && isSettingsConfigured()) {
    const configured = (conf as Record<string, unknown>)["MESSAGE_STORAGE"];
    if (configured !== undefined) {
      spec = configured as MessageStorageSpec;
    }
  }
  if (spec === undefined) {
    spec = "fallback";
  }

  if (typeof spec === "function") {
    // Distinguish class constructors from plain factory functions
    if (spec.prototype instanceof BaseStorageClassMarker) {
      return new (spec as MessageStorageConstructor)(request);
    }
    try {
      return (spec as MessageStorageFactory)(request);
    } catch {
      return new (spec as MessageStorageConstructor)(request);
    }
  }

  switch (spec) {
    case "fallback":
      return new FallbackStorage(request, options);
    case "cookie":
      return new CookieStorage(request, options);
    case "session":
      return new SessionStorage(request, options);
    default:
      throw new ImproperlyConfigured(
        `Unknown MESSAGE_STORAGE "${
          String(spec)
        }". Expected "fallback", "cookie", "session", or a BaseStorage subclass/factory.`,
      );
  }
}

// Import BaseStorage runtime reference for instanceof prototype check
import { BaseStorage as BaseStorageClassMarker } from "./storage/base.ts";

// =============================================================================
// MessageMiddleware
// =============================================================================

/**
 * Django-style flash messages middleware.
 *
 * Instantiated **once** at startup. On each request it:
 * 1. Instantiates and loads the configured message storage (`FallbackStorage`,
 *    `CookieStorage`, or `SessionStorage`).
 * 2. Attaches it to the unified `RequestContext` (for `messages.*`,
 *    `getMessages(request)`, and `messagesContextProcessor`).
 * 3. Runs downstream middleware and views.
 * 4. Persists unconsumed messages (or clears consumed ones) via
 *    `storage.update(response)`.
 *
 * @example Using global settings
 * ```ts
 * import { SessionMiddleware } from "@alexi/core/sessions";
 * import { MessageMiddleware } from "@alexi/core/messages";
 *
 * export const MIDDLEWARE = [
 *   SessionMiddleware,
 *   MessageMiddleware,
 * ];
 * ```
 */
export class MessageMiddleware extends BaseMiddleware {
  protected static _defaultOptions: MessageMiddlewareOptions = {};

  protected readonly options: MessageMiddlewareOptions;

  constructor(
    getResponse: NextFunction,
    options?: MessageMiddlewareOptions,
  ) {
    super(getResponse);
    const Ctor = this.constructor as typeof MessageMiddleware;
    this.options = { ...Ctor._defaultOptions, ...(options ?? {}) };
  }

  /**
   * Return a configured subclass of {@link MessageMiddleware} ready for
   * `MIDDLEWARE`.
   */
  static configure(
    options: MessageMiddlewareOptions,
  ): typeof MessageMiddleware {
    class ConfiguredMessageMiddleware extends MessageMiddleware {
      protected static override _defaultOptions: MessageMiddlewareOptions =
        options;
    }
    return ConfiguredMessageMiddleware;
  }

  override async call(request: Request): Promise<Response> {
    const storage = createMessageStorage(request, this.options);
    await storage.load();

    setRequestContext(request, { messages: storage });
    (request as unknown as Record<string, unknown>)["_messages"] = storage;

    const response = await this.getResponse(request);
    return await storage.update(response);
  }
}

/**
 * Factory function returning a configured {@link MessageMiddleware} class
 * ready for `MIDDLEWARE`.
 */
export function messageMiddleware(
  options: MessageMiddlewareOptions = {},
): MiddlewareClass {
  return MessageMiddleware.configure(options);
}
