/**
 * IndexedDB Backend implementation for Alexi ORM
 *
 * This backend uses the browser's IndexedDB API for data persistence.
 * IndexedDB is an asynchronous key-value database available in browsers.
 *
 * NOTE: This module requires DOM types. Users should either:
 * - Run in a browser environment
 * - Add "dom" to their TypeScript lib config
 * - Use `/// <reference lib="dom" />` in their entry point
 *
 * @module
 */

import type {
  IDBDatabaseLike as IDBDatabase,
  IDBFactoryLike as IDBFactory,
  IDBOpenDBRequestLike as IDBOpenDBRequest,
  IDBRequestLike as IDBRequest,
  IDBTransactionLike as IDBTransaction,
  IDBValidKeyLike as IDBValidKey,
  IDBVersionChangeEventLike as IDBVersionChangeEvent,
} from "./idb_types.ts";

// Access global indexedDB factory (browser window, Web Worker, Service Worker, or fake-indexeddb)
function getIndexedDB(): IDBFactory {
  const factory = (globalThis as unknown as { indexedDB?: IDBFactory })
    .indexedDB;
  if (!factory) {
    throw new Error(
      "IndexedDB is not available in this environment. " +
        "IndexedDBBackend requires a browser, Service Worker, or a polyfill such as fake-indexeddb.",
    );
  }
  return factory;
}

import type { Model } from "../../models/model.ts";
import type {
  Aggregations,
  CompiledQuery,
  ParsedFilter,
  QueryOperation,
  QueryState,
} from "../../query/types.ts";
import {
  DatabaseBackend,
  type DatabaseConfig,
  type Transaction,
} from "../backend.ts";
import { evaluateExpression, isFExpression } from "../../query/f.ts";
import type { IBackendSchemaEditor } from "../../migrations/schema_editor.ts";
import { IndexedDBSchemaEditor } from "../../migrations/schema/indexeddb.ts";

// ============================================================================
// IndexedDB Configuration
// ============================================================================

/**
 * IndexedDB-specific configuration
 */
export interface IndexedDBConfig extends DatabaseConfig {
  engine: "indexeddb";
  /** Database version (used for schema migrations) */
  version?: number;
}

// ============================================================================
// IndexedDB Transaction
// ============================================================================

/**
 * Transaction implementation for IndexedDB
 *
 * Note: IndexedDB transactions auto-commit when all requests complete.
 * This wrapper tracks operations and commits them together.
 */
class IndexedDBTransaction implements Transaction {
  private _db: IDBDatabase;
  private _operations: Array<{
    type: "put" | "delete";
    storeName: string;
    key?: IDBValidKey;
    value?: unknown;
  }> = [];
  private _active = true;

  constructor(db: IDBDatabase) {
    this._db = db;
  }

  get isActive(): boolean {
    return this._active;
  }

  /**
   * Queue a put operation
   */
  queuePut(storeName: string, value: unknown, key?: IDBValidKey): void {
    this._operations.push({ type: "put", storeName, value, key });
  }

  /**
   * Queue a delete operation
   */
  queueDelete(storeName: string, key: IDBValidKey): void {
    this._operations.push({ type: "delete", storeName, key });
  }

  // deno-lint-ignore require-await
  async commit(): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }

    // Group operations by store name
    const storeNames = [...new Set(this._operations.map((op) => op.storeName))];

    if (storeNames.length === 0) {
      this._active = false;
      return;
    }

    // Create a transaction covering all stores
    const tx = this._db.transaction(storeNames, "readwrite");

    return new Promise((resolve, reject) => {
      tx.oncomplete = () => {
        this._active = false;
        resolve();
      };

      tx.onerror = () => {
        this._active = false;
        reject(tx.error);
      };

      tx.onabort = () => {
        this._active = false;
        reject(new Error("IndexedDB transaction aborted"));
      };

      for (const op of this._operations) {
        const store = tx.objectStore(op.storeName);
        if (op.type === "put") {
          if (op.key !== undefined) {
            store.put(op.value, op.key);
          } else {
            store.put(op.value);
          }
        } else {
          store.delete(op.key!);
        }
      }
    });
  }

  // deno-lint-ignore require-await
  async rollback(): Promise<void> {
    // Discard queued operations
    this._operations = [];
    this._active = false;
  }
}

// ============================================================================
// IndexedDB Backend
// ============================================================================

