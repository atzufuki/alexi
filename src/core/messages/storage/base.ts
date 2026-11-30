/**
 * Base flash message storage class for Alexi.
 *
 * Mirrors `django.contrib.messages.storage.base.BaseStorage`:
 * - Implements `Iterable<Message>` so DTL `{% for message in messages %}` and
 *   `for (const msg of getMessages(request))` iterate seamlessly.
 * - Marks `used = true` when iterated so messages survive redirects (PRG) until
 *   they are actually rendered/read, and are then cleared on the response.
 * - Exposes `.length` without consuming messages so `{% if messages %}` works
 *   before a `{% for %}` loop.
 *
 * @module @alexi/core/messages/storage/base
 */

import { getDefaultMessageLevel } from "../constants.ts";
import { Message } from "../message.ts";

/**
 * Result returned by {@link BaseStorage._get}.
 */
export interface LoadMessagesResult {
  /** Loaded messages in FIFO order. */
  messages: Message[];
  /**
   * `true` if all stored messages were retrieved by this backend, or `false`
   * if additional overflow messages may exist in a fallback backend.
   */
  allRetrieved: boolean;
}

/**
 * Result returned by {@link BaseStorage._store}.
 */
export interface StoreMessagesResult {
  /** Any messages that could not fit in this backend (for fallback spillover). */
  unstored: Message[];
  /** Possibly updated HTTP `Response` (e.g. with `Set-Cookie` header). */
  response: Response;
}

/**
 * Abstract base class for Alexi flash message storage backends.
 */
export abstract class BaseStorage implements Iterable<Message> {
  /** The in-flight HTTP request. */
  readonly request: Request;

  /** Whether stored messages have been iterated/consumed during this request. */
  used: boolean = false;

  /** Whether any new messages were added during this request. */
  addedNew: boolean = false;

  /** Messages loaded from storage at the start of the request. */
  protected _loadedMessages: Message[] = [];

  /** Whether {@link load} has been called for this request. */
  protected _loaded = false;

  /** Newly added messages queued during this request. */
  protected _queuedMessages: Message[] = [];

  /** Minimum level threshold for recording messages. */
  private _level: number | null = null;

  constructor(request: Request) {
    this.request = request;
  }

  /**
   * Minimum message level recorded by this storage.
   * Defaults to `settings.MESSAGE_LEVEL` (or `INFO = 20`).
   */
  get level(): number {
    return this._level ?? getDefaultMessageLevel();
  }

  set level(value: number | null) {
    this._level = value;
  }

  /**
   * Asynchronously load existing messages from the backing store.
   * Called once per request by `MessageMiddleware`.
   */
  async load(): Promise<Message[]> {
    if (this._loaded) {
      return this._loadedMessages;
    }
    this._loaded = true;
    const { messages } = await this._get();
    this._loadedMessages = messages;
    return this._loadedMessages;
  }

  /**
   * Total number of messages currently available (loaded + queued).
   * Reading `.length` does **not** mark messages as `used`.
   */
  get length(): number {
    return this._loadedMessages.length + this._queuedMessages.length;
  }

  /**
   * Queue a new flash message if `level >= this.level` and `message` is
   * non-empty.
   */
  add(level: number, message: string, extraTags = ""): void {
    if (!message) return;
    if (level < this.level) return;

    this.addedNew = true;
    this._queuedMessages.push(new Message(level, message, extraTags));
  }

  /**
   * Iterate over all messages (loaded + queued) and mark the storage as `used`
   * so the messages are cleared when `update(response)` runs.
   *
   * Mirrors Django's `BaseStorage.__iter__()`: repeated iteration within the
   * same request still yields the same messages.
   */
  *[Symbol.iterator](): Iterator<Message> {
    this.used = true;
    if (this._queuedMessages.length > 0) {
      this._loadedMessages.push(...this._queuedMessages);
      this._queuedMessages = [];
    }
    for (const msg of this._loadedMessages) {
      yield msg;
    }
  }

  /**
   * Return all messages as an array (marks the storage as `used`).
   */
  getAll(): Message[] {
    return Array.from(this);
  }

  /**
   * Persist or clear messages on the outgoing `Response`.
   *
   * Called by `MessageMiddleware` after the view completes:
   * - If neither `used` nor `addedNew` is true, returns `response` untouched.
   * - If `used` is true, persists only messages added *after* iteration
   *   (typically `[]`, clearing the cookie/session).
   * - If `used` is false and `addedNew` is true (e.g. POST-Redirect-GET),
   *   persists all loaded + queued messages for the next request.
   */
  async update(response: Response): Promise<Response> {
    if (!this.used && !this.addedNew) {
      return response;
    }

    const messagesToStore = this.used
      ? [...this._queuedMessages]
      : [...this._loadedMessages, ...this._queuedMessages];

    const result = await this._store(messagesToStore, response);
    return result.response;
  }

  /**
   * Load messages from the concrete backing store.
   */
  protected abstract _get(): Promise<LoadMessagesResult>;

  /**
   * Persist `messages` to the concrete backing store and return any unstored
   * overflow messages plus the (possibly updated) `Response`.
   */
  protected abstract _store(
    messages: Message[],
    response: Response,
  ): Promise<StoreMessagesResult>;
}
