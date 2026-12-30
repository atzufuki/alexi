/**
 * IndexedDB Migration Schema Editor (Approach D — Hybrid)
 *
 * Implements both {@link IBackendSchemaEditor} and {@link SchemaEditor} for
 * browser / Service Worker IndexedDB backends using a hybrid strategy:
 *
 * - **Structural operations** (`createTable`, `dropTable`, `renameTable`,
 *   `createIndex`, `dropIndex`) execute inside native IndexedDB `versionchange`
 *   upgrades via {@link IndexedDBBackendLike.runSchemaUpgrade}.
 * - **Data operations** (`addColumn` default backfill, `dropColumn`,
 *   `renameColumn`, `copyColumnData`, `runDataMigration`) execute inside
 *   single atomic `readwrite` IndexedDB cursor transactions.
 * - **Schema metadata** (table/column/constraint bookkeeping) is stored in the
 *   `_meta` object store so `columnExists()` and `alterColumn()` work reliably
 *   even on empty object stores.
 *
 * Pure TypeScript with zero Deno-only APIs and zero external dependencies.
 *
 * @module
 */

import type { Model } from "../../models/model.ts";
import type { Field } from "../../fields/field.ts";
import type { SchemaEditor } from "../../backends/backend.ts";
import type {
  IDBObjectStoreLike,
  IndexedDBBackendLike,
} from "../../backends/indexeddb/idb_types.ts";
import {
  type CreateIndexOptions,
  defaultIndexName,
  type IBackendSchemaEditor,
  parseIndexField,
  type SQLStatement,
} from "../schema_editor.ts";

// deno-lint-ignore no-explicit-any
type AnyField = Field<any>;

/**
 * Row transformation callback for {@link IndexedDBSchemaEditor.runDataMigration}.
 *
 * - Return a modified record object to update the stored entry.
 * - Return `null` to delete the stored entry.
 * - Return `undefined` to leave the stored entry untouched.
 */
export type IndexedDBDataTransform = (
  record: Record<string, unknown>,
) => Record<string, unknown> | null | undefined;

interface PlannedIndex {
  name: string;
  columns: string[];
  unique: boolean;
}

const META_STORE_NAME = "_meta";

// ============================================================================
// IndexedDB Schema Editor
// ============================================================================

/**
 * Hybrid schema editor for IndexedDB migrations.
 *
 * Uses native IndexedDB version upgrades for object stores and indexes, and
 * transactional cursor scans for record-level column/data migrations.
 *
 * @example
 * ```ts
 * const editor = backend.getSchemaEditor();
 * await editor.createTable(UserModel);
 * await editor.createIndex(UserModel, ["email"], { unique: true });
 * await editor.runDataMigration("users", (record) => ({
 *   ...record,
 *   email: String(record.email ?? "").toLowerCase(),
 * }));
 * ```
 */
