/**
 * Alexi's Django-aligned flash messages framework (`@alexi/core/messages`).
 *
 * Provides:
 * - {@link MessageMiddleware} (instantiated once at startup)
 * - Storage backends: {@link CookieStorage}, {@link SessionStorage},
 *   {@link FallbackStorage}, and {@link BaseStorage}
 * - Helpers: {@link messages} (`messages.debug()`, `messages.info()`,
 *   `messages.success()`, `messages.warning()`, `messages.error()`),
 *   {@link addMessage}, {@link getMessages}, {@link getLevel}, {@link setLevel}
 * - Built-in DTL context processor: {@link messagesContextProcessor}
 *
 * 100% pure TypeScript — zero FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/messages
 */

import type { AppConfig } from "../apps/mod.ts";

/**
 * App configuration for `@alexi/core/messages`.
 *
 * Add to `INSTALLED_APPS` in project settings (mirrors
 * `django.contrib.messages`).
 */
export const MessagesConfig: AppConfig = {
  name: "alexi_messages",
  verboseName: "Alexi Messages",
  appPath: new URL("./", import.meta.url).href,
};

// Constants
export {
  DEBUG,
  DEFAULT_LEVELS,
  DEFAULT_TAGS,
  ERROR,
  getDefaultMessageLevel,
  getLevelTags,
  INFO,
  SUCCESS,
  WARNING,
} from "./constants.ts";

// Message value object
export { Message } from "./message.ts";
export type { SerializedMessage } from "./message.ts";

// Storage backends
export { BaseStorage } from "./storage/base.ts";
export type {
  LoadMessagesResult,
  StoreMessagesResult,
} from "./storage/base.ts";
export {
  CookieStorage,
  DEFAULT_MAX_COOKIE_SIZE,
  DEFAULT_MESSAGES_COOKIE_NAME,
} from "./storage/cookie.ts";
export type { CookieStorageOptions } from "./storage/cookie.ts";
export {
  DEFAULT_MESSAGES_SESSION_KEY,
  SessionStorage,
} from "./storage/session.ts";
export type { SessionStorageOptions } from "./storage/session.ts";
export { FallbackStorage } from "./storage/fallback.ts";
export type { FallbackStorageOptions } from "./storage/fallback.ts";

// Middleware
export {
  createMessageStorage,
  MessageMiddleware,
  messageMiddleware,
} from "./middleware.ts";
export type {
  MessageMiddlewareOptions,
  MessageStorageConstructor,
  MessageStorageFactory,
  MessageStorageSpec,
} from "./middleware.ts";

// High-level API & helpers
export {
  addMessage,
  debug,
  error,
  getLevel,
  getMessages,
  info,
  MessageFailure,
  messages,
  setLevel,
  success,
  warning,
} from "./api.ts";
export type { AddMessageOptions, MessageIterable, MessagesApi } from "./api.ts";

// Built-in DTL context processor
export { messagesContextProcessor } from "./context_processor.ts";
