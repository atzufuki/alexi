/**
 * Database (ORM) session backend for Alexi.
 *
 * Mirrors Django's `django.contrib.sessions.backends.db` and
 * `django.contrib.sessions.models.Session`: persists sessions in the active
 * Alexi ORM database backend via {@link SessionModel}.
 *
 * @module @alexi/core/sessions/backends/database
 */

import {
  CharField,
  type DatabaseBackend,
  DateTimeField,
  getBackend,
  Manager,
  Model,
  TextField,
} from "../../db/mod.ts";
import type { SessionData, SessionStore } from "../types.ts";

// =============================================================================
// SessionModel (ORM Model)
// =============================================================================

/**
 * Built-in ORM model backing {@link DatabaseSessionBackend}.
 *
 * Mirrors Django's `django.contrib.sessions.models.Session`.
 */
export class SessionModel extends Model {
  /** Unique session key (primary key). */
  sessionKey: CharField = new CharField({ maxLength: 128, primaryKey: true });

  /** JSON-serialized session payload. */
  sessionData: TextField = new TextField({ default: "{}" });

  /** Expiration timestamp. */
  expireDate: DateTimeField = new DateTimeField();

  /** Default ORM manager. */
  static objects: Manager<SessionModel> = new Manager(SessionModel);

  /** Model metadata specifying the `alexi_sessions` table. */
  static override meta: { dbTable: string } = {
    dbTable: "alexi_sessions",
  };
}

// =============================================================================
// DatabaseSessionBackend
// =============================================================================

/**
 * Configuration options for {@link DatabaseSessionBackend}.
 */
export interface DatabaseSessionOptions {
  /**
   * Explicit {@link DatabaseBackend} instance to use.
   * When omitted, uses the default ORM backend from `getBackend()`.
   */
  backend?: DatabaseBackend;
}

/**
 * ORM-backed {@link SessionStore} implementation storing sessions in
 * {@link SessionModel}.
 */
export class DatabaseSessionBackend implements SessionStore {
  private readonly _backend?: DatabaseBackend;

  constructor(options: DatabaseSessionOptions = {}) {
    this._backend = options.backend;
  }

  private _getManager(): Manager<SessionModel> {
    return this._backend
      ? SessionModel.objects.using(this._backend)
      : SessionModel.objects.using(getBackend());
  }

  /**
   * Load session data for `sessionKey`, returning `null` if missing or expired.
   */
  async load(sessionKey: string): Promise<SessionData | null> {
    const manager = this._getManager();
    const record = await manager.filter({ sessionKey }).first();
    if (!record) return null;

    const expireDate = record.expireDate.get();
    if (expireDate && Date.now() > expireDate.getTime()) {
      await record.delete();
      return null;
    }

    const raw = record.sessionData.get();
    if (!raw) return {};

    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as SessionData;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Upsert session data into the database and return `sessionKey`.
   */
  async save(
    sessionKey: string,
    data: SessionData,
    maxAgeSeconds: number,
  ): Promise<string> {
    const manager = this._getManager();
    const expireDate = new Date(
      Date.now() + Math.max(0, maxAgeSeconds) * 1000,
    );
    const serialized = JSON.stringify(data);

    const existing = await manager.filter({ sessionKey }).first();
    if (existing) {
      existing.sessionData.set(serialized);
      existing.expireDate.set(expireDate);
      await existing.save();
    } else {
      await manager.create({
        sessionKey,
        sessionData: serialized,
        expireDate,
      });
    }

    return sessionKey;
  }

  /**
   * Delete a session row from the database.
   */
  async delete(sessionKey: string): Promise<void> {
    const manager = this._getManager();
    await manager.filter({ sessionKey }).delete();
  }

  /**
   * Check whether a non-expired session row exists for `sessionKey`.
   */
  async exists(sessionKey: string): Promise<boolean> {
    const data = await this.load(sessionKey);
    return data !== null;
  }

  /**
   * Delete all expired session rows from the database.
   */
  async clearExpired(): Promise<void> {
    const manager = this._getManager();
    await manager.filter({ expireDate__lt: new Date() }).delete();
  }
}