export class IndexedDBSchemaEditor
  implements IBackendSchemaEditor, SchemaEditor {
  private _backend: IndexedDBBackendLike;
  private _dryRun: boolean;
  private _statements: SQLStatement[] = [];

  constructor(
    backend: IndexedDBBackendLike,
    options?: { dryRun?: boolean },
  ) {
    this._backend = backend;
    this._dryRun = options?.dryRun ?? false;
  }

  // ==========================================================================
  // Table / Object Store Operations (Native IDB Version Upgrades)
  // ==========================================================================

  /**
   * Create an IndexedDB object store and its declared indexes for a model.
   *
   * Idempotent: if the object store and all declared indexes already exist,
   * no IndexedDB version upgrade is triggered.
   */
  async createTable(model: typeof Model): Promise<void> {
    if (
      Object.prototype.hasOwnProperty.call(model, "meta") &&
      model.meta?.abstract
    ) {
      throw new Error(
        `Cannot create table for abstract model '${model.name}'.`,
      );
    }

    const tableName = this._getTableName(model);
    this._log(`CREATE OBJECT STORE ${tableName}`);

    if (this._dryRun) return;

    // Inspect model fields & meta to determine keyPath, columns, and indexes
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)() as Model;
    const fields = typeof instance.getFields === "function"
      ? instance.getFields()
      : this._extractFieldsFallback(instance);

    const pkFields = typeof instance.getPrimaryKeyFields === "function"
      ? instance.getPrimaryKeyFields()
      : [];
    const pkField = typeof instance.getPrimaryKeyField === "function"
      ? instance.getPrimaryKeyField()
      : undefined;
    const isCompositePk = pkFields.length > 1;
    const keyPath: string | string[] = isCompositePk
      ? pkFields.map((f) => f.getColumnName())
      : (pkField?.getColumnName() ?? "id");
    const autoIncrement = !isCompositePk;

    const plannedIndexes = this._collectModelIndexes(model, tableName, fields);

    // Check whether an upgrade is actually needed (store missing or index missing)
    const storeExists = await this._backend.tableExists(tableName);
    const missingIndexes = storeExists
      ? this._getMissingIndexes(tableName, plannedIndexes)
      : plannedIndexes;

    if (!storeExists || missingIndexes.length > 0) {
      await this._backend.runSchemaUpgrade((db, tx) => {
        let store: IDBObjectStoreLike;
        if (!db.objectStoreNames.contains(tableName)) {
          store = db.createObjectStore(tableName, {
            keyPath,
            autoIncrement,
          });
        } else {
          store = tx.objectStore(tableName);
        }

        for (const idx of missingIndexes) {
          if (!store.indexNames.contains(idx.name)) {
            const keyPathCols = idx.columns.map((c) => parseIndexField(c).name);
            const indexKeyPath = keyPathCols.length === 1
              ? keyPathCols[0]
              : keyPathCols;
            store.createIndex(idx.name, indexKeyPath, { unique: idx.unique });
          }
        }
      });
    }

    // Record table & column metadata in _meta
    const now = new Date().toISOString();
    const metaEntries: Array<Record<string, unknown>> = [
      {
        key: this._tableMetaKey(tableName),
        kind: "table",
        tableName,
        model: model.name,
        keyPath,
        createdAt: now,
      },
    ];

    for (const [fieldName, field] of Object.entries(fields)) {
      const colName = this._resolveFieldColumnName(fieldName, field);
      if (!colName) continue;
      metaEntries.push({
        key: this._columnMetaKey(tableName, colName),
        kind: "column",
        tableName,
        name: colName,
        type: this._getFieldTypeName(field),
        createdAt: now,
      });
    }

    await this._putMetaEntries(metaEntries);
  }

  /**
   * Permanently delete an IndexedDB object store and its metadata.
   *
   * Idempotent: if the object store does not exist, no version upgrade occurs.
   */
  async dropTable(modelOrTableName: typeof Model | string): Promise<void> {
    const tableName = typeof modelOrTableName === "string"
      ? modelOrTableName
      : this._getTableName(modelOrTableName);

    this._log(`DROP OBJECT STORE ${tableName}`);

    if (this._dryRun) return;

    if (await this._backend.tableExists(tableName)) {
      await this._backend.runSchemaUpgrade((db) => {
        if (db.objectStoreNames.contains(tableName)) {
          db.deleteObjectStore(tableName);
        }
      });
    }

    await this._deleteTableMeta(tableName);
  }

  /**
   * Rename an IndexedDB object store via native IndexedDB 2.0 `store.name = newName`
   * inside a `versionchange` upgrade.
   *
   * Preserves all stored records, primary keys, auto-increment counters, and
   * indexes in O(1) without copying data.
   */
  async renameTable(oldName: string, newName: string): Promise<void> {
    this._log(`RENAME OBJECT STORE ${oldName} TO ${newName}`);

    if (this._dryRun || oldName === newName) return;

    const exists = await this._backend.tableExists(oldName);
    if (!exists) {
      throw new Error(`Object store "${oldName}" does not exist`);
    }

    await this._backend.runSchemaUpgrade((db, tx) => {
      if (db.objectStoreNames.contains(oldName)) {
        tx.objectStore(oldName).name = newName;
      }
    });

    await this._renameTableMeta(oldName, newName);
  }

  /**
   * Check whether an object store exists in the IndexedDB database.
   */
  async tableExists(tableName: string): Promise<boolean> {
    if (this._dryRun) return false;
    return await this._backend.tableExists(tableName);
  }

  /**
   * Check whether a column/property exists on an object store.
   *
   * Checks both schema metadata in `_meta` (so empty stores still report
   * migrated columns accurately) and existing records in the object store
   * (so pre-migration data written directly via `ensureStore()` is detected).
   */
  async columnExists(
    tableName: string,
    columnName: string,
  ): Promise<boolean> {
    if (this._dryRun) return false;

    const meta = await this._getMetaEntry(
      this._columnMetaKey(tableName, columnName),
    );
    if (meta !== undefined) {
      return true;
    }

    if (!(await this._backend.tableExists(tableName))) {
      return false;
    }

    return await new Promise<boolean>((resolve, reject) => {
      const tx = this._backend.db.transaction(tableName, "readonly");
      const store = tx.objectStore(tableName);
      const req = store.openCursor();
      let found = false;

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(found);
          return;
        }
        const record = cursor.value as Record<string, unknown> | null;
        if (
          record &&
          typeof record === "object" &&
          Object.prototype.hasOwnProperty.call(record, columnName)
        ) {
          found = true;
          resolve(true);
          return;
        }
        cursor.continue();
      };

      req.onerror = () => reject(req.error);
    });
  }

  // ==========================================================================
  // Column / Field Operations (Transactional Data Migrations)
  // ==========================================================================

  /**
   * Add a column to an object store.
   *
   * - Records column metadata in `_meta`.
   * - If the field defines a `default` value (static or factory function),
   *   atomically backfills existing records that do not yet have the property.
   * - If the field declares `dbIndex` or `unique` (and is not a temporary
   *   internal column), creates the corresponding IndexedDB index.
   */
  async addColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void> {
    const resolvedCol = this._resolveColumnNameForAdd(columnName, field);
    this._log(`ADD COLUMN ${tableName}.${resolvedCol}`);

    if (this._dryRun) return;

    await this._putMetaEntries([
      {
        key: this._columnMetaKey(tableName, resolvedCol),
        kind: "column",
        tableName,
        name: resolvedCol,
        type: this._getFieldTypeName(field),
        addedAt: new Date().toISOString(),
      },
    ]);

    const storeExists = await this._backend.tableExists(tableName);
    if (!storeExists) return;

    const fieldOptions = (field as unknown as {
      options?: {
        default?: unknown;
        dbIndex?: boolean;
        unique?: boolean;
        primaryKey?: boolean;
      };
    })?.options;

    // Backfill default value into existing records atomically
    if (fieldOptions && fieldOptions.default !== undefined) {
      const defaultSpec = fieldOptions.default;
      await this._transformStoreRecords(tableName, (record) => {
        if (
          !Object.prototype.hasOwnProperty.call(record, resolvedCol) ||
          record[resolvedCol] === undefined
        ) {
          const val = typeof defaultSpec === "function"
            ? (defaultSpec as () => unknown)()
            : defaultSpec;
          return { ...record, [resolvedCol]: val };
        }
        return undefined;
      });
    }

    // Create native IndexedDB index if the field specifies dbIndex or unique
    if (
      fieldOptions &&
      !resolvedCol.startsWith("_temp_") &&
      (fieldOptions.dbIndex === true ||
        (fieldOptions.unique === true && !fieldOptions.primaryKey))
    ) {
      await this.createIndex(tableName, [resolvedCol], {
        unique: Boolean(fieldOptions.unique),
      });
    }
  }

  /**
   * Permanently remove a property from all records in an object store in a
   * single atomic `readwrite` transaction and remove its column metadata.
   */
  async dropColumn(tableName: string, columnName: string): Promise<void> {
    this._log(`DROP COLUMN ${tableName}.${columnName}`);

    if (this._dryRun) return;

    if (await this._backend.tableExists(tableName)) {
      await this._transformStoreRecords(tableName, (record) => {
        if (Object.prototype.hasOwnProperty.call(record, columnName)) {
          const updated = { ...record };
          delete updated[columnName];
          return updated;
        }
        return undefined;
      });
    }

    await this._deleteMetaKeys([this._columnMetaKey(tableName, columnName)]);
  }

  /**
   * Rename a property across all records in an object store in a single atomic
   * `readwrite` transaction and update its column metadata.
   */
  async renameColumn(
    tableName: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    this._log(`RENAME COLUMN ${tableName}.${oldName} TO ${newName}`);

    if (this._dryRun || oldName === newName) return;

    if (await this._backend.tableExists(tableName)) {
      await this._transformStoreRecords(tableName, (record) => {
        if (Object.prototype.hasOwnProperty.call(record, oldName)) {
          const updated = { ...record };
          updated[newName] = updated[oldName];
          delete updated[oldName];
          return updated;
        }
        return undefined;
      });
    }

    const oldMeta = await this._getMetaEntry(
      this._columnMetaKey(tableName, oldName),
    );
    if (oldMeta) {
      await this._putMetaEntries([
        {
          ...oldMeta,
          key: this._columnMetaKey(tableName, newName),
          name: newName,
          renamedFrom: oldName,
          renamedAt: new Date().toISOString(),
        },
      ]);
      await this._deleteMetaKeys([this._columnMetaKey(tableName, oldName)]);
    }
  }

  /**
   * Update column metadata when altering a field definition.
   *
   * Complex type conversions are handled by {@link MigrationSchemaEditor.alterField}
   * (via `addColumn` → `copyColumnData` → `renameColumn`) or
   * {@link runDataMigration}.
   */
  async alterColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void> {
    this._log(`ALTER COLUMN ${tableName}.${columnName}`);

    if (this._dryRun) return;

    const existing = await this._getMetaEntry(
      this._columnMetaKey(tableName, columnName),
    );
    await this._putMetaEntries([
      {
        ...(existing ?? {}),
        key: this._columnMetaKey(tableName, columnName),
        kind: "column",
        tableName,
        name: columnName,
        type: this._getFieldTypeName(field),
        alteredAt: new Date().toISOString(),
      },
    ]);
  }

  /**
   * Add a field defined on a model to its object store (`SchemaEditor` API).
   */
  async addField(model: typeof Model, fieldName: string): Promise<void> {
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)();
    const field = (instance as Record<string, unknown>)[fieldName] as AnyField;
    if (!field) {
      throw new Error(`Field ${fieldName} not found on model ${model.name}`);
    }
    await this.addColumn(this._getTableName(model), fieldName, field);
  }

  /**
   * Remove a field from a model's object store (`SchemaEditor` API).
   */
  async removeField(model: typeof Model, fieldName: string): Promise<void> {
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)() as Model;
    const fields = typeof instance.getFields === "function"
      ? instance.getFields()
      : {};
    const field = fields[fieldName];
    const columnName = field ? field.getColumnName() : fieldName;
    await this.dropColumn(this._getTableName(model), columnName);
  }

  // ==========================================================================
  // Index Operations (Native IDB Version Upgrades)
  // ==========================================================================

  /**
   * Create a native IndexedDB index on an object store.
   *
   * Supports both single-column (`keyPath: string`) and compound
   * (`keyPath: string[]`) indexes as well as `{ unique: true }`.
   * Idempotent: if an index with the same name already exists, no version
   * upgrade is performed.
   */
  async createIndex(
    modelOrTable: typeof Model | string,
    columns: string[],
    options?: CreateIndexOptions,
  ): Promise<void> {
    const tableName = typeof modelOrTable === "string"
      ? modelOrTable
      : this._getTableName(modelOrTable);
    const indexName = options?.name ?? defaultIndexName(tableName, columns);
    const unique = options?.unique ?? false;

    this._log(
      `CREATE ${unique ? "UNIQUE " : ""}INDEX ${indexName} ON ${tableName}(${
        columns.join(", ")
      })`,
    );

    if (this._dryRun) return;

    const storeExists = await this._backend.tableExists(tableName);
    if (!storeExists) {
      throw new Error(`Object store "${tableName}" does not exist`);
    }

    // Skip upgrade if index already exists on this store
    if (this._indexExistsOnStore(tableName, indexName)) {
      return;
    }

    const keyPathCols = columns.map((c) => parseIndexField(c).name);
    const keyPath = keyPathCols.length === 1 ? keyPathCols[0] : keyPathCols;

    await this._backend.runSchemaUpgrade((_db, tx) => {
      const store = tx.objectStore(tableName);
      if (!store.indexNames.contains(indexName)) {
        store.createIndex(indexName, keyPath, { unique });
      }
    });
  }

  /**
   * Drop a native IndexedDB index by `(indexName)` or `(model, indexName)`.
   *
   * When only `indexName` is provided (per {@link IBackendSchemaEditor}), scans
   * all object stores to locate the owning store automatically.
   * Idempotent: if the index does not exist, no version upgrade is performed.
   */
  async dropIndex(
    modelOrIndexName: typeof Model | string,
    indexName?: string,
  ): Promise<void> {
    const targetTableName = typeof modelOrIndexName === "string"
      ? undefined
      : this._getTableName(modelOrIndexName);
    const resolvedName = typeof modelOrIndexName === "string"
      ? modelOrIndexName
      : (indexName ?? "");

    this._log(`DROP INDEX ${resolvedName}`);

    if (this._dryRun || !resolvedName) return;

    const owningStores = this._findStoresWithIndex(
      resolvedName,
      targetTableName,
    );
    if (owningStores.length === 0) {
      return;
    }

    await this._backend.runSchemaUpgrade((_db, tx) => {
      for (const storeName of owningStores) {
        const store = tx.objectStore(storeName);
        if (store.indexNames.contains(resolvedName)) {
          store.deleteIndex(resolvedName);
        }
      }
    });
  }

  // ==========================================================================
  // Data Migration Operations (Transactional Cursor Scans)
  // ==========================================================================

  /**
   * Copy values from `sourceColumn` to `targetColumn` on all records in a
   * single atomic `readwrite` transaction.
   */
  async copyColumnData(
    tableName: string,
    sourceColumn: string,
    targetColumn: string,
    _transform?: string,
  ): Promise<void> {
    this._log(`COPY DATA ${tableName}.${sourceColumn} TO ${targetColumn}`);

    if (this._dryRun) return;

    if (!(await this._backend.tableExists(tableName))) return;

    await this._transformStoreRecords(tableName, (record) => {
      if (Object.prototype.hasOwnProperty.call(record, sourceColumn)) {
        return {
          ...record,
          [targetColumn]: record[sourceColumn],
        };
      }
      return undefined;
    });
  }

  /**
   * Execute an atomic transactional data migration over every record in an
   * object store.
   *
   * All updates and deletions run inside a single IndexedDB `readwrite`
   * transaction. If `transform` throws for any record, the transaction is
   * aborted and no partial changes are persisted.
   *
   * @param modelOrTable - Model class or object store name
   * @param transform - Per-record transform function:
   *   - return an object to replace the record
   *   - return `null` to delete the record
   *   - return `undefined` to keep the record unchanged
   * @returns Number of records updated or deleted
   */
  async runDataMigration(
    modelOrTable: typeof Model | string,
    transform: IndexedDBDataTransform,
  ): Promise<number> {
    const tableName = typeof modelOrTable === "string"
      ? modelOrTable
      : this._getTableName(modelOrTable);

    this._log(`RUN DATA MIGRATION ON ${tableName}`);

    if (this._dryRun) return 0;

    if (!(await this._backend.tableExists(tableName))) {
      return 0;
    }

    return await this._transformStoreRecords(tableName, transform);
  }

  // ==========================================================================
  // Constraint Operations (Metadata-Only in IndexedDB)
  // ==========================================================================

  /**
   * Record foreign-key constraint metadata in `_meta` (IndexedDB does not
   * enforce referential integrity natively).
   */
  async addForeignKey(
    tableName: string,
    columnName: string,
    referencedTable: string,
    referencedColumn: string,
    onDelete = "CASCADE",
  ): Promise<void> {
    this._log(
      `ADD FK ${tableName}.${columnName} -> ${referencedTable}.${referencedColumn}`,
    );

    if (this._dryRun) return;

    await this._putMetaEntries([
      {
        key: this._constraintMetaKey(tableName, `fk_${columnName}`),
        kind: "constraint",
        type: "foreign_key",
        tableName,
        column: columnName,
        referencedTable,
        referencedColumn,
        onDelete,
        createdAt: new Date().toISOString(),
      },
    ]);
  }

  /**
   * Remove constraint metadata from `_meta`.
   */
  async dropConstraint(
    tableName: string,
    constraintName: string,
  ): Promise<void> {
    this._log(`DROP CONSTRAINT ${tableName}.${constraintName}`);

    if (this._dryRun) return;

    await this._deleteMetaKeys([
      this._constraintMetaKey(tableName, constraintName),
    ]);
  }

  // ==========================================================================
  // Raw SQL (No-op for IndexedDB)
  // ==========================================================================

  /**
   * IndexedDB does not execute SQL; logs the statement and warns outside
   * dry-run mode.
   */
  async executeRaw(sql: string, _params?: unknown[]): Promise<void> {
    this._log(`RAW: ${sql}`);
    if (!this._dryRun) {
      console.warn("executeRaw() is not supported for IndexedDB backend");
    }
    await Promise.resolve();
  }

  /**
   * Return the list of operations recorded by this editor (useful for dry-run
   * inspection and debugging).
   */
  getGeneratedSQL(): SQLStatement[] {
    return [...this._statements];
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  private _log(operation: string): void {
    this._statements.push({
      sql: operation,
      description: operation,
    });
  }

  private _getTableName(model: typeof Model): string {
    const meta = (model as unknown as { meta?: { dbTable?: string } }).meta;
    if (meta?.dbTable) {
      return meta.dbTable;
    }
    if (typeof model.getTableName === "function") {
      return model.getTableName();
    }
    return model.name.toLowerCase().replace(/model$/i, "");
  }

  private _getFieldTypeName(field: unknown): string {
    const f = field as { _type?: string; constructor?: { name?: string } };
    return f?._type ?? f?.constructor?.name ?? "unknown";
  }

  private _extractFieldsFallback(instance: Model): Record<string, AnyField> {
    const result: Record<string, AnyField> = {};
    for (const [key, value] of Object.entries(instance)) {
      if (key.startsWith("_") || key === "pk") continue;
      if (value && typeof value === "object") {
        result[key] = value as AnyField;
      }
    }
    return result;
  }

  private _resolveFieldColumnName(
    fieldName: string,
    field: AnyField,
  ): string | null {
    const typeName = this._getFieldTypeName(field);
    if (
      typeName === "ManyToManyField" || typeName === "CompositePrimaryKey"
    ) {
      return null;
    }
    if (typeof field.getColumnName === "function") {
      return field.getColumnName();
    }
    const dbColumn = (field as unknown as { options?: { dbColumn?: string } })
      ?.options?.dbColumn;
    if (dbColumn) return dbColumn;
    if (typeName === "ForeignKey" || typeName === "OneToOneField") {
      return `${fieldName}_id`;
    }
    return fieldName;
  }

  private _resolveColumnNameForAdd(
    columnName: string,
    field: AnyField,
  ): string {
    const dbColumn = (field as unknown as { options?: { dbColumn?: string } })
      ?.options?.dbColumn;
    if (dbColumn && !columnName.startsWith("_temp_")) {
      return dbColumn;
    }
    const typeName = this._getFieldTypeName(field);
    if (
      (typeName === "ForeignKey" || typeName === "OneToOneField") &&
      !columnName.endsWith("_id") &&
      !columnName.startsWith("_temp_")
    ) {
      return `${columnName}_id`;
    }
    return columnName;
  }

  private _collectModelIndexes(
    model: typeof Model,
    tableName: string,
    fields: Record<string, AnyField>,
  ): PlannedIndex[] {
    const indexes: PlannedIndex[] = [];
    const seenNames = new Set<string>();

    const addPlanned = (name: string, columns: string[], unique: boolean) => {
      if (columns.length === 0 || seenNames.has(name)) return;
      seenNames.add(name);
      indexes.push({ name, columns, unique });
    };

    // Field-level dbIndex / unique declarations
    for (const [fieldName, field] of Object.entries(fields)) {
      const colName = this._resolveFieldColumnName(fieldName, field);
      if (!colName) continue;
      const opts = (field as unknown as {
        options?: { dbIndex?: boolean; unique?: boolean; primaryKey?: boolean };
      })?.options;
      if (opts?.primaryKey) continue;
      if (opts?.unique || opts?.dbIndex) {
        addPlanned(
          `idx_${tableName}_${colName}`,
          [colName],
          Boolean(opts.unique),
        );
      }
    }

    // ModelMeta.indexes
    const meta = (model as unknown as {
      meta?: {
        indexes?: Array<{ fields: string[]; name?: string; unique?: boolean }>;
        uniqueTogether?: string[] | string[][];
      };
    }).meta;

    if (meta?.indexes) {
      for (const idx of meta.indexes) {
        const cols = idx.fields.map((f) => {
          const { name, descending } = parseIndexField(f);
          const field = fields[name];
          const col =
            (field ? this._resolveFieldColumnName(name, field) : null) ??
              name;
          return descending ? `-${col}` : col;
        });
        const name = idx.name ?? defaultIndexName(tableName, cols);
        addPlanned(name, cols, Boolean(idx.unique));
      }
    }

    // ModelMeta.uniqueTogether
    if (meta?.uniqueTogether && meta.uniqueTogether.length > 0) {
      const groups: string[][] = Array.isArray(meta.uniqueTogether[0])
        ? (meta.uniqueTogether as string[][])
        : [meta.uniqueTogether as string[]];
      for (const group of groups) {
        const cols = group.map((f) => {
          const field = fields[f];
          return (field ? this._resolveFieldColumnName(f, field) : null) ?? f;
        });
        addPlanned(`idx_${tableName}_${cols.join("_")}_uniq`, cols, true);
      }
    }

    return indexes;
  }

  private _getMissingIndexes(
    tableName: string,
    planned: PlannedIndex[],
  ): PlannedIndex[] {
    if (planned.length === 0) return [];
    const tx = this._backend.db.transaction(tableName, "readonly");
    const store = tx.objectStore(tableName);
    return planned.filter((idx) => !store.indexNames.contains(idx.name));
  }

  private _indexExistsOnStore(tableName: string, indexName: string): boolean {
    const tx = this._backend.db.transaction(tableName, "readonly");
    const store = tx.objectStore(tableName);
    return store.indexNames.contains(indexName);
  }

  private _findStoresWithIndex(
    indexName: string,
    preferredStore?: string,
  ): string[] {
    const db = this._backend.db;
    const candidateStores: string[] = [];

    if (preferredStore && db.objectStoreNames.contains(preferredStore)) {
      candidateStores.push(preferredStore);
    } else {
      for (let i = 0; i < db.objectStoreNames.length; i++) {
        candidateStores.push(db.objectStoreNames[i]);
      }
    }

    if (candidateStores.length === 0) return [];

    const tx = db.transaction(candidateStores, "readonly");
    const matching: string[] = [];
    for (const storeName of candidateStores) {
      const store = tx.objectStore(storeName);
      if (store.indexNames.contains(indexName)) {
        matching.push(storeName);
      }
    }
    return matching;
  }

  /**
   * Iterate all records in `storeName` inside a single atomic `readwrite`
   * cursor transaction and apply `transform` to each record.
   *
   * Aborts the transaction if `transform` throws so zero partial updates
   * persist.
   */
  private async _transformStoreRecords(
    storeName: string,
    transform: IndexedDBDataTransform,
  ): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      const tx = this._backend.db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      const req = store.openCursor();

      let modifiedCount = 0;
      let userError: unknown = null;
      let settled = false;

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          return;
        }

        const raw = cursor.value;
        if (raw && typeof raw === "object") {
          try {
            const result = transform({ ...(raw as Record<string, unknown>) });
            if (result === null) {
              cursor.delete();
              modifiedCount++;
            } else if (result !== undefined) {
              cursor.update(result);
              modifiedCount++;
            }
          } catch (err) {
            userError = err;
            try {
              tx.abort();
            } catch {
              // Transaction may already be aborting
            }
            fail(err);
            return;
          }
        }

        cursor.continue();
      };

      req.onerror = () => {
        fail(userError ?? req.error);
      };

      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve(modifiedCount);
        }
      };

      tx.onerror = () => {
        fail(userError ?? tx.error);
      };

      tx.onabort = () => {
        fail(
          userError ?? tx.error ?? new Error("IndexedDB transaction aborted"),
        );
      };
    });
  }

  // ==========================================================================
  // _meta Store Bookkeeping Helpers
  // ==========================================================================

  private _tableMetaKey(tableName: string): string {
    return `schema:table:${tableName}`;
  }

  private _columnMetaKey(tableName: string, columnName: string): string {
    return `schema:column:${tableName}:${columnName}`;
  }

  private _constraintMetaKey(
    tableName: string,
    constraintName: string,
  ): string {
    return `schema:constraint:${tableName}:${constraintName}`;
  }

  private async _ensureMetaStore(): Promise<void> {
    await this._backend.ensureStore(META_STORE_NAME, "key", false);
  }

  private async _getMetaEntry(
    key: string,
  ): Promise<Record<string, unknown> | undefined> {
    if (!(await this._backend.tableExists(META_STORE_NAME))) {
      return undefined;
    }

    return await new Promise<Record<string, unknown> | undefined>(
      (resolve, reject) => {
        const tx = this._backend.db.transaction(META_STORE_NAME, "readonly");
        const store = tx.objectStore(META_STORE_NAME);
        const req = store.get(key);

        req.onsuccess = () => {
          resolve(req.result as Record<string, unknown> | undefined);
        };
        req.onerror = () => reject(req.error);
      },
    );
  }

  private async _putMetaEntries(
    entries: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (entries.length === 0) return;

    await this._ensureMetaStore();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(META_STORE_NAME, "readwrite");
      const store = tx.objectStore(META_STORE_NAME);
      for (const entry of entries) {
        store.put(entry);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  private async _deleteMetaKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (!(await this._backend.tableExists(META_STORE_NAME))) return;

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(META_STORE_NAME, "readwrite");
      const store = tx.objectStore(META_STORE_NAME);
      for (const key of keys) {
        store.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  private async _deleteTableMeta(tableName: string): Promise<void> {
    if (!(await this._backend.tableExists(META_STORE_NAME))) return;

    const colPrefix = `schema:column:${tableName}:`;
    const constraintPrefix = `schema:constraint:${tableName}:`;
    const tableKey = this._tableMetaKey(tableName);

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(META_STORE_NAME, "readwrite");
      const store = tx.objectStore(META_STORE_NAME);
      const req = store.openCursor();

      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const key = String(cursor.key);
        if (
          key === tableKey ||
          key.startsWith(colPrefix) ||
          key.startsWith(constraintPrefix)
        ) {
          cursor.delete();
        }
        cursor.continue();
      };

      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  private async _renameTableMeta(
    oldName: string,
    newName: string,
  ): Promise<void> {
    if (!(await this._backend.tableExists(META_STORE_NAME))) return;

    const oldTableKey = this._tableMetaKey(oldName);
    const oldColPrefix = `schema:column:${oldName}:`;
    const oldConstraintPrefix = `schema:constraint:${oldName}:`;
    const now = new Date().toISOString();

    await new Promise<void>((resolve, reject) => {
      const tx = this._backend.db.transaction(META_STORE_NAME, "readwrite");
      const store = tx.objectStore(META_STORE_NAME);
      const req = store.getAll();

      req.onsuccess = () => {
        const all = (req.result as Array<Record<string, unknown>>) ?? [];
        for (const entry of all) {
          const key = String(entry.key ?? "");
          if (key === oldTableKey) {
            store.delete(oldTableKey);
            store.put({
              ...entry,
              key: this._tableMetaKey(newName),
              tableName: newName,
              renamedFrom: oldName,
              renamedAt: now,
            });
          } else if (key.startsWith(oldColPrefix)) {
            const colName = key.slice(oldColPrefix.length);
            store.delete(key);
            store.put({
              ...entry,
              key: this._columnMetaKey(newName, colName),
              tableName: newName,
            });
          } else if (key.startsWith(oldConstraintPrefix)) {
            const constraintName = key.slice(oldConstraintPrefix.length);
            store.delete(key);
            store.put({
              ...entry,
              key: this._constraintMetaKey(newName, constraintName),
              tableName: newName,
            });
          }
        }
      };

      req.onerror = () => reject(req.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }
}
