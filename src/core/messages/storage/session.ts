/**
 * Session-backed flash message storage for Alexi.
 *
 * Mirrors `django.contrib.messages.storage.session.SessionStorage`:
 * persists flash messages inside the active session attached by
 * `SessionMiddleware` (under key `"_messages"` by default).
 *
 * @module @alexi/core/messages/storage/session
 */

import { ImproperlyConfigured } from "../../exceptions/mod.ts";
import { getSession } from "../../sessions/middleware.ts";
import type { Session } from "../../sessions/session.ts";
import { Message, type SerializedMessage } from "../message.ts";
import {
  BaseStorage,
  type LoadMessagesResult,
  type StoreMessagesResult,
} from "./base.ts";

/** Default session key used by {@link SessionStorage}. */
export const DEFAULT_MESSAGES_SESSION_KEY = "_messages";

/**
 * Configuration options for {@link SessionStorage}.
 */
export interface SessionStorageOptions {
  /**
   * Key inside `session` used to store flash messages.
   * @default "_messages"
   */
  sessionKey?: string;
}

/**
 * Flash message storage backed by `@alexi/core/sessions`.
 */
export class SessionStorage extends BaseStorage {
  readonly sessionKey: string;

  constructor(request: Request, options: SessionStorageOptions = {}) {
    super(request);
    this.sessionKey = options.sessionKey ?? DEFAULT_MESSAGES_SESSION_KEY;
  }

  private _requireSession(): Session {
    const session = getSession(this.request);
    if (!session) {
      throw new ImproperlyConfigured(
        "SessionStorage requires SessionMiddleware to be installed before MessageMiddleware.",
      );
    }
    return session;
  }

  /**
   * Read messages from the active session.
   * @internal
   */
  readMessages(): LoadMessagesResult {
    const session = this._requireSession();
    const raw = session.get<SerializedMessage[]>(this.sessionKey);
    if (!Array.isArray(raw)) {
      return { messages: [], allRetrieved: true };
    }

    const parsed: Message[] = [];
    for (const item of raw) {
      const msg = Message.fromJSON(item);
      if (msg) parsed.push(msg);
    }
    return { messages: parsed, allRetrieved: true };
  }

  /**
   * Persist or clear messages inside the active session.
   * @internal
   */
  storeMessages(
    messages: Message[],
    response: Response,
  ): StoreMessagesResult {
    const session = this._requireSession();
    if (messages.length > 0) {
      session.set(
        this.sessionKey,
        messages.map((m) => m.toJSON()),
      );
    } else if (session.has(this.sessionKey)) {
      session.delete(this.sessionKey);
    }
    return { unstored: [], response };
  }

  protected override async _get(): Promise<LoadMessagesResult> {
    return this.readMessages();
  }

  protected override async _store(
    messages: Message[],
    response: Response,
  ): Promise<StoreMessagesResult> {
    return this.storeMessages(messages, response);
  }
}