/**
 * IndexedDB database backend
 *
 * Uses the browser's IndexedDB for persistence.
 * Data is stored in object stores with auto-incrementing IDs.
 *
 * @example
 * ```ts
 * const backend = new IndexedDBBackend({ name: 'myapp', version: 1 });
 * await backend.connect();
 *
 * // Use with models
 * Article.objects.using(backend).all().fetch();
 * ```
 */
export class IndexedDBBackend extends DatabaseBackend {
  private _db: IDBDatabase | null = null;
  private _version: number = 0;
  private _storeNames: Set<string> = new Set();
  private _ensureStoreQueue: Promise<void> = Promise.resolve();

  constructor(
    config: IndexedDBConfig | { name: string; version?: number },
  ) {
    super({
      engine: "indexeddb",
      name: config.name,
      options: {},
    });
    // Version is determined dynamically - we use existing version or 1 for new DBs
  }

  /**
   * Get the IDBDatabase instance
   */
  get db(): IDBDatabase {
    if (!this._db) {
      throw new Error("IndexedDB backend is not connected");
    }
    return this._db;
  }

  /**
   * Get the current database version
   */
  get version(): number {
    return this._version;
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  async connect(): Promise<void> {
    if (this._connected) {
      return;
    }

    // First, open without version to get current version
    const idb = getIndexedDB();
    const currentVersion = await this._getCurrentVersion();
    this._version = currentVersion || 1;

    return new Promise((resolve, reject) => {
      const request = idb.open(this._config.name, this._version);

      request.onerror = () => {
        reject(request.error);
      };

      request.onsuccess = () => {
        this._db = request.result;
        this._connected = true;
        this._syncStoreNames();

        // Update version to actual version
        this._version = this._db.version;

        resolve();
      };

      request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
        const db = (event.target as unknown as IDBOpenDBRequest).result;

        // Create the _meta store for tracking metadata
        if (!db.objectStoreNames.contains("_meta")) {
          db.createObjectStore("_meta", { keyPath: "key" });
        }
      };
    });
  }

  /**
   * Sync the cached set of object store names from the live `IDBDatabase`.
   */
  private _syncStoreNames(): void {
    this._storeNames.clear();
    if (!this._db) return;
    for (let i = 0; i < this._db.objectStoreNames.length; i++) {
      this._storeNames.add(this._db.objectStoreNames[i]);
    }
  }

  /**
   * Get the current database version without triggering an upgrade
   */
  // deno-lint-ignore require-await
  private async _getCurrentVersion(): Promise<number> {
    const idb = getIndexedDB();
    return new Promise((resolve) => {
      // Open without version to get current version
      const request = idb.open(this._config.name);

      request.onsuccess = () => {
        const db = request.result;
        const version = db.version;
        db.close();
        resolve(version);
      };

      request.onerror = () => {
        // Database doesn't exist yet
        resolve(0);
      };
    });
  }

  // deno-lint-ignore require-await
  async disconnect(): Promise<void> {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
    this._connected = false;
    this._storeNames.clear();
  }

  /**
   * Execute a structural IndexedDB schema change inside a serialized
   * `versionchange` upgrade transaction.
   *
   * Closes the current connection, opens the database at `version + 1`,
   * invokes `upgradeFn(db, transaction)` inside `onupgradeneeded`, and updates
   * the active `IDBDatabase` handle and cached store list upon completion.
   *
   * If `upgradeFn` throws or the upgrade transaction aborts, the backend
   * automatically reopens the database at its previous version so subsequent
   * operations continue to work.
   */
  runSchemaUpgrade(
    upgradeFn: (db: IDBDatabase, transaction: IDBTransaction) => void,
  ): Promise<void> {
    this.ensureConnected();

    const queued = this._ensureStoreQueue.then(() =>
      this._doRunSchemaUpgrade(upgradeFn)
    );
    this._ensureStoreQueue = queued.catch(() => {});
    return queued;
  }

