/**
 * DenoKV Backend implementation for Alexi ORM
 *
 * This backend uses Deno's built-in KV store for data persistence.
 * DenoKV is a key-value database that supports atomic operations.
 *
 * NOTE: This module requires `--unstable-kv` flag when running Deno.
 * Users should add `"lib": ["deno.ns", "deno.unstable"]` to their
 * deno.json compilerOptions if they want type checking to pass.
 *
 * @module
 */

// Type declarations for Deno KV (unstable API)
// These allow the module to compile without --unstable-kv flag
declare namespace Deno {
  export interface Kv {
    get<T>(key: KvKey): Promise<KvEntryMaybe<T>>;
    set(key: KvKey, value: unknown): Promise<KvCommitResult>;
    delete(key: KvKey): Promise<void>;
    list<T>(
      selector: KvListSelector,
      options?: KvListOptions,
    ): KvListIterator<T>;
    atomic(): AtomicOperation;
    close(): void;
  }

  export type KvKey = readonly KvKeyPart[];
  export type KvKeyPart = string | number | bigint | boolean | Uint8Array;

  export interface KvEntry<T> {
    key: KvKey;
    value: T;
    versionstamp: string;
  }

  export interface KvEntryMaybe<T> {
    key: KvKey;
    value: T | null;
    versionstamp: string | null;
  }

  export interface KvCommitResult {
    ok: true;
    versionstamp: string;
  }

  export interface KvListSelector {
    prefix?: KvKey;
    start?: KvKey;
    end?: KvKey;
  }

  export interface KvListOptions {
    limit?: number;
    cursor?: string;
    reverse?: boolean;
    consistency?: "strong" | "eventual";
    batchSize?: number;
  }

  export interface KvListIterator<T> extends AsyncIterableIterator<KvEntry<T>> {
    cursor: string;
  }

  export interface AtomicOperation {
    check(...checks: AtomicCheck[]): this;
    set(key: KvKey, value: unknown): this;
    delete(key: KvKey): this;
    sum(key: KvKey, n: bigint): this;
    min(key: KvKey, n: bigint): this;
    max(key: KvKey, n: bigint): this;
    commit(): Promise<KvCommitResult>;
  }

  export interface AtomicCheck {
    key: KvKey;
    versionstamp: string | null;
  }

  export function openKv(path?: string): Promise<Kv>;
  export function copyFile(from: string, to: string): Promise<void>;
  export function remove(
    path: string,
    options?: { recursive?: boolean },
  ): Promise<void>;
}

import { type Model, ModelRegistry } from "../../models/model.ts";
import { ForeignKey, ManyToManyField } from "../../fields/relations.ts";
import type {
  Aggregation,
  Aggregations,
  CompiledQuery,
  ParsedFilter,
  QueryOperation,
  QueryState,
} from "../../query/types.ts";
import {
  DatabaseBackend,
  type DatabaseConfig,
  type SchemaEditor,
  type Transaction,
} from "../backend.ts";
import { DenoKVMigrationSchemaEditor } from "../../migrations/schema/denokv.ts";
import type { IBackendSchemaEditor } from "../../migrations/schema_editor.ts";
import { evaluateExpression, isFExpression } from "../../query/f.ts";

// ============================================================================
// DenoKV Configuration
// ============================================================================

/**
 * DenoKV-specific configuration
 */
export interface DenoKVConfig extends DatabaseConfig {
  engine: "denokv";
  /** Path to the KV database file (optional, uses default if not specified) */
  path?: string;
  /**
   * Remote Deno KV URL for connecting to a Deno Deploy hosted database.
   *
   * Use this to run management commands locally against a production database:
   *
   * ```
   * # .env.production.local
   * DENO_KV_ACCESS_TOKEN=<token from Deno Deploy dashboard>
   * DENO_KV_URL=https://api.deno.com/databases/<uuid>/connect
   * ```
   *
   * The `DENO_KV_ACCESS_TOKEN` environment variable is picked up automatically
   * by the Deno runtime — no additional auth code is needed.
   *
   * When both `url` and `path` are set, `url` takes precedence.
   */
  url?: string;
}

// ============================================================================
// DenoKV Transaction
// ============================================================================

