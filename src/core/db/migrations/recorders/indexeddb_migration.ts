/**
 * IndexedDB Migration Recorder
 *
 * Tracks which migrations have been applied in browser/Service Worker
 * IndexedDB databases using the `_alexi_migrations` object store.
 *
 * @module
 */

import type { IndexedDBBackendLike } from "../../backends/indexeddb/idb_types.ts";
import type { IMigrationRecorder, MigrationRecord } from "./interfaces.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Stored migration record in the `_alexi_migrations` object store.
 */
interface StoredMigrationRecord {
  /** Primary key: full migration name (e.g. "users.0001_initial"). */
  name: string;
  /** App label (e.g. "users"). */
  appLabel: string;
  /** ISO-8601 timestamp of when the migration was applied. */
  appliedAt: string;
}

// ============================================================================
// IndexedDB Migration Recorder
// ============================================================================

/**
 * IndexedDB Migration Recorder.
 *
 * Persists applied migration history in the `_alexi_migrations` object store
 * (keyed by `name`). Always resolves the active `IDBDatabase` handle through
 * the {@link IndexedDBBackendLike} instance so schema version upgrades never
 * leave the recorder holding a closed database connection.
 *
 * @example
 * ```ts
 * const recorder = new IndexedDBMigrationRecorder(backend);
 * await recorder.ensureTable();
 * await recorder.recordApplied("users.0001_initial", "users");
 * const applied = await recorder.isApplied("users.0001_initial"); // true
 * ```
 */
export class IndexedDBMigrationRecorder implements IMigrationRecorder {
  private _backend: IndexedDBBackendLike;
  private _storeName = "_alexi_migrations";

  /** @param backend - Connected IndexedDB backend instance. */
  constructor(backend: IndexedDBBackendLike) {
    this._backend = backend;
  }

  // ==========================================================================
  // Store Management
  // ==========================================================================

  /**
   * Ensure the `_alexi_migrations` object store exists.
   */
  async ensureTable(): Promise<void> {
    await this._backend.ensureStore(this._storeName, "name", false);
  }

  // ==========================================================================
  // Migration Tracking
  // ==========================================================================

  /**
   * Check whether a migration has been applied.
   *
   * @param fullName - Full migration name (e.g., "users.0001_initial")
   */
  async isApplied(fullName: string): Promise<boolean> {
    await this.ensureTable();

    return await new Promise<boolean>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readonly");
      const store = tx.objectStore(this._storeName);
      const req = store.get(fullName);

      req.onsuccess = () => {
        resolve(req.result !== undefined && req.result !== null);
      };
      req.onerror = () => {
        reject(req.error);
      };
    });
  }

  /**
   * Return all applied migrations sorted chronologically by `appliedAt`.
   */
  async getAppliedMigrations(): Promise<MigrationRecord[]> {
    await this.ensureTable();

    const stored = await new Promise<StoredMigrationRecord[]>(
      (resolve, reject) => {
        const tx = this._backend.db.transaction(this._storeName, "readonly");
        const store = tx.objectStore(this._storeName);
        const req = store.getAll();

        req.onsuccess = () => {
          resolve((req.result as StoredMigrationRecord[]) ?? []);
        };
        req.onerror = () => {
          reject(req.error);
        };
      },
    );

    return stored
      .map((row) => ({
        name: row.name,
        appLabel: row.appLabel,
        appliedAt: new Date(row.appliedAt),
      }))
      .sort((a, b) => {
        const diff = a.appliedAt.getTime() - b.appliedAt.getTime();
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      });
  }

  /**
   * Return all applied migrations belonging to a specific app.
   *
   * @param appLabel - App label to filter by
   */
  async getAppliedForApp(appLabel: string): Promise<MigrationRecord[]> {
    const all = await this.getAppliedMigrations();
    return all.filter((r) => r.appLabel === appLabel);
  }

  /**
   * Record that a migration has been applied.
   *
   * Uses `put()` so re-recording an already-present migration name is
   * idempotent.
   *
   * @param fullName - Full migration name
   * @param appLabel - App label
   */
  async recordApplied(fullName: string, appLabel: string): Promise<void> {
    await this.ensureTable();

    const record: StoredMigrationRecord = {
      name: fullName,
      appLabel,
      appliedAt: new Date().toISOString(),
    };

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);
      store.put(record);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  /**
   * Record that a migration has been unapplied (rolled back).
   *
   * @param fullName - Full migration name
   */
  async recordUnapplied(fullName: string): Promise<void> {
    await this.ensureTable();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);
      store.delete(fullName);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  /**
   * Return the most recently applied migration for an app, or `null` if none.
   *
   * @param appLabel - App label
   */
  async getLatestForApp(appLabel: string): Promise<MigrationRecord | null> {
    const appMigrations = await this.getAppliedForApp(appLabel);
    if (appMigrations.length === 0) return null;
    return appMigrations[appMigrations.length - 1];
  }

  /**
   * Remove all migration records from `_alexi_migrations`.
   */
  async clear(): Promise<void> {
    await this.ensureTable();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);
      store.clear();

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }
}
