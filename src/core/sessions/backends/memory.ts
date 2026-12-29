/**
 * In-memory session backend for Alexi.
 *
 * Stores sessions in an in-process `Map`. Ideal for development, single-process
 * apps, and unit tests.
 *
 * @module @alexi/core/sessions/backends/memory
 */

import type { SessionData, SessionRecord, SessionStore } from "../types.ts";

/**
 * In-memory {@link SessionStore} implementation.
 */
export class MemorySessionBackend implements SessionStore {
  private readonly _store: Map<string, SessionRecord> = new Map();

  /**
   * Load session data for `sessionKey`, returning `null` if missing or expired.
   */
  async load(sessionKey: string): Promise<SessionData | null> {
    const record = this._store.get(sessionKey);
    if (!record) return null;

    if (Date.now() > record.expiresAt) {
      this._store.delete(sessionKey);
      return null;
    }

    // Clone via JSON roundtrip so in-flight mutations never leak before save()
    return JSON.parse(JSON.stringify(record.data)) as SessionData;
  }

  /**
   * Store session data in memory under `sessionKey` and return `sessionKey`.
   */
  async save(
    sessionKey: string,
    data: SessionData,
    maxAgeSeconds: number,
  ): Promise<string> {
    const expiresAt = Date.now() + Math.max(0, maxAgeSeconds) * 1000;
    this._store.set(sessionKey, {
      data: JSON.parse(JSON.stringify(data)) as SessionData,
      expiresAt,
    });
    return sessionKey;
  }

  /**
   * Delete a session from memory.
   */
  async delete(sessionKey: string): Promise<void> {
    this._store.delete(sessionKey);
  }

  /**
   * Return `true` if a non-expired session exists for `sessionKey`.
   */
  async exists(sessionKey: string): Promise<boolean> {
    const record = this._store.get(sessionKey);
    if (!record) return false;
    if (Date.now() > record.expiresAt) {
      this._store.delete(sessionKey);
      return false;
    }
    return true;
  }

  /**
   * Remove all expired sessions from memory.
   */
  async clearExpired(): Promise<void> {
    const now = Date.now();
    for (const [key, record] of this._store.entries()) {
      if (now > record.expiresAt) {
        this._store.delete(key);
      }
    }
  }

  /**
   * Remove all sessions from memory (useful in tests).
   */
  clear(): void {
    this._store.clear();
  }

  /**
   * Number of entries currently held in memory.
   */
  get size(): number {
    return this._store.size;
  }
}