/**
 * Transaction implementation for DenoKV
 */
class DenoKVTransaction implements Transaction {
  private _kv: Deno.Kv;
  private _operations: Array<{
    type: "set" | "delete";
    key: Deno.KvKey;
    value?: unknown;
  }> = [];
  private _active = true;

  constructor(kv: Deno.Kv) {
    this._kv = kv;
  }

  get isActive(): boolean {
    return this._active;
  }

  /**
   * Queue a set operation
   */
  queueSet(key: Deno.KvKey, value: unknown): void {
    this._operations.push({ type: "set", key, value });
  }

  /**
   * Queue a delete operation
   */
  queueDelete(key: Deno.KvKey): void {
    this._operations.push({ type: "delete", key });
  }

  async commit(): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }

    const atomic = this._kv.atomic();

    for (const op of this._operations) {
      if (op.type === "set") {
        atomic.set(op.key, op.value);
      } else {
        atomic.delete(op.key);
      }
    }

    const result = await atomic.commit();
    this._active = false;

    if (!result || !result.ok) {
      throw new Error("DenoKV atomic transaction failed");
    }
  }

  async rollback(): Promise<void> {
    // DenoKV doesn't have true rollback, we just discard queued operations
    this._operations = [];
    this._active = false;
  }
}

// ============================================================================
// DenoKV Backend
// ============================================================================

/**
 * DenoKV database backend
 *
 * Uses Deno's built-in KV store for persistence.
 * Data is stored with keys in the format: [tableName, id]
 *
 * @example
 * ```ts
 * const backend = new DenoKVBackend({ name: 'myapp' });
 * await backend.connect();
 *
 * // Use with models
 * Article.objects.using(backend).all().fetch();
 * ```
 */
export class DenoKVBackend extends DatabaseBackend {
  private _kv: Deno.Kv | null = null;
  private _idCounters: Map<string, number> = new Map();

  constructor(
    config: DenoKVConfig | { name: string; path?: string; url?: string },
  ) {
    super({
      engine: "denokv",
      name: config.name,
      options: {
        path: (config as DenoKVConfig).path,
        url: (config as DenoKVConfig).url,
      },
    });
  }