  private async _doRunSchemaUpgrade(
    upgradeFn: (db: IDBDatabase, transaction: IDBTransaction) => void,
  ): Promise<void> {
    this.ensureConnected();

    const idb = getIndexedDB();
    const previousVersion = this._version;
    const newVersion = this._version + 1;
    this._db?.close();
    this._db = null;

    let upgradeError: unknown = null;

    try {
      await new Promise<void>((resolve, reject) => {
        const request = idb.open(this._config.name, newVersion);
        let settled = false;

        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };

        request.onerror = () => {
          fail(upgradeError ?? request.error);
        };

        // If another connection holds the database open the upgrade is blocked
        // indefinitely. Log a warning — the upgrade will eventually proceed once
        // the blocking connection closes.
        request.onblocked = () => {
          console.warn(
            `[IndexedDB] upgrade to version ${newVersion} is blocked by another open connection — waiting for it to close`,
          );
        };

        request.onsuccess = () => {
          if (settled) {
            request.result.close();
            return;
          }
          this._db = request.result;
          this._version = this._db.version;
          this._syncStoreNames();
          settled = true;
          resolve();
        };

        request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
          const req = event.target as unknown as IDBOpenDBRequest;
          const db = req.result;
          const tx = req.transaction!;

          // Always ensure _meta store exists
          if (!db.objectStoreNames.contains("_meta")) {
            db.createObjectStore("_meta", { keyPath: "key" });
          }

          try {
            upgradeFn(db, tx);
          } catch (err) {
            upgradeError = err;
            try {
              tx.abort();
            } catch {
              // Transaction may already be aborting
            }
          }
        };
      });
    } catch (err) {
      // Reopen the database at its previous version so the backend remains
      // connected and usable after a failed/aborted upgrade.
      await new Promise<void>((resolve) => {
        const reopen = idb.open(this._config.name, previousVersion);
        reopen.onsuccess = () => {
          this._db = reopen.result;
          this._version = this._db.version;
          this._syncStoreNames();
          resolve();
        };
        reopen.onerror = () => {
          this._connected = false;
          resolve();
        };
      });
      throw err;
    }
  }

  /**
   * Ensure an object store exists, creating it if necessary via version upgrade.
   * Calls are serialized via a promise queue to prevent concurrent upgrades from
   * racing to close and reopen the IDB connection.
   *
   * Any caller that needs to use `this._db` after this call must also await
   * `this._ensureStoreQueue` to ensure no concurrent upgrade is in progress.
   */
  private _getStoreKeyConfig<T extends Model>(
    instance: T,
  ): { keyPath: string | string[]; autoIncrement: boolean; pkCols: string[] } {
    const pkCols = this.getPrimaryKeyColumns(instance);
    if (pkCols.length > 1) {
      return { keyPath: pkCols, autoIncrement: false, pkCols };
    }
    return { keyPath: pkCols[0], autoIncrement: true, pkCols };
  }

  private _pkMatches(
    record: Record<string, unknown>,
    pkCols: string[],
    excludeId: unknown,
  ): boolean {
    if (excludeId === undefined) return false;
    if (pkCols.length > 1) {
      if (!Array.isArray(excludeId) || excludeId.length !== pkCols.length) {
        return false;
      }
      return pkCols.every((col, i) => record[col] === excludeId[i]);
    }
    return record[pkCols[0]] === excludeId;
  }

  async ensureStore(
    storeName: string,
    keyPath: string | string[] = "id",
    autoIncrement = true,
  ): Promise<void> {
    if (this._storeNames.has(storeName)) {
      // Even if this store already exists, wait for any in-flight upgrade to
      // finish before the caller proceeds to use this._db.
      await this._ensureStoreQueue;
      return;
    }

    // Chain onto the existing queue so only one upgrade runs at a time.
    // The double-check inside _doEnsureStore handles the case where a previous
    // queued call already created this store.
    const queued = this._ensureStoreQueue.then(() =>
      this._doEnsureStore(storeName, keyPath, autoIncrement)
    );
    // Keep a reference to the current tail so new callers chain off this.
    this._ensureStoreQueue = queued.catch(() => {});
    return queued;
  }

  /**
   * Internal implementation of ensureStore – must only be called from the
   * serialised queue inside ensureStore().
   */
  private async _doEnsureStore(
    storeName: string,
    keyPath: string | string[] = "id",
    autoIncrement = true,
  ): Promise<void> {
    // Double-check: a previous queued call may have already created the store.
    if (this._storeNames.has(storeName)) {
      return;
    }

    await this._doRunSchemaUpgrade((db) => {
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, {
          keyPath,
          autoIncrement,
        });
      }
    });
  }

  // ============================================================================
  // Query Execution
  // ============================================================================

  async execute<T extends Model>(
    state: QueryState<T>,
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();

    const instance = new state.model();
    const tableName = instance.getTableName();
    const { keyPath, autoIncrement } = this._getStoreKeyConfig(instance);

    // Ensure the store exists, then wait for all queued upgrades to settle
    // before using this._db (a concurrent upgrade closes/reopens the connection).
    await this.ensureStore(tableName, keyPath, autoIncrement);
    await this._ensureStoreQueue;

    // Resolve nested FK lookups (e.g., projectRole__project = 123)
    const resolvedFilters = await this.resolveNestedFilters(
      state.model,
      state.filters,
    );
    const resolvedQFilters = state.qFilters && state.qFilters.length > 0
      ? await this.resolveNestedQFilters(state.model, state.qFilters)
      : [];

    const results: Record<string, unknown>[] = [];

    // Get all records from the store
    const records = await this._getAllFromStore(tableName);

    // Apply resolved flat filters and compound Q expression trees
    for (const record of records) {
      if (this.matchesQueryFilters(record, resolvedFilters, resolvedQFilters)) {
        results.push(record);
      }
    }

    // Apply ordering (respecting reversed flag)
    const sorted = this.sortRecords(results, state.ordering, state.reversed);

    // Apply field projection before distinct(*) when selectFields is specified
    const projected = state.selectFields.length > 0
      ? sorted.map((record) => {
        const selected: Record<string, unknown> = {};
        for (const field of state.selectFields) {
          selected[field] = record[field];
        }
        return selected;
      })
      : sorted;

    // Apply DISTINCT
    const deduped = this.applyDistinct(projected, state.distinctFields);

    // Apply limit and offset
    return this.applyLimitOffset(deduped, state.limit, state.offset);
  }

  // deno-lint-ignore require-await
  async executeRaw<R = unknown>(
    _query: string,
    _params?: unknown[],
  ): Promise<R[]> {
    throw new Error(
      "IndexedDB backend does not support raw SQL queries. Use execute() instead.",
    );
  }

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  async insert<T extends Model>(
    instance: T,
  ): Promise<Record<string, unknown>> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const { keyPath, autoIncrement, pkCols } = this._getStoreKeyConfig(
      instance,
    );
    const isComposite = pkCols.length > 1;
    await this.ensureStore(tableName, keyPath, autoIncrement);

    const data = instance.toDB();

    // Check unique field constraints before inserting
    await this._validateUniqueFields(instance, data);

    if (isComposite) {
      if (pkCols.some((c) => data[c] === null || data[c] === undefined)) {
        throw new Error(
          `Cannot insert '${instance.constructor.name}': all composite primary key columns (${
            pkCols.join(", ")
          }) must be non-null.`,
        );
      }

      return new Promise((resolve, reject) => {
        const tx = this._db!.transaction(tableName, "readwrite");
        const store = tx.objectStore(tableName);
        const request = store.add(data);

        request.onsuccess = () => {
          resolve(data);
        };

        request.onerror = () => {
          reject(request.error);
        };
      });
    }

    const pkCol = pkCols[0];
    // If PK is null/undefined, IndexedDB will auto-generate it
    const hasId = data[pkCol] !== null && data[pkCol] !== undefined;

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);

      let request: IDBRequest<IDBValidKey>;

      if (hasId) {
        request = store.put(data);
      } else {
        // Remove null PK so auto-increment works
        const insertData = { ...data };
        delete insertData[pkCol];
        request = store.add(insertData);
      }

      request.onsuccess = () => {
        // Get the generated ID if auto-incremented
        data[pkCol] = request.result as unknown;
        resolve(data);
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  async update<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const { keyPath, autoIncrement, pkCols } = this._getStoreKeyConfig(
      instance,
    );
    const isComposite = pkCols.length > 1;
    await this.ensureStore(tableName, keyPath, autoIncrement);

    const data = instance.toDB();
    const id = isComposite ? pkCols.map((c) => data[c]) : data[pkCols[0]];
    const hasId = isComposite
      ? (id as unknown[]).every((v) => v !== null && v !== undefined)
      : id !== null && id !== undefined;

    if (!hasId) {
      throw new Error("Cannot update a record without an ID");
    }

    // Check unique field constraints before updating (exclude current record)
    await this._validateUniqueFields(instance, data, id);

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);
      const request = store.put(data);

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  async partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const { keyPath, autoIncrement, pkCols } = this._getStoreKeyConfig(
      instance,
    );
    const isComposite = pkCols.length > 1;
    const pkColSet = new Set(pkCols);
    await this.ensureStore(tableName, keyPath, autoIncrement);

    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot partially update a record without an ID");
    }

    // Fetch the current stored record so we can merge only the changed fields
    const existing = await new Promise<Record<string, unknown> | undefined>(
      (resolve, reject) => {
        const tx = this._db!.transaction(tableName, "readonly");
        const store = tx.objectStore(tableName);
        const request = store.get(id as IDBValidKey);

        request.onsuccess = () => {
          resolve(request.result as Record<string, unknown> | undefined);
        };

        request.onerror = () => {
          reject(request.error);
        };
      },
    );

    const newData = instance.toDB();
    const merged: Record<string, unknown> = {
      ...(existing ?? {}),
    };
    if (isComposite && Array.isArray(id)) {
      for (let i = 0; i < pkCols.length; i++) {
        merged[pkCols[i]] = id[i];
      }
    } else {
      merged[pkCols[0]] = id;
    }

    for (const fieldName of fields) {
      const colName = this.resolveFieldColumnName(instance, fieldName);
      if (
        !pkColSet.has(colName) &&
        Object.prototype.hasOwnProperty.call(newData, colName)
      ) {
        merged[colName] = newData[colName];
      } else if (
        !pkColSet.has(fieldName) &&
        Object.prototype.hasOwnProperty.call(newData, fieldName)
      ) {
        merged[fieldName] = newData[fieldName];
      }
    }

    // Re-validate unique constraints for the merged state
    await this._validateUniqueFields(instance, merged, id);

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);
      const request = store.put(merged);

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  /**
   * Validate unique field constraints before insert/update
   */
  private async _validateUniqueFields<T extends Model>(
    instance: T,
    data: Record<string, unknown>,
    excludeId?: unknown,
  ): Promise<void> {
    const fields = instance.getFields();
    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);

    if (!this._storeNames.has(tableName)) {
      return; // Store doesn't exist yet, no conflicts possible
    }

    for (const [fieldName, field] of Object.entries(fields)) {
      if (field.options.unique && !field.options.primaryKey) {
        const colName = field.getColumnName();
        const value = data[colName];
        if (value === null || value === undefined) continue;

        // Check if any existing record has this value
        const allRecords = await new Promise<Record<string, unknown>[]>(
          (resolve, reject) => {
            const tx = this._db!.transaction(tableName, "readonly");
            const store = tx.objectStore(tableName);
            const request = store.getAll();

            request.onsuccess = () => {
              resolve(request.result as Record<string, unknown>[]);
            };

            request.onerror = () => {
              reject(request.error);
            };
          },
        );

        for (const record of allRecords) {
          // Skip the current record if updating
          if (this._pkMatches(record, pkCols, excludeId)) continue;

          // Check if field value matches (case-insensitive for strings)
          const existingValue = record[colName];
          const matches =
            typeof value === "string" && typeof existingValue === "string"
              ? value.toLowerCase() === existingValue.toLowerCase()
              : value === existingValue;

          if (matches) {
            throw new Error(
              `Unique constraint violation: ${fieldName} with value "${value}" already exists in ${tableName}`,
            );
          }
        }
      }
    }
  }

  // deno-lint-ignore require-await
  async delete<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    if (!this._storeNames.has(tableName)) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);
      const request = store.delete(id as IDBValidKey);

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  // deno-lint-ignore require-await
  async deleteById(tableName: string, id: unknown): Promise<void> {
    this.ensureConnected();

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    if (!this._storeNames.has(tableName)) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);
      const request = store.delete(id as IDBValidKey);

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  // deno-lint-ignore require-await
  async getById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<Record<string, unknown> | null> {
    this.ensureConnected();

    const instance = new model();
    const tableName = instance.getTableName();
    const entries = this.resolvePrimaryKeyEntries(instance, id);
    const lookupKey = entries.length > 1
      ? entries.map((e) => e.value)
      : entries[0].value;

    if (!this._storeNames.has(tableName)) {
      return null;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readonly");
      const store = tx.objectStore(tableName);
      const request = store.get(lookupKey as IDBValidKey);

      request.onsuccess = () => {
        resolve((request.result as Record<string, unknown>) ?? null);
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  async existsById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<boolean> {
    const record = await this.getById(model, id);
    return record !== null;
  }

  // ============================================================================
  // Bulk Operations
  // ============================================================================

  async bulkInsert<T extends Model>(
    instances: T[],
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();

    if (instances.length === 0) {
      return [];
    }

    const tableName = instances[0].getTableName();
    const { keyPath, autoIncrement, pkCols } = this._getStoreKeyConfig(
      instances[0],
    );
    const isComposite = pkCols.length > 1;

    // Validate all composite primary key rows up front so an invalid item
    // never causes earlier rows to commit mid-transaction.
    const rows = instances.map((instance) => {
      const data = instance.toDB();
      if (
        isComposite &&
        pkCols.some((c) => data[c] === null || data[c] === undefined)
      ) {
        throw new Error(
          `Cannot bulkInsert '${instance.constructor.name}': all composite primary key columns (${
            pkCols.join(", ")
          }) must be non-null.`,
        );
      }
      return data;
    });

    await this.ensureStore(tableName, keyPath, autoIncrement);

    const results: Record<string, unknown>[] = [];

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);

      let completed = 0;
      let hasError = false;

      for (const data of rows) {
        let request: IDBRequest<IDBValidKey>;

        if (isComposite) {
          request = store.add(data);
        } else {
          const pkCol = pkCols[0];
          const hasId = data[pkCol] !== null && data[pkCol] !== undefined;
          if (hasId) {
            request = store.put(data);
          } else {
            const insertData = { ...data };
            delete insertData[pkCol];
            request = store.add(insertData);
          }
        }

        request.onsuccess = () => {
          if (hasError) return;
          if (!isComposite) {
            data[pkCols[0]] = request.result as unknown;
          }
          results.push(data);
          completed++;

          if (completed === rows.length) {
            resolve(results);
          }
        };

        request.onerror = () => {
          if (hasError) return;
          hasError = true;
          try {
            tx.abort();
          } catch {
            // Transaction may already be aborting
          }
          reject(request.error);
        };
      }
    });
  }

  async bulkUpdate<T extends Model>(
    instances: T[],
    fields: string[],
  ): Promise<number> {
    this.ensureConnected();

    if (instances.length === 0 || fields.length === 0) {
      return 0;
    }

    const tableName = instances[0].getTableName();
    const { keyPath, autoIncrement, pkCols } = this._getStoreKeyConfig(
      instances[0],
    );
    const isComposite = pkCols.length > 1;
    const pkColSet = new Set(pkCols);
    await this.ensureStore(tableName, keyPath, autoIncrement);

    // Prepare merged records for each instance that has a primary key
    const toWrite: Record<string, unknown>[] = [];
    for (const instance of instances) {
      const newData = instance.toDB();
      const id = isComposite
        ? pkCols.map((c) => newData[c])
        : newData[pkCols[0]];
      const hasId = isComposite
        ? (id as unknown[]).every((v) => v !== null && v !== undefined)
        : id !== null && id !== undefined;
      if (!hasId) continue;

      const existing = await new Promise<Record<string, unknown> | undefined>(
        (resolve, reject) => {
          const tx = this._db!.transaction(tableName, "readonly");
          const store = tx.objectStore(tableName);
          const req = store.get(id as IDBValidKey);
          req.onsuccess = () =>
            resolve(req.result as Record<string, unknown> | undefined);
          req.onerror = () => reject(req.error);
        },
      );

      const merged: Record<string, unknown> = {
        ...(existing ?? {}),
      };
      if (isComposite && Array.isArray(id)) {
        for (let i = 0; i < pkCols.length; i++) {
          merged[pkCols[i]] = id[i];
        }
      } else {
        merged[pkCols[0]] = id;
      }

      let hasUpdates = false;
      for (const fieldName of fields) {
        const colName = this.resolveFieldColumnName(instance, fieldName);
        if (
          !pkColSet.has(colName) &&
          Object.prototype.hasOwnProperty.call(newData, colName)
        ) {
          merged[colName] = newData[colName];
          hasUpdates = true;
        } else if (
          !pkColSet.has(fieldName) &&
          Object.prototype.hasOwnProperty.call(newData, fieldName)
        ) {
          merged[fieldName] = newData[fieldName];
          hasUpdates = true;
        }
      }

      if (hasUpdates) {
        toWrite.push(merged);
      }
    }

    if (toWrite.length === 0) {
      return 0;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);

      let completed = 0;
      let hasError = false;

      for (const record of toWrite) {
        const request = store.put(record);

        request.onsuccess = () => {
          if (hasError) return;
          completed++;

          if (completed === toWrite.length) {
            resolve(completed);
          }
        };

        request.onerror = () => {
          if (hasError) return;
          hasError = true;
          reject(request.error);
        };
      }
    });
  }

  async updateMany<T extends Model>(
    state: QueryState<T>,
    values: Record<string, unknown>,
  ): Promise<number> {
    this.ensureConnected();

    const records = await this.execute(state);
    const instance = new state.model();
    const tableName = instance.getTableName();

    if (records.length === 0) {
      return 0;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);

      let completed = 0;
      let hasError = false;

      for (const record of records) {
        const resolvedValues: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(values)) {
          const col = this.resolveFieldColumnName(instance, key);
          resolvedValues[col] = isFExpression(val)
            ? evaluateExpression(val, (fName) => {
              const refCol = this.resolveFieldColumnName(instance, fName);
              return record[refCol] ?? record[fName];
            })
            : val;
        }
        const updated = { ...record, ...resolvedValues };
        const request = store.put(updated);

        request.onsuccess = () => {
          if (hasError) return;
          completed++;

          if (completed === records.length) {
            resolve(completed);
          }
        };

        request.onerror = () => {
          if (hasError) return;
          hasError = true;
          reject(request.error);
        };
      }
    });
  }

  async deleteMany<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const records = await this.execute(state);
    const instance = new state.model();
    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;

    if (records.length === 0) {
      return 0;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(tableName, "readwrite");
      const store = tx.objectStore(tableName);

      let completed = 0;
      let hasError = false;

      for (const record of records) {
        const key = isComposite
          ? pkCols.map((c) => record[c])
          : record[pkCols[0]];
        const request = store.delete(key as IDBValidKey);

        request.onsuccess = () => {
          if (hasError) return;
          completed++;

          if (completed === records.length) {
            resolve(completed);
          }
        };

        request.onerror = () => {
          if (hasError) return;
          hasError = true;
          reject(request.error);
        };
      }
    });
  }

  // ============================================================================
  // Aggregation
  // ============================================================================

  async count<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const instance = new state.model();
    const tableName = instance.getTableName();

    // Ensure the store exists
    if (!this._storeNames.has(tableName)) {
      return 0;
    }

    const resolvedFilters = await this.resolveNestedFilters(
      state.model,
      state.filters,
    );
    const resolvedQFilters = state.qFilters && state.qFilters.length > 0
      ? await this.resolveNestedQFilters(state.model, state.qFilters)
      : [];

    const records = await this._getAllFromStore(tableName);
    const matched: Record<string, unknown>[] = [];

    for (const record of records) {
      if (this.matchesQueryFilters(record, resolvedFilters, resolvedQFilters)) {
        matched.push(record);
      }
    }

    if (state.distinctFields.length > 0) {
      return this.applyDistinct(matched, state.distinctFields).length;
    }

    return matched.length;
  }

  async aggregate<T extends Model>(
    state: QueryState<T>,
    aggregations: Aggregations,
  ): Promise<Record<string, number>> {
    this.ensureConnected();

    const records = await this.execute(state);
    const results: Record<string, number> = {};

    for (const [alias, agg] of Object.entries(aggregations)) {
      switch (agg.func) {
        case "COUNT":
          if (agg.distinct && agg.field !== "*") {
            const uniqueValues = new Set(
              records.map((r) => r[agg.field]).filter((v) => v !== null),
            );
            results[alias] = uniqueValues.size;
          } else if (agg.field === "*") {
            results[alias] = records.length;
          } else {
            results[alias] = records.filter((r) => r[agg.field] !== null)
              .length;
          }
          break;

        case "SUM": {
          const sum = records.reduce((acc, r) => {
            const val = r[agg.field];
            return acc + (typeof val === "number" ? val : 0);
          }, 0);
          results[alias] = sum;
          break;
        }

        case "AVG": {
          const values = records
            .map((r) => r[agg.field])
            .filter((v): v is number => typeof v === "number");
          results[alias] = values.length > 0
            ? values.reduce((a, b) => a + b, 0) / values.length
            : 0;
          break;
        }

        case "MIN": {
          const values = records
            .map((r) => r[agg.field])
            .filter((v): v is number => typeof v === "number");
          results[alias] = values.length > 0 ? Math.min(...values) : 0;
          break;
        }

        case "MAX": {
          const values = records
            .map((r) => r[agg.field])
            .filter((v): v is number => typeof v === "number");
          results[alias] = values.length > 0 ? Math.max(...values) : 0;
          break;
        }
      }
    }

    return results;
  }

  // ============================================================================
  // Transactions
  // ============================================================================

  // deno-lint-ignore require-await
  async beginTransaction(): Promise<Transaction> {
    this.ensureConnected();
    return new IndexedDBTransaction(this._db!);
  }

  // ============================================================================
  // Schema Operations
  // ============================================================================

  /**
   * Get a hybrid schema editor for this IndexedDB backend.
   *
   * Returns an {@link IndexedDBSchemaEditor} implementing both
   * {@link SchemaEditor} and {@link IBackendSchemaEditor}.
   */
  getSchemaEditor(options?: { dryRun?: boolean }): IndexedDBSchemaEditor {
    this.ensureConnected();
    return new IndexedDBSchemaEditor(this, options);
  }

  /**
   * Get a migration-aware schema editor for use with {@link MigrationExecutor}.
   */
  getMigrationSchemaEditor(
    options?: { dryRun?: boolean },
  ): IBackendSchemaEditor {
    return this.getSchemaEditor(options);
  }

  async tableExists(tableName: string): Promise<boolean> {
    this.ensureConnected();
    await this._ensureStoreQueue;
    return this._db!.objectStoreNames.contains(tableName);
  }

  // ============================================================================
  // Flush
  // ============================================================================

  /**
   * Clear all records from every IndexedDB object store.
   *
   * @returns The number of object stores cleared.
   */
  async flush(): Promise<number> {
    this.ensureConnected();
    await this._ensureStoreQueue;
    const db = this._db!;
    const storeNames = Array.from(
      { length: db.objectStoreNames.length },
      (_, i) => db.objectStoreNames[i],
    );

    if (storeNames.length === 0) {
      return 0;
    }

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeNames, "readwrite");
      for (const name of storeNames) {
        tx.objectStore(name).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return storeNames.length;
  }

  // ============================================================================
  // Query Compilation
  // ============================================================================

  compile<T extends Model>(state: QueryState<T>): CompiledQuery {
    const instance = new state.model();
    const tableName = instance.getTableName();

    const operation: QueryOperation = {
      type: "select",
      table: tableName,
      filters: state.filters,
      ordering: state.ordering,
      fields: state.selectFields,
      limit: state.limit,
      offset: state.offset,
    };

    return {
      operation,
      params: [],
    };
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Get all records from an object store
   */
  // deno-lint-ignore require-await
  private async _getAllFromStore(
    storeName: string,
  ): Promise<Record<string, unknown>[]> {
    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const request = store.getAll();

      request.onsuccess = () => {
        resolve(request.result as Record<string, unknown>[]);
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  /**
   * Clear all data from a store
   */
  // deno-lint-ignore require-await
  async clearStore(storeName: string): Promise<void> {
    this.ensureConnected();

    if (!this._storeNames.has(storeName)) {
      return;
    }

    return new Promise((resolve, reject) => {
      const tx = this._db!.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      const request = store.clear();

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };
    });
  }

  /**
   * Delete the entire database
   */
  async deleteDatabase(): Promise<void> {
    await this.disconnect();

    const idb = getIndexedDB();
    return new Promise((resolve, reject) => {
      const request = idb.deleteDatabase(this._config.name);

      request.onsuccess = () => {
        resolve();
      };

      request.onerror = () => {
        reject(request.error);
      };

      request.onblocked = () => {
        reject(new Error("Database deletion blocked - close all connections"));
      };
    });
  }

  // ============================================================================
  // Nested Lookup Support
  // ============================================================================

  /**
   * Execute a simple filter query on a table
   *
   * Used by nested lookup resolution to query related tables.
   *
   * @param tableName - The table name to query
   * @param filters - Filters to apply
   * @returns Matching records
   */
  protected async executeSimpleFilter(
    tableName: string,
    filters: ParsedFilter[],
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();

    // Ensure the store exists
    await this.ensureStore(tableName);

    const results: Record<string, unknown>[] = [];

    // Get all records from the store
    const records = await this._getAllFromStore(tableName);

    // Apply filters using the base class method
    for (const record of records) {
      if (this.matchesFilters(record, filters)) {
        results.push(record);
      }
    }

    return results;
  }
}
