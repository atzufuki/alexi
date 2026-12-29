/**
 * High-level flash messages API for Alexi.
 *
 * Mirrors `django.contrib.messages.api`:
 * - `messages.debug(request, message, options?)`
 * - `messages.info(request, message, options?)`
 * - `messages.success(request, message, options?)`
 * - `messages.warning(request, message, options?)`
 * - `messages.error(request, message, options?)`
 * - `addMessage(request, level, message, options?)`
 * - `getMessages(request)`
 * - `getLevel(request)` / `setLevel(request, level)`
 *
 * @module @alexi/core/messages/api
 */

import { getRequestContext } from "../context.ts";
import {
  DEBUG,
  ERROR,
  getDefaultMessageLevel,
  INFO,
  SUCCESS,
  WARNING,
} from "./constants.ts";
import type { Message } from "./message.ts";
import { BaseStorage } from "./storage/base.ts";

// =============================================================================
// Error & Types
// =============================================================================

/**
 * Raised when adding a flash message fails (e.g. `MessageMiddleware` is not
 * installed and `failSilently` is `false`).
 *
 * Mirrors `django.contrib.messages.api.MessageFailure`.
 */
export class MessageFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessageFailure";
  }
}

/**
 * Optional settings accepted by {@link addMessage} and the `messages.*`
 * level helpers.
 */
export interface AddMessageOptions {
  /** Additional space-separated CSS tags attached to the message. */
  extraTags?: string;
  /**
   * When `true`, silently ignore missing `MessageMiddleware` instead of
   * throwing {@link MessageFailure}.
   * @default false
   */
  failSilently?: boolean;
}

/**
 * Iterable collection returned by {@link getMessages}.
 *
 * When `MessageMiddleware` is active this is the request's {@link BaseStorage}
 * instance (so iterating consumes the messages); otherwise it is an empty
 * read-only array.
 */
export type MessageIterable = Iterable<Message> & { readonly length: number };

// =============================================================================
// Internal Helper
// =============================================================================

function _getStorage(request: Request): BaseStorage | null {
  const storage = getRequestContext(request).messages;
  return storage instanceof BaseStorage ? storage : null;
}

// =============================================================================
// Core API Functions
// =============================================================================

/**
 * Add a flash message to `request` at the given numeric `level`.
 *
 * Mirrors `django.contrib.messages.add_message()`.
 *
 * @throws {MessageFailure} If `MessageMiddleware` is not installed and
 *   `options.failSilently` is not `true`.
 */
export function addMessage(
  request: Request,
  level: number,
  message: string,
  options: AddMessageOptions = {},
): void {
  const storage = _getStorage(request);
  if (!storage) {
    if (options.failSilently) return;
    throw new MessageFailure(
      "You cannot add messages without installing MessageMiddleware.",
    );
  }
  storage.add(level, message, options.extraTags ?? "");
}

/**
 * Return the flash message storage attached to `request` (or an empty array if
 * `MessageMiddleware` has not run).
 *
 * Iterating the returned object (e.g. `for (const msg of getMessages(request))`
 * or `{% for message in messages %}`) marks the messages as consumed so they
 * are cleared on the outgoing response.
 *
 * Mirrors `django.contrib.messages.get_messages()`.
 */
export function getMessages(request: Request): MessageIterable {
  const storage = _getStorage(request);
  return storage ?? [];
}

/**
 * Return the minimum message level currently active for `request`.
 *
 * Mirrors `django.contrib.messages.get_level()`.
 */
export function getLevel(request: Request): number {
  const storage = _getStorage(request);
  return storage ? storage.level : getDefaultMessageLevel();
}

/**
 * Override the minimum message level recorded for `request`.
 *
 * Returns `true` if `MessageMiddleware` is installed and the level was updated,
 * or `false` otherwise.
 *
 * Mirrors `django.contrib.messages.set_level()`.
 */
export function setLevel(request: Request, level: number | null): boolean {
  const storage = _getStorage(request);
  if (!storage) return false;
  storage.level = level;
  return true;
}

// =============================================================================
// Level Shortcut Functions
// =============================================================================

/** Add a `DEBUG` (`10`) flash message. */
export function debug(
  request: Request,
  message: string,
  options?: AddMessageOptions,
): void {
  addMessage(request, DEBUG, message, options);
}

/** Add an `INFO` (`20`) flash message. */
export function info(
  request: Request,
  message: string,
  options?: AddMessageOptions,
): void {
  addMessage(request, INFO, message, options);
}

/** Add a `SUCCESS` (`25`) flash message. */
export function success(
  request: Request,
  message: string,
  options?: AddMessageOptions,
): void {
  addMessage(request, SUCCESS, message, options);
}

/** Add a `WARNING` (`30`) flash message. */
export function warning(
  request: Request,
  message: string,
  options?: AddMessageOptions,
): void {
  addMessage(request, WARNING, message, options);
}

/** Add an `ERROR` (`40`) flash message. */
export function error(
  request: Request,
  message: string,
  options?: AddMessageOptions,
): void {
  addMessage(request, ERROR, message, options);
}

// =============================================================================
// `messages` Namespace Object (Django `from django.contrib import messages`)
// =============================================================================

/**
 * Type of the {@link messages} convenience namespace object.
 */
export interface MessagesApi {
  readonly DEBUG: number;
  readonly INFO: number;
  readonly SUCCESS: number;
  readonly WARNING: number;
  readonly ERROR: number;
  addMessage(
    request: Request,
    level: number,
    message: string,
    options?: AddMessageOptions,
  ): void;
  getMessages(request: Request): MessageIterable;
  getLevel(request: Request): number;
  setLevel(request: Request, level: number | null): boolean;
  debug(request: Request, message: string, options?: AddMessageOptions): void;
  info(request: Request, message: string, options?: AddMessageOptions): void;
  success(request: Request, message: string, options?: AddMessageOptions): void;
  warning(request: Request, message: string, options?: AddMessageOptions): void;
  error(request: Request, message: string, options?: AddMessageOptions): void;
}

/**
 * Django-style `messages` namespace (`messages.success(request, "Saved!")`).
 */
export const messages: MessagesApi = Object.freeze({
  DEBUG,
  INFO,
  SUCCESS,
  WARNING,
  ERROR,
  addMessage,
  getMessages,
  getLevel,
  setLevel,
  debug,
  info,
  success,
  warning,
  error,
});