  /**
   * Get the KV instance
   */
  get kv(): Deno.Kv {
    if (!this._kv) {
      throw new Error("DenoKV backend is not connected");
    }
    return this._kv;
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  async connect(): Promise<void> {
    if (this._connected) {
      return;
    }

    const url = this._config.options?.url as string | undefined;
    const path = this._config.options?.path as string | undefined;
    // url takes precedence over path (remote Deno Deploy KV over local file)
    this._kv = await Deno.openKv(url ?? path);
    this._connected = true;
  }

  async disconnect(): Promise<void> {
    if (this._kv) {
      this._kv.close();
      this._kv = null;
    }
    this._connected = false;
  }

  // ============================================================================
  // Flush
  // ============================================================================

  /**
   * Delete all key-value pairs from this DenoKV store.
   *
   * Iterates over every key with an empty prefix and deletes each entry.
   *
   * @returns The number of deleted entries.
   */
  async flush(): Promise<number> {
    this.ensureConnected();
    const kv = this.kv;
    let deleted = 0;
    const entries = kv.list({ prefix: [] });
    for await (const entry of entries) {
      await kv.delete(entry.key);
      deleted++;
    }
    return deleted;
  }

  // ============================================================================
  // Test Isolation
  // ============================================================================

  /**
   * Create an isolated copy of this DenoKV database for `migrate --test`.
   *
   * For local file-based databases the `.db` file is copied to a temporary
   * path (`<original>.test-<timestamp>.db`).  A new, connected
   * {@link DenoKVBackend} pointing at the copy is returned.
   *
   * In-memory databases (no path / `:memory:`) are already isolated, so a
   * fresh in-memory backend is returned directly — no file copying needed.
   *
   * Remote Deno Deploy KV databases (configured via `url`) cannot be copied;
   * calling this method for a remote backend throws an error.
   *
   * @returns A new connected backend backed by the temporary copy.
   * @throws {Error} If the backend is connected to a remote Deno Deploy KV URL.
   */
  override async copyForTest(): Promise<DenoKVBackend> {
    const url = this._config.options?.url as string | undefined;
    const path = this._config.options?.path as string | undefined;

    if (url) {
      throw new Error(
        "DenoKVBackend connected to a remote Deno Deploy KV URL cannot be " +
          "copied for test isolation. Use a local file-based backend with " +
          "'migrate --test', or omit --test when targeting a remote database.",
      );
    }

    if (!path || path === ":memory:") {
      // In-memory: return a fresh isolated backend — no file copy needed.
      const copy = new DenoKVBackend({
        name: `${this._config.name}_test`,
        path: ":memory:",
      });
      await copy.connect();
      return copy;
    }

    const tempPath = `${path}.test-${Date.now()}.db`;
    await Deno.copyFile(path, tempPath);

    const copy = new DenoKVBackend({
      name: `${this._config.name}_test`,
      path: tempPath,
    });
    await copy.connect();
    // Store the temp path so destroyTestCopy knows what to delete.
    (copy as DenoKVBackend & { _tempPath?: string })._tempPath = tempPath;
    return copy;
  }

  /**
   * Destroy this temporary copy created by {@link copyForTest}.
   *
   * Disconnects from the KV store and removes the temporary `.db` file.
   */
  override async destroyTestCopy(): Promise<void> {
    await this.disconnect();
    const tempPath = (this as DenoKVBackend & { _tempPath?: string })._tempPath;
    if (tempPath) {
      try {
        await Deno.remove(tempPath);
      } catch {
        // Best-effort cleanup — ignore errors if the file is already gone.
      }
    }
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
    const results: Record<string, unknown>[] = [];

    const annotationKeys = Object.keys(state.annotations);
    const hasAnnotations = annotationKeys.length > 0;
    const preFilters = hasAnnotations
      ? state.filters.filter((f) => !(f.field in state.annotations))
      : state.filters;
    const postFilters = hasAnnotations
      ? state.filters.filter((f) => f.field in state.annotations)
      : [];

    // Resolve nested FK lookups (e.g., projectRole__project = 123)
    const resolvedFilters = await this.resolveNestedFilters(
      state.model,
      preFilters,
    );
    const resolvedQFilters = state.qFilters && state.qFilters.length > 0
      ? await this.resolveNestedQFilters(state.model, state.qFilters)
      : [];

    // Scan all records in the table
    const iter = this._kv!.list<Record<string, unknown>>({
      prefix: [tableName],
    });

    for await (const entry of iter) {
      const record = entry.value;

      // Apply resolved flat filters and compound Q expression trees
      if (this.matchesQueryFilters(record, resolvedFilters, resolvedQFilters)) {
        results.push(hasAnnotations ? { ...record } : record);
      }
    }

    // Compute annotations if requested
    if (hasAnnotations && results.length > 0) {
      await this._computeAnnotations(state.model, results, state.annotations);
    }

    // Apply HAVING-style filters on annotation aliases
    const filteredResults = postFilters.length > 0
      ? results.filter((rec) => this.matchesFilters(rec, postFilters))
      : results;

    // Apply ordering (respecting reversed flag)
    const sorted = this.sortRecords(
      filteredResults,
      state.ordering,
      state.reversed,
    );

    // Apply field projection before distinct(*) when selectFields is specified
    const projected = state.selectFields.length > 0
      ? sorted.map((record) => {
        const selected: Record<string, unknown> = {};
        for (const field of state.selectFields) {
          selected[field] = record[field];
        }
        for (const alias of annotationKeys) {
          if (alias in record) selected[alias] = record[alias];
        }
        return selected;
      })
      : sorted;

    // Apply DISTINCT
    const deduped = this.applyDistinct(projected, state.distinctFields);

    // Apply limit and offset
    return this.applyLimitOffset(deduped, state.limit, state.offset);
  }

  /**
   * Compute `annotate()` aggregations in memory for DenoKV records.
   */
  private async _computeAnnotations<T extends Model>(
    modelClass: new () => T,
    records: Record<string, unknown>[],
    annotations: Record<string, Aggregation>,
  ): Promise<void> {
    const sample = new modelClass();
    const pkCol = this.getPrimaryKeyColumn(sample);
    const registry = ModelRegistry.instance;

    for (const [alias, agg] of Object.entries(annotations)) {
      const parts = agg.field === "*" ? ["*"] : agg.field.split("__");
      const firstPart = parts[0];

      // Check reverse FK relation (e.g. Count("books"), Sum("books__pages"))
      const reverseFk = registry
        .getReverseRelations(modelClass.name)
        .find((r) => r.relatedName === firstPart);
      if (reverseFk) {
        const childModel = registry.get(reverseFk.relatedModelName);
        if (childModel) {
          const childInst = new childModel();
          const childTable = childInst.getTableName();
          const fkField = childInst.getFields()[reverseFk.fieldName];
          const fkCol = fkField?.getColumnName() ?? `${reverseFk.fieldName}_id`;
          const parentMatchCol = fkField instanceof ForeignKey
            ? fkField.resolveTargetField(modelClass).columnName
            : pkCol;
          const childPkCol = this.getPrimaryKeyColumn(childInst);
          const valueCol = parts.length > 1
            ? this.getColumnNameForField(childInst, parts[parts.length - 1])
            : childPkCol;

          const childRecords: Record<string, unknown>[] = [];
          for await (
            const entry of this._kv!.list<Record<string, unknown>>({
              prefix: [childTable],
            })
          ) {
            childRecords.push(entry.value);
          }

          for (const rec of records) {
            const parentVal = rec[parentMatchCol];
            const matching = parentVal === null || parentVal === undefined
              ? []
              : childRecords.filter(
                (c) =>
                  c[fkCol] !== null && c[fkCol] !== undefined &&
                  String(c[fkCol]) === String(parentVal),
              );
            rec[alias] = this._reduceValues(
              agg,
              matching.map((m) => m[valueCol]),
            );
          }
          continue;
        }
      }

      // Check forward M2M relation (e.g. Count("tags"))
      const ownField = sample.getFields()[firstPart];
      if (ownField instanceof ManyToManyField) {
        const throughInfo = ownField.getThroughInfo(
          modelClass as unknown as typeof Model,
          firstPart,
        );
        if (throughInfo) {
          const throughRows: Record<string, unknown>[] = [];
          for await (
            const entry of this._kv!.list<Record<string, unknown>>({
              prefix: [throughInfo.tableName],
            })
          ) {
            throughRows.push(entry.value);
          }
          for (const rec of records) {
            const pkVal = String(rec[pkCol]);
            const matching = throughRows.filter(
              (r) =>
                r[throughInfo.sourceColumn] !== null &&
                r[throughInfo.sourceColumn] !== undefined &&
                String(r[throughInfo.sourceColumn]) === pkVal,
            );
            rec[alias] = this._reduceValues(
              agg,
              matching.map((m) => m[throughInfo.targetColumn]),
            );
          }
          continue;
        }
      }

      // Direct field aggregation on the row itself
      for (const rec of records) {
        const vals = agg.field === "*" ? [1] : [rec[agg.field]];
        rec[alias] = this._reduceValues(agg, vals);
      }
    }
  }

  private _reduceValues(agg: Aggregation, rawValues: unknown[]): number | null {
    const nonNull = rawValues.filter((v) => v !== null && v !== undefined);
    const values = agg.distinct
      ? Array.from(new Set(nonNull.map((v) => JSON.stringify(v)))).map((s) =>
        JSON.parse(s)
      )
      : nonNull;

    switch (agg.func) {
      case "COUNT":
        return values.length;
      case "SUM":
        if (values.length === 0) return null;
        return values.reduce((acc: number, v) => acc + Number(v), 0);
      case "AVG":
        if (values.length === 0) return null;
        return values.reduce((acc: number, v) => acc + Number(v), 0) /
          values.length;
      case "MIN":
        if (values.length === 0) return null;
        return Math.min(...values.map(Number));
      case "MAX":
        if (values.length === 0) return null;
        return Math.max(...values.map(Number));
    }
  }

  async executeRaw<R = unknown>(
    _query: string,
    _params?: unknown[],
  ): Promise<R[]> {
    throw new Error(
      "DenoKV backend does not support raw SQL queries. Use execute() instead.",
    );
  }

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  private _buildKvKey(tableName: string, pk: unknown): Deno.KvKey {
    if (Array.isArray(pk)) {
      return [tableName, ...(pk as Deno.KvKeyPart[])];
    }
    return [tableName, pk as Deno.KvKeyPart];
  }

  private _extractRecordPk(
    instance: Model,
    record: Record<string, unknown>,
  ): unknown {
    const pkCols = this.getPrimaryKeyColumns(instance);
    if (pkCols.length > 1) {
      return pkCols.map((c) => record[c]);
    }
    return record[pkCols[0]];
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

  async insert<T extends Model>(
    instance: T,
  ): Promise<Record<string, unknown>> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const data = instance.toDB();

    // Check unique field constraints before inserting
    await this._validateUniqueFields(instance, data);

    let key: Deno.KvKey;
    if (isComposite) {
      const pkVals = pkCols.map((c) => data[c]);
      if (pkVals.some((v) => v === null || v === undefined)) {
        throw new Error(
          `Cannot insert '${instance.constructor.name}': all composite primary key columns (${
            pkCols.join(", ")
          }) must be non-null.`,
        );
      }
      key = this._buildKvKey(tableName, pkVals);
      const result = await this._kv!
        .atomic()
        .check({ key, versionstamp: null })
        .set(key, data)
        .commit();
      if (!result || !result.ok) {
        throw new Error(
          `Unique constraint violation: composite primary key (${
            pkCols.join(", ")
          }) already exists in ${tableName}`,
        );
      }
      return data;
    } else {
      const pkCol = pkCols[0];
      // Generate ID if not provided
      if (data[pkCol] === null || data[pkCol] === undefined) {
        data[pkCol] = await this._generateId(tableName);
      }
      key = [tableName, data[pkCol] as Deno.KvKeyPart];
    }

    // Store the record
    await this._kv!.set(key, data);

    return data;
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

    for (const [fieldName, field] of Object.entries(fields)) {
      if (field.options.unique && !field.options.primaryKey) {
        const colName = field.getColumnName();
        const value = data[colName];
        if (value === null || value === undefined) continue;

        // Check if any existing record has this value
        const entries = this._kv!.list<Record<string, unknown>>({
          prefix: [tableName],
        });

        for await (const entry of entries) {
          const record = entry.value;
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

    // Check ModelMeta.uniqueTogether constraints
    const meta = (instance.constructor as typeof Model).meta ?? {};
    if (meta.uniqueTogether && meta.uniqueTogether.length > 0) {
      for (const tuple of meta.uniqueTogether) {
        if (tuple.length === 0) continue;
        const colValues: Array<{ col: string; value: unknown }> = [];
        let hasNull = false;

        for (const fName of tuple) {
          const col = this.resolveFieldColumnName(instance, fName);
          const val = data[col];
          if (val === null || val === undefined) {
            hasNull = true;
            break;
          }
          colValues.push({ col, value: val });
        }

        if (hasNull || colValues.length === 0) continue;

        const entries = this._kv!.list<Record<string, unknown>>({
          prefix: [tableName],
        });
        for await (const entry of entries) {
          const record = entry.value;
          if (this._pkMatches(record, pkCols, excludeId)) continue;
          const allMatch = colValues.every(({ col, value }) =>
            record[col] === value
          );
          if (allMatch) {
            throw new Error(
              `Unique constraint violation: (${
                tuple.join(", ")
              }) already exists in ${tableName}`,
            );
          }
        }
      }
    }
  }

  async update<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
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

    const key = this._buildKvKey(tableName, id);
    await this._kv!.set(key, data);
  }

  async partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot partially update a record without an ID");
    }

    const key = this._buildKvKey(tableName, id);

    // Fetch the current stored record so we can merge only the changed fields
    const entry = await this._kv!.get<Record<string, unknown>>(key);
    const existing = entry.value ?? {};

    // Build the new data snapshot with only the listed fields overwritten
    const newData = instance.toDB();
    const merged: Record<string, unknown> = { ...existing };
    if (isComposite && Array.isArray(id)) {
      for (let i = 0; i < pkCols.length; i++) {
        merged[pkCols[i]] = id[i];
      }
    } else {
      merged[pkCols[0]] = id;
    }

    const pkColSet = new Set(pkCols);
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

    await this._kv!.set(key, merged);
  }

  async delete<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const key = this._buildKvKey(tableName, id);
    await this._kv!.delete(key);
  }

