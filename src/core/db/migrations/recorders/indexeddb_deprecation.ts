/**
 * IndexedDB Deprecation Recorder
 *
 * Tracks deprecated object stores and fields in IndexedDB using the
 * `_alexi_deprecations` object store.
 *
 * @module
 */

import type { IndexedDBBackendLike } from "../../backends/indexeddb/idb_types.ts";
import type { DeprecationInfo } from "../schema_editor.ts";
import type { DeprecationRecord, IDeprecationRecorder } from "./interfaces.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Stored deprecation record in `_alexi_deprecations`.
 */
interface StoredDeprecationRecord {
  type: "model" | "field";
  originalName: string;
  /** Primary key: deprecated store or field name (e.g. "_deprecated_0001_email"). */
  deprecatedName: string;
  migrationName: string;
  tableName: string;
  deprecatedAt: string;
  cleanedUp: boolean;
  cleanedUpAt: string | null;
}

// ============================================================================
// IndexedDB Deprecation Recorder
// ============================================================================

/**
 * IndexedDB Deprecation Recorder.
 *
 * Tracks deprecated models (renamed object stores) and fields (renamed record
 * properties) in the `_alexi_deprecations` object store so rollbacks and
 * delayed cleanup (`executor.cleanup()`) work identically to server backends.
 */
export class IndexedDBDeprecationRecorder implements IDeprecationRecorder {
  private _backend: IndexedDBBackendLike;
  private _storeName = "_alexi_deprecations";

  /** @param backend - Connected IndexedDB backend instance. */
  constructor(backend: IndexedDBBackendLike) {
    this._backend = backend;
  }

  private _toRecord(stored: StoredDeprecationRecord): DeprecationRecord {
    return {
      id: stored.deprecatedName,
      type: stored.type,
      originalName: stored.originalName,
      deprecatedName: stored.deprecatedName,
      migrationName: stored.migrationName,
      tableName: stored.tableName,
      deprecatedAt: new Date(stored.deprecatedAt),
      cleanedUp: stored.cleanedUp,
      cleanedUpAt: stored.cleanedUpAt ? new Date(stored.cleanedUpAt) : null,
    };
  }

  // ==========================================================================
  // Store Management
  // ==========================================================================

  /**
   * Ensure the `_alexi_deprecations` object store exists.
   */
  async ensureTable(): Promise<void> {
    await this._backend.ensureStore(this._storeName, "deprecatedName", false);
  }

  // ==========================================================================
  // Recording
  // ==========================================================================

  /**
   * Record a single deprecation.
   *
   * @param info - Deprecation metadata
   */
  async record(info: DeprecationInfo): Promise<void> {
    await this.recordMany([info]);
  }

  /**
   * Record multiple deprecations in a single atomic transaction.
   *
   * @param infos - Array of deprecation metadata entries
   */
  async recordMany(infos: DeprecationInfo[]): Promise<void> {
    if (infos.length === 0) return;

    await this.ensureTable();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);

      for (const info of infos) {
        const stored: StoredDeprecationRecord = {
          type: info.type,
          originalName: info.originalName,
          deprecatedName: info.deprecatedName,
          migrationName: info.migrationName,
          tableName: info.tableName,
          deprecatedAt: info.deprecatedAt.toISOString(),
          cleanedUp: false,
          cleanedUpAt: null,
        };
        store.put(stored);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  /**
   * Remove a deprecation record by its deprecated name.
   *
   * @param deprecatedName - The deprecated store or field name
   */
  async remove(deprecatedName: string): Promise<void> {
    await this.ensureTable();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);
      store.delete(deprecatedName);

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  // ==========================================================================
  // Querying
  // ==========================================================================

  /**
   * Return all recorded deprecations.
   *
   * @param includeCleanedUp - Include entries already marked cleaned up
   */
  async getAll(includeCleanedUp = false): Promise<DeprecationRecord[]> {
    await this.ensureTable();

    const stored = await new Promise<StoredDeprecationRecord[]>(
      (resolve, reject) => {
        const tx = this._backend.db.transaction(this._storeName, "readonly");
        const store = tx.objectStore(this._storeName);
        const req = store.getAll();

        req.onsuccess = () => {
          resolve((req.result as StoredDeprecationRecord[]) ?? []);
        };
        req.onerror = () => {
          reject(req.error);
        };
      },
    );

    return stored
      .filter((row) => includeCleanedUp || !row.cleanedUp)
      .map((row) => this._toRecord(row))
      .sort((a, b) => a.deprecatedAt.getTime() - b.deprecatedAt.getTime());
  }

  /**
   * Return deprecations created by a specific migration.
   *
   * @param migrationName - Migration name
   */
  async getForMigration(migrationName: string): Promise<DeprecationRecord[]> {
    const all = await this.getAll(true);
    return all.filter((r) => r.migrationName === migrationName);
  }

  /**
   * Return deprecations associated with a specific table/object store.
   *
   * @param tableName - Table / object store name
   */
  async getForTable(tableName: string): Promise<DeprecationRecord[]> {
    const all = await this.getAll(true);
    return all.filter((r) => r.tableName === tableName);
  }

  // ==========================================================================
  // Cleanup
  // ==========================================================================

  /**
   * Mark a deprecation entry as cleaned up.
   *
   * @param deprecatedName - The deprecated store or field name
   */
  async markCleanedUp(deprecatedName: string): Promise<void> {
    await this.ensureTable();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(this._storeName, "readwrite");
      const store = tx.objectStore(this._storeName);
      const getReq = store.get(deprecatedName);

      getReq.onsuccess = () => {
        const existing = getReq.result as StoredDeprecationRecord | undefined;
        if (existing) {
          const updated: StoredDeprecationRecord = {
            ...existing,
            cleanedUp: true,
            cleanedUpAt: new Date().toISOString(),
          };
          store.put(updated);
        }
      };

      getReq.onerror = () => reject(getReq.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  /**
   * Return pending deprecations older than `minAgeDays` that are ready for cleanup.
   *
   * @param minAgeDays - Minimum age in days (default: 30)
   */
  async getPendingCleanup(minAgeDays = 30): Promise<DeprecationRecord[]> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - minAgeDays);

    const all = await this.getAll(false);
    return all.filter((r) => r.deprecatedAt <= cutoffDate);
  }

  /**
   * Clear all deprecation records.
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
