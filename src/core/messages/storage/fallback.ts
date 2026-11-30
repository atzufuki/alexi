/**
 * Fallback flash message storage combining {@link CookieStorage} and
 * {@link SessionStorage}.
 *
 * Mirrors `django.contrib.messages.storage.fallback.FallbackStorage` (Django's
 * default `MESSAGE_STORAGE`):
 * - Small payloads are stored exclusively in signed cookies (avoiding
 *   unnecessary session writes).
 * - When messages exceed `CookieStorage.maxCookieSize`, overflow messages
 *   transparently spill into `SessionStorage` while preserving exact FIFO
 *   message order.
 *
 * @module @alexi/core/messages/storage/fallback
 */

import { getSession } from "../../sessions/middleware.ts";
import type { Message } from "../message.ts";
import {
  BaseStorage,
  type LoadMessagesResult,
  type StoreMessagesResult,
} from "./base.ts";
import { CookieStorage, type CookieStorageOptions } from "./cookie.ts";
import { SessionStorage, type SessionStorageOptions } from "./session.ts";

/**
 * Configuration options for {@link FallbackStorage}.
 */
export interface FallbackStorageOptions
  extends CookieStorageOptions, SessionStorageOptions {}

/**
 * Flash message storage that writes to {@link CookieStorage} first and spills
 * overflow messages into {@link SessionStorage}.
 */
export class FallbackStorage extends BaseStorage {
  readonly cookieStorage: CookieStorage;
  readonly sessionStorage: SessionStorage;
  private _usedSessionStorage = false;

  constructor(request: Request, options: FallbackStorageOptions = {}) {
    super(request);
    this.cookieStorage = new CookieStorage(request, options);
    this.sessionStorage = new SessionStorage(request, options);
  }

  protected override async _get(): Promise<LoadMessagesResult> {
    const cookieResult = await this.cookieStorage.readMessages();
    const combined: Message[] = [...cookieResult.messages];

    if (!cookieResult.allRetrieved) {
      this._usedSessionStorage = true;
      const sessionResult = this.sessionStorage.readMessages();
      combined.push(...sessionResult.messages);
    } else if (getSession(this.request)?.has(this.sessionStorage.sessionKey)) {
      // Defensive: also collect any messages already placed in session storage
      this._usedSessionStorage = true;
      const sessionResult = this.sessionStorage.readMessages();
      combined.push(...sessionResult.messages);
    }

    return { messages: combined, allRetrieved: true };
  }

  protected override async _store(
    messages: Message[],
    response: Response,
  ): Promise<StoreMessagesResult> {
    // Store oldest messages in cookie; overflow spills to session in FIFO order
    const cookieStoreResult = await this.cookieStorage.storeMessages(
      messages,
      response,
      false,
    );

    let nextResponse = cookieStoreResult.response;
    const unstored = cookieStoreResult.unstored;

    if (unstored.length > 0) {
      this._usedSessionStorage = true;
      const sessionStoreResult = this.sessionStorage.storeMessages(
        unstored,
        nextResponse,
      );
      nextResponse = sessionStoreResult.response;
      return { unstored: sessionStoreResult.unstored, response: nextResponse };
    }

    if (this._usedSessionStorage && getSession(this.request)) {
      const clearResult = this.sessionStorage.storeMessages([], nextResponse);
      nextResponse = clearResult.response;
    }

    return { unstored: [], response: nextResponse };
  }
}