  async deleteById(tableName: string, id: unknown): Promise<void> {
    this.ensureConnected();

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const key = this._buildKvKey(tableName, id);
    await this._kv!.delete(key);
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

    const results: Record<string, unknown>[] = [];
    const atomic = this._kv!.atomic();
    const seenCompositeKeys = new Set<string>();
    let hasComposite = false;

    for (const instance of instances) {
      const tableName = instance.getTableName();
      const pkCols = this.getPrimaryKeyColumns(instance);
      const isComposite = pkCols.length > 1;
      const data = instance.toDB();

      let key: Deno.KvKey;
      if (isComposite) {
        hasComposite = true;
        const pkVals = pkCols.map((c) => data[c]);
        if (pkVals.some((v) => v === null || v === undefined)) {
          throw new Error(
            `Cannot bulkInsert '${instance.constructor.name}': all composite primary key columns (${
              pkCols.join(", ")
            }) must be non-null.`,
          );
        }
        key = this._buildKvKey(tableName, pkVals);
        const dedupeKey = key
          .map((part) =>
            typeof part === "bigint" ? `b:${part}` : JSON.stringify(part)
          )
          .join("\0");
        if (seenCompositeKeys.has(dedupeKey)) {
          throw new Error(
            `Unique constraint violation: duplicate composite primary key (${
              pkCols.join(", ")
            }) in bulkInsert for ${tableName}`,
          );
        }
        seenCompositeKeys.add(dedupeKey);
        atomic.check({ key, versionstamp: null });
      } else {
        const pkCol = pkCols[0];
        // Generate ID if not provided
        if (data[pkCol] === null || data[pkCol] === undefined) {
          data[pkCol] = await this._generateId(tableName);
        }
        key = [tableName, data[pkCol] as Deno.KvKeyPart];
      }

      atomic.set(key, data);
      results.push(data);
    }

    const result = await atomic.commit();
    if (!result || !result.ok) {
      if (hasComposite) {
        throw new Error(
          "Unique constraint violation: composite primary key already exists during bulkInsert",
        );
      }
      throw new Error("DenoKV bulk insert failed");
    }

    return results;
  }

  async bulkUpdate<T extends Model>(
    instances: T[],
    fields: string[],
  ): Promise<number> {
    this.ensureConnected();

    if (instances.length === 0 || fields.length === 0) {
      return 0;
    }

    const atomic = this._kv!.atomic();
    let updatedCount = 0;

    for (const instance of instances) {
      const tableName = instance.getTableName();
      const pkCols = this.getPrimaryKeyColumns(instance);
      const isComposite = pkCols.length > 1;
      const pkColSet = new Set(pkCols);
      const newData = instance.toDB();
      const id = isComposite
        ? pkCols.map((c) => newData[c])
        : newData[pkCols[0]];
      const hasId = isComposite
        ? (id as unknown[]).every((v) => v !== null && v !== undefined)
        : id !== null && id !== undefined;

      if (hasId) {
        const key = this._buildKvKey(tableName, id);
        const existingEntry = await this._kv!.get<Record<string, unknown>>(key);
        const merged: Record<string, unknown> = {
          ...(existingEntry.value ?? {}),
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
          atomic.set(key, merged);
          updatedCount++;
        }
      }
    }

    if (updatedCount === 0) {
      return 0;
    }

    const result = await atomic.commit();
    if (!result || !result.ok) {
      throw new Error("DenoKV bulk update failed");
    }

    return updatedCount;
  }

  async updateMany<T extends Model>(
    state: QueryState<T>,
    values: Record<string, unknown>,
  ): Promise<number> {
    this.ensureConnected();

    const records = await this.execute(state);
    const instance = new state.model();
    const tableName = instance.getTableName();
    const atomic = this._kv!.atomic();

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
      const key = this._buildKvKey(
        tableName,
        this._extractRecordPk(instance, record),
      );
      atomic.set(key, updated);
    }

    const result = await atomic.commit();
    if (!result || !result.ok) {
      throw new Error("DenoKV updateMany failed");
    }

    return records.length;
  }

  async deleteMany<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const records = await this.execute(state);
    const instance = new state.model();
    const tableName = instance.getTableName();
    const atomic = this._kv!.atomic();

    for (const record of records) {
      const key = this._buildKvKey(
        tableName,
        this._extractRecordPk(instance, record),
      );
      atomic.delete(key);
    }

    const result = await atomic.commit();
    if (!result || !result.ok) {
      throw new Error("DenoKV deleteMany failed");
    }

    return records.length;
  }

  // ============================================================================
  // Aggregation
  // ============================================================================

  async count<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const instance = new state.model();
    const tableName = instance.getTableName();

    const resolvedFilters = await this.resolveNestedFilters(
      state.model,
      state.filters,
    );
    const resolvedQFilters = state.qFilters && state.qFilters.length > 0
      ? await this.resolveNestedQFilters(state.model, state.qFilters)
      : [];

    const matched: Record<string, unknown>[] = [];
    const iter = this._kv!.list<Record<string, unknown>>({
      prefix: [tableName],
    });

    for await (const entry of iter) {
      if (
        this.matchesQueryFilters(entry.value, resolvedFilters, resolvedQFilters)
      ) {
        matched.push(entry.value);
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

  async beginTransaction(): Promise<Transaction> {
    this.ensureConnected();
    return new DenoKVTransaction(this._kv!);
  }

  // ============================================================================
  // Schema Operations
  // ============================================================================

  getSchemaEditor(): SchemaEditor {
    this.ensureConnected();
    // deno-lint-ignore no-explicit-any
    return new DenoKVMigrationSchemaEditor(this._kv! as any);
  }

  /**
   * Get a migration-aware schema editor for this backend.
   *
   * Returns a {@link DenoKVMigrationSchemaEditor} that implements the unified
   * {@link SchemaEditor} and {@link IBackendSchemaEditor} interfaces.
   */
  getMigrationSchemaEditor(
    options?: { dryRun?: boolean },
  ): IBackendSchemaEditor {
    this.ensureConnected();
    // deno-lint-ignore no-explicit-any
    return new DenoKVMigrationSchemaEditor(this._kv! as any, options);
  }

  async tableExists(tableName: string): Promise<boolean> {
    this.ensureConnected();

    const schemaMeta = await this._kv!.get(["_schema", "tables", tableName]);
    if (schemaMeta.value !== null) {
      return true;
    }
    const legacyMeta = await this._kv!.get(["_meta", "tables", tableName]);
    return legacyMeta.value !== null;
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
   * Generate a unique ID for a table
   */
  private async _generateId(tableName: string): Promise<number> {
    const counterKey: Deno.KvKey = ["_meta", "counters", tableName];

    // Use atomic operation to ensure unique IDs
    let newId: number;

    while (true) {
      const current = await this._kv!.get<number>(counterKey);
      newId = (current.value ?? 0) + 1;

      const result = await this._kv!
        .atomic()
        .check(current)
        .set(counterKey, newId)
        .commit();

      if (result && result.ok) {
        break;
      }
      // Retry if there was a conflict
    }

    return newId;
  }

  /**
   * Get a record by ID directly
   */
  async getById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<Record<string, unknown> | null> {
    this.ensureConnected();

    const instance = new model();
    const tableName = instance.getTableName();
    const entries = this.resolvePrimaryKeyEntries(instance, id);
    const key = this._buildKvKey(
      tableName,
      entries.length > 1 ? entries.map((e) => e.value) : entries[0].value,
    );

    const entry = await this._kv!.get<Record<string, unknown>>(key);
    return entry.value;
  }

  /**
   * Check if a record exists by ID
   */
  async existsById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<boolean> {
    const record = await this.getById(model, id);
    return record !== null;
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

    const results: Record<string, unknown>[] = [];

    // Scan all records in the table
    const iter = this._kv!.list<Record<string, unknown>>({
      prefix: [tableName],
    });

    for await (const entry of iter) {
      const record = entry.value;

      // Apply filters using the base class method
      if (this.matchesFilters(record, filters)) {
        results.push(record);
      }
    }

    return results;
  }
}
