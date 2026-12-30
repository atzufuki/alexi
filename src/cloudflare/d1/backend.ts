/**
 * Cloudflare D1 Database Backend for Alexi ORM
 *
 * Pure-TypeScript, zero-FFI ORM backend over Cloudflare Workers' asynchronous
 * `D1Database` binding (`prepare().bind().all()/.first()/.run()`, `batch()`,
 * `exec()`).
 *
 * ## Transaction Semantics on Cloudflare D1
 *
 * Cloudflare D1 does **not** support interactive SQL `BEGIN` / `COMMIT` /
 * `ROLLBACK` / `SAVEPOINT` transactions; instead, D1 guarantees atomicity via
 * `db.batch([...])`.
 *
 * Inside `atomic()` (or `backend.atomic()`):
 * - Multi-statement writes (`update`, `partialUpdate`, `delete`, `deleteById`,
 *   `bulkUpdate`, `updateMany`, `deleteMany`, and `insert` / `bulkInsert` with
 *   explicit primary keys) are buffered in memory and committed atomically in a
 *   single `db.batch([...])` call when the block succeeds.
 * - Throwing an error inside `atomic()` discards the entire write buffer (zero
 *   statements reach D1), and any SQL error during `db.batch()` rolls back the
 *   entire batch atomically inside D1.
 * - Nested `atomic()` blocks support genuine queue-index savepoints.
 * - Interactive reads (`execute`, `getById`, `existsById`, `count`,
 *   `aggregate`, `executeRaw`) and auto-increment inserts without an explicit
 *   primary key throw {@link D1TransactionError} inside `atomic()`, because D1
 *   cannot provide interactive read-your-own-writes or pre-commit generated IDs.
 * - `supportsTransactionalDDL` is `false` because D1 cannot interactively roll
 *   back multi-step migration sessions; individual multi-statement DDL calls
 *   such as `D1SchemaEditor.createTable()` still execute atomically via
 *   `db.batch([...])`.
 * - **Concurrency on Cloudflare Workers:** `atomic()` relies on
 *   `AsyncLocalStorage` (`node:async_hooks`) to isolate overlapping async
 *   transactions on a shared `D1Backend` instance. Enable the `nodejs_compat`
 *   (or `nodejs_als`) compatibility flag in Wrangler when running concurrent
 *   requests with `atomic()`. Without `AsyncLocalStorage`, implicit ambient
 *   transaction propagation is disabled so unrelated standalone queries never
 *   join another request's active `atomic()` transaction, and overlapping
 *   unlinked `atomic()` calls on the same `D1Backend` fail closed with
 *   `TransactionContextError` — use `backend.batch([...])`, or bind operations
 *   explicitly with `{ transaction: tx }` / `backend.withTransaction(tx)`.
 *
 * @module
 */

import type {
  Aggregations,
  CompiledQuery,
  Model,
  ParsedFilter,
  QueryState,
} from "@alexi/core/db";
import {
  DatabaseBackend,
  type Transaction,
  TransactionContextError,
  type TransactionOperationOptions,
} from "@alexi/core/db";
import {
  prepareSQLiteData,
  processSQLiteRow,
  SQLiteQueryBuilder,
  toSQLiteValue,
} from "@alexi/core/db/dialects/sqlite";
import type { IBackendSchemaEditor } from "@alexi/core/db/migrations";
import { D1SchemaEditor } from "./schema_editor.ts";
import {
  type D1BatchStatement,
  type D1Config,
  type D1Database,
  type D1PreparedStatement,
  type D1Response,
  type D1Result,
  D1TransactionError,
} from "./types.ts";

// ============================================================================
// Queued Statement Helper
// ============================================================================

interface QueuedD1Statement {
  sql: string;
  params: unknown[];
  stmt: D1PreparedStatement;
}

function isPreparedStatement(
  value: D1BatchStatement,
): value is D1PreparedStatement {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as D1PreparedStatement).bind === "function" &&
    typeof (value as D1PreparedStatement).all === "function"
  );
}

// ============================================================================
// D1 Batch-Backed Transaction
// ============================================================================

/**
 * Write-buffering transaction implementation for Cloudflare D1.
 *
 * Buffers mutating statements in order and commits them atomically in a single
 * `D1Database.batch([...])` call on {@link commit}. Rolling back discards the
 * buffer before any statement is sent to D1. Nested savepoints record and
 * truncate the queue index so partial rollbacks work deterministically.
 */
class D1Transaction implements Transaction {
  private _db: D1Database;
  private _debug: boolean;
  private _active = true;
  private _queue: QueuedD1Statement[] = [];
  private _savepoints: Map<string, number> = new Map();

  constructor(db: D1Database, debug: boolean) {
    this._db = db;
    this._debug = debug;
  }

  /** Whether this transaction is still open. */
  get isActive(): boolean {
    return this._active;
  }

  /** Number of currently buffered statements. */
  get queuedCount(): number {
    return this._queue.length;
  }

  /** Buffer a prepared SQL statement for atomic batch commit. */
  enqueue(sql: string, params: unknown[] = []): void {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    const base = this._db.prepare(sql);
    const stmt = params.length > 0 ? base.bind(...params) : base;
    this._queue.push({ sql, params, stmt });
  }

  /** Commit all buffered statements atomically via `D1Database.batch([...])`. */
  async commit(): Promise<void> {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    const queued = this._queue;
    this._queue = [];
    this._savepoints.clear();
    this._active = false;

    if (queued.length === 0) {
      return;
    }

    if (this._debug) {
      console.log(
        `[D1Backend] Commit batch (${queued.length} statements):`,
        queued.map((q) => ({ sql: q.sql, params: q.params })),
      );
    }

    const results = await this._db.batch(queued.map((q) => q.stmt));
    for (const res of results) {
      if (res.success === false) {
        throw new Error(
          res.error ?? "Cloudflare D1 batch transaction failed",
        );
      }
    }
  }

  /** Discard all buffered statements without touching D1. */
  async rollback(): Promise<void> {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    this._queue = [];
    this._savepoints.clear();
    this._active = false;
    await Promise.resolve();
  }

  /** Record the current write-buffer length as a named savepoint. */
  async savepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    // Delete first so re-defining an existing name moves it to the end of
    // Map insertion order.
    this._savepoints.delete(name);
    this._savepoints.set(name, this._queue.length);
    await Promise.resolve();
  }

  /** Release a named savepoint, keeping statements queued after it. */
  async releaseSavepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    this._savepoints.delete(name);
    await Promise.resolve();
  }

  /** Truncate the write buffer back to the named savepoint and release it. */
  async rollbackToSavepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new D1TransactionError("Transaction is no longer active");
    }
    const index = this._savepoints.get(name);
    if (index === undefined) {
      throw new D1TransactionError(`Unknown D1 savepoint: "${name}"`);
    }
    this._queue.length = index;
    // Remove this savepoint and any inner savepoints created after it in
    // insertion order, preserving outer savepoints at the same queue index.
    let removing = false;
    for (const spName of [...this._savepoints.keys()]) {
      if (spName === name) {
        removing = true;
      }
      if (removing) {
        this._savepoints.delete(spName);
      }
    }
    await Promise.resolve();
  }
}

// ============================================================================
// D1Backend
// ============================================================================

/**
 * Cloudflare D1 database backend for Alexi ORM.
 *
 * Pure TypeScript with zero FFI, zero npm, and zero `Deno.*` dependencies —
 * designed to bundle cleanly for Cloudflare Workers.
 *
 * @example
 * ```ts
 * import { D1Backend } from "@alexi/cloudflare/d1";
 * import { setBackend } from "@alexi/core/db";
 *
 * export default {
 *   async fetch(request: Request, env: { DB: D1Database }) {
 *     setBackend(new D1Backend({ database: env.DB }));
 *     // Run ORM queries against env.DB...
 *   },
 * };
 * ```
 *
 * @category Backends
 */
export class D1Backend extends DatabaseBackend {
  private _db: D1Database;
  private _debug: boolean;

  /**
   * @param config - Cloudflare D1 configuration containing the `D1Database` binding.
   */
  constructor(config: D1Config) {
    if (!config || !config.database) {
      throw new Error(
        "D1Backend requires a Cloudflare D1Database binding in config.database",
      );
    }
    super({
      engine: config.engine ?? "d1",
      name: config.name ?? "d1",
    });
    this._db = config.database;
    this._debug = config.debug ?? false;
  }

  /**
   * The underlying Cloudflare `D1Database` binding.
   */
  get db(): D1Database {
    return this._db;
  }

  // ============================================================================
  // Connection Management (Workers request lifecycle)
  // ============================================================================

  /**
   * Mark the backend connected (no-op for Cloudflare D1 bindings, which are
   * managed by the Workers runtime).
   */
  async connect(): Promise<void> {
    this._connected = true;
    if (this._debug) {
      console.log(`[D1Backend] Connected (${this._config.name})`);
    }
    await Promise.resolve();
  }

  /**
   * Mark the backend disconnected (no-op for Cloudflare D1 bindings — does not
   * close or invalidate `env.DB`).
   */
  async disconnect(): Promise<void> {
    this._connected = false;
    if (this._debug) {
      console.log(`[D1Backend] Disconnected (${this._config.name})`);
    }
    await Promise.resolve();
  }

  /**
   * Lazily mark connected on first use so Workers request handlers do not need
   * an explicit `connect()` call per request.
   */
  protected override ensureConnected(): void {
    if (!this._connected) {
      this._connected = true;
    }
  }

  // ============================================================================
  // Internal D1 Helpers
  // ============================================================================

  private prepareStatement(
    sql: string,
    params?: unknown[],
  ): D1PreparedStatement {
    const stmt = this._db.prepare(sql);
    if (params && params.length > 0) {
      return stmt.bind(...params);
    }
    return stmt;
  }

  private assertSuccess(result: D1Response, operation: string): void {
    if (result.success === false) {
      throw new Error(
        result.error ?? `D1 ${operation} failed without an error message`,
      );
    }
  }

  private getActiveD1Transaction(
    explicitTransaction?: Transaction,
  ): D1Transaction | undefined {
    const tx = this.resolveTransaction(explicitTransaction);
    if (tx === undefined) {
      return undefined;
    }
    if (tx instanceof D1Transaction && tx.isActive) {
      return tx;
    }
    if (explicitTransaction !== undefined) {
      throw new TransactionContextError(
        "Cannot bind D1 operation to the provided transaction: " +
          "it is not an active D1 transaction for this backend.",
      );
    }
    return undefined;
  }

  private assertNotInBufferedTransaction(
    operation: string,
    explicitTransaction?: Transaction,
  ): void {
    if (this.getActiveD1Transaction(explicitTransaction)) {
      throw new D1TransactionError(
        `Cannot execute '${operation}' inside atomic() on Cloudflare D1. ` +
          `D1 does not support interactive BEGIN/COMMIT/ROLLBACK transactions: ` +
          `atomic() buffers write statements and commits them via db.batch([...]) ` +
          `on block exit, so reads cannot observe uncommitted writes or hold a ` +
          `snapshot lock. Perform reads before/after atomic() or use backend.batch([...]).`,
      );
    }
  }

  // ============================================================================
  // Direct Atomic Batch Helper
  // ============================================================================

  /**
   * Execute multiple SQL statements atomically via Cloudflare D1's
   * `D1Database.batch([...])`.
   *
   * Accepts raw SQL strings, `{ sql, params }` objects, or pre-bound
   * `D1PreparedStatement` instances.
   *
   * @param statements - Ordered statements to execute in a single atomic batch.
   * @returns Array of {@link D1Result} objects matching each input statement.
   */
  async batch<T = Record<string, unknown>>(
    statements: D1BatchStatement[],
    options?: TransactionOperationOptions,
  ): Promise<D1Result<T>[]> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("batch", options?.transaction);

    if (statements.length === 0) return [];

    const prepared = statements.map((item) => {
      if (typeof item === "string") {
        return this._db.prepare(item);
      }
      if (isPreparedStatement(item)) {
        return item;
      }
      return this.prepareStatement(item.sql, item.params);
    });

    const results = await this._db.batch<T>(prepared);
    for (const res of results) {
      this.assertSuccess(res, "batch");
    }
    return results;
  }

  // ============================================================================
  // Query Execution
  // ============================================================================

  /**
   * Execute a QueryState and return matching rows.
   */
  async execute<T extends Model>(
    state: QueryState<T>,
    options?: TransactionOperationOptions,
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("execute", options?.transaction);

    const builder = new SQLiteQueryBuilder(state);
    const compiled = builder.buildSelect();

    if (this._debug) {
      console.log("[D1Backend] Execute:", compiled.sql, compiled.params);
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .all<Record<string, unknown>>();
    this.assertSuccess(res, "execute");

    const rows = res.results ?? [];
    const selectRelatedModels = builder.getSelectRelatedModels();
    return rows.map((row) =>
      processSQLiteRow(row, state.model, selectRelatedModels)
    );
  }

  /**
   * Execute a raw SQL query and return all rows.
   *
   * @param query - SQL string with `?` placeholders.
   * @param params - Positional parameter values.
   */
  async executeRaw<R = unknown>(
    query: string,
    params?: unknown[],
    options?: TransactionOperationOptions,
  ): Promise<R[]> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("executeRaw", options?.transaction);

    if (this._debug) {
      console.log("[D1Backend] ExecuteRaw:", query, params);
    }

    const res = await this.prepareStatement(query, params).all<R>();
    this.assertSuccess(res, "executeRaw");
    return res.results ?? [];
  }

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  /**
   * Insert a new model instance into the database.
   *
   * Outside `atomic()`, executes `INSERT ... RETURNING *` in a single D1 round
   * trip (with a fallback lookup if a mock D1 returns no `RETURNING` rows).
   *
   * Inside `atomic()`, buffers the `INSERT` for `db.batch([...])` when an
   * explicit primary key is present, or throws {@link D1TransactionError} if
   * the primary key relies on SQLite `AUTOINCREMENT`.
   *
   * @returns The inserted row data, including the generated primary key.
   */
  async insert<T extends Model>(
    instance: T,
    options?: TransactionOperationOptions,
  ): Promise<Record<string, unknown>> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const pkCol = pkCols[0];
    const data = prepareSQLiteData(instance.toDB());

    let hasExplicitPk: boolean;
    if (isComposite) {
      hasExplicitPk = pkCols.every(
        (col) => data[col] !== null && data[col] !== undefined,
      );
      if (!hasExplicitPk) {
        throw new Error(
          `Cannot insert '${instance.constructor.name}': all composite primary key columns (${
            pkCols.join(", ")
          }) must be non-null.`,
        );
      }
    } else {
      const explicitPk = data[pkCol];
      hasExplicitPk = explicitPk !== null && explicitPk !== undefined;
      if (!hasExplicitPk) {
        delete data[pkCol];
      }
    }

    const compiled = SQLiteQueryBuilder.buildInsert(tableName, data);

    if (this._debug) {
      console.log("[D1Backend] Insert:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      if (!hasExplicitPk) {
        throw new D1TransactionError(
          `Cannot insert '${instance.constructor.name}' without an explicit primary key ` +
            `inside atomic() on Cloudflare D1, because auto-generated IDs are not ` +
            `available until db.batch([...]) commits. Provide an explicit primary key ` +
            `(e.g. UUIDField or explicit '${pkCol}'), use bulkInsert() outside atomic(), ` +
            `or use backend.batch([...]).`,
        );
      }
      tx.enqueue(compiled.sql!, compiled.params);
      return processSQLiteRow(
        { ...data },
        instance.constructor as new () => T,
      );
    }

    const returningSql = `${compiled.sql!} RETURNING *`;
    const res = await this.prepareStatement(returningSql, compiled.params)
      .all<Record<string, unknown>>();
    this.assertSuccess(res, "insert");

    if (res.results && res.results.length > 0) {
      return processSQLiteRow(
        res.results[0],
        instance.constructor as new () => T,
      );
    }

    // Fallback for simplified D1 mocks that do not return rows from RETURNING *
    let rows: Record<string, unknown>[] = [];
    let fallback: Record<string, unknown>;
    if (isComposite) {
      const whereClause = pkCols.map((c) => `"${c}" = ?`).join(" AND ");
      const pkVals = pkCols.map((c) => data[c]);
      const selectRes = await this.prepareStatement(
        `SELECT * FROM "${tableName}" WHERE ${whereClause}`,
        pkVals,
      ).all<Record<string, unknown>>();
      rows = selectRes.results ?? [];
      fallback = { ...data };
    } else if (hasExplicitPk) {
      const selectRes = await this.prepareStatement(
        `SELECT * FROM "${tableName}" WHERE "${pkCol}" = ?`,
        [data[pkCol]],
      ).all<Record<string, unknown>>();
      rows = selectRes.results ?? [];
      fallback = { ...data };
    } else {
      const lastId = res.meta?.last_row_id;
      if (lastId !== undefined) {
        const selectRes = await this.prepareStatement(
          `SELECT * FROM "${tableName}" WHERE rowid = ?`,
          [lastId],
        ).all<Record<string, unknown>>();
        rows = selectRes.results ?? [];
      }
      fallback = { ...data, [pkCol]: lastId };
    }

    return processSQLiteRow(
      rows[0] ?? fallback,
      instance.constructor as new () => T,
    );
  }

  /**
   * Update all fields of an existing model instance.
   */
  async update<T extends Model>(
    instance: T,
    options?: TransactionOperationOptions,
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const data = prepareSQLiteData(instance.toDB());

    let id: unknown;
    if (isComposite) {
      const pkVals = pkCols.map((col) => data[col]);
      if (pkVals.some((v) => v === null || v === undefined)) {
        throw new Error(
          "Cannot update a record without a complete primary key",
        );
      }
      id = pkVals;
      for (const col of pkCols) {
        delete data[col];
      }
    } else {
      id = data[pkCols[0]];
      if (id === null || id === undefined) {
        throw new Error("Cannot update a record without an ID");
      }
      delete data[pkCols[0]];
    }

    if (Object.keys(data).length === 0) return;

    const compiled = SQLiteQueryBuilder.buildUpdate(
      tableName,
      id,
      data,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log("[D1Backend] Update:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "update");
  }

  /**
   * Update only the specified fields of an existing model instance.
   *
   * @param instance - The model instance containing the updated values.
   * @param fields - Model property names of the fields to write.
   */
  async partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
    options?: TransactionOperationOptions,
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const pkColSet = new Set(pkCols);
    const fullData = prepareSQLiteData(instance.toDB());

    let id: unknown;
    if (isComposite) {
      const pkVals = pkCols.map((col) => fullData[col]);
      if (pkVals.some((v) => v === null || v === undefined)) {
        throw new Error(
          "Cannot update a record without a complete primary key",
        );
      }
      id = pkVals;
    } else {
      id = fullData[pkCols[0]];
      if (id === null || id === undefined) {
        throw new Error("Cannot update a record without an ID");
      }
    }

    const data: Record<string, unknown> = {};
    for (const fieldName of fields) {
      const colName = this.resolveFieldColumnName(instance, fieldName);
      if (!pkColSet.has(colName) && colName in fullData) {
        data[colName] = fullData[colName];
      } else if (!pkColSet.has(fieldName) && fieldName in fullData) {
        data[fieldName] = fullData[fieldName];
      }
    }

    if (Object.keys(data).length === 0) return;

    const compiled = SQLiteQueryBuilder.buildUpdate(
      tableName,
      id,
      data,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log(
        "[D1Backend] PartialUpdate:",
        compiled.sql,
        compiled.params,
      );
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "partialUpdate");
  }

  /**
   * Delete a model instance from the database.
   */
  async delete<T extends Model>(
    instance: T,
    options?: TransactionOperationOptions,
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const preparedId = isComposite && Array.isArray(id)
      ? id.map((v) => toSQLiteValue(v))
      : toSQLiteValue(id);

    const compiled = SQLiteQueryBuilder.buildDelete(
      tableName,
      preparedId,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log("[D1Backend] Delete:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "delete");
  }

  /**
   * Delete a record by its table name and primary key value.
   */
  async deleteById(
    tableName: string,
    id: unknown,
    options?: TransactionOperationOptions,
  ): Promise<void> {
    this.ensureConnected();

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const compiled = SQLiteQueryBuilder.buildDelete(tableName, id);

    if (this._debug) {
      console.log("[D1Backend] DeleteById:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "deleteById");
  }

  // ============================================================================
  // Bulk Operations (atomic via D1Database.batch)
  // ============================================================================

  /**
   * Insert multiple model instances atomically via `D1Database.batch([...])`.
   *
   * Outside `atomic()`, supports both auto-increment and explicit primary keys
   * in a single atomic batch round-trip using `INSERT ... RETURNING *`.
   *
   * Inside `atomic()`, requires explicit primary keys on all instances so the
   * statements can be buffered into the outer transaction batch.
   *
   * @returns Array of inserted row data (including generated PKs).
   */
  async bulkInsert<T extends Model>(
    instances: T[],
    options?: TransactionOperationOptions,
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();

    if (instances.length === 0) return [];

    const preparedItems = instances.map((instance) => {
      const tableName = instance.getTableName();
      const pkCols = this.getPrimaryKeyColumns(instance);
      const isComposite = pkCols.length > 1;
      const pkCol = pkCols[0];
      const data = prepareSQLiteData(instance.toDB());
      let hasExplicitPk: boolean;
      if (isComposite) {
        hasExplicitPk = pkCols.every(
          (col) => data[col] !== null && data[col] !== undefined,
        );
        if (!hasExplicitPk) {
          throw new Error(
            `Cannot bulkInsert '${instance.constructor.name}': all composite primary key columns (${
              pkCols.join(", ")
            }) must be non-null.`,
          );
        }
      } else {
        const explicitPk = data[pkCol];
        hasExplicitPk = explicitPk !== null && explicitPk !== undefined;
        if (!hasExplicitPk) {
          delete data[pkCol];
        }
      }
      const compiled = SQLiteQueryBuilder.buildInsert(tableName, data);
      return { instance, tableName, pkCol, data, hasExplicitPk, compiled };
    });

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      // Validate all instances up front before enqueuing any statement.
      for (const item of preparedItems) {
        if (!item.hasExplicitPk) {
          throw new D1TransactionError(
            `Cannot bulkInsert '${item.instance.constructor.name}' without explicit ` +
              `primary keys inside atomic() on Cloudflare D1. Provide explicit primary ` +
              `keys or call bulkInsert() outside atomic() (it already runs atomically ` +
              `via D1Database.batch()).`,
          );
        }
      }
      const results: Record<string, unknown>[] = [];
      for (const item of preparedItems) {
        tx.enqueue(item.compiled.sql!, item.compiled.params);
        results.push(
          processSQLiteRow(
            { ...item.data },
            item.instance.constructor as new () => T,
          ),
        );
      }
      return results;
    }

    const stmts = preparedItems.map((item) =>
      this.prepareStatement(
        `${item.compiled.sql!} RETURNING *`,
        item.compiled.params,
      )
    );
    const batchResults = await this._db.batch<Record<string, unknown>>(stmts);

    const results: Record<string, unknown>[] = [];
    for (let i = 0; i < preparedItems.length; i++) {
      const item = preparedItems[i];
      const res = batchResults[i];
      this.assertSuccess(res, "bulkInsert");

      const row = res.results && res.results.length > 0
        ? res.results[0]
        : item.hasExplicitPk
        ? { ...item.data }
        : { ...item.data, [item.pkCol]: res.meta?.last_row_id };

      results.push(
        processSQLiteRow(row, item.instance.constructor as new () => T),
      );
    }

    return results;
  }

  /**
   * Update multiple model instances atomically via `D1Database.batch([...])`,
   * writing only the specified `fields`.
   *
   * @param instances - The model instances to update.
   * @param fields - Model property names of the fields to update.
   * @returns The number of updated records.
   */
  async bulkUpdate<T extends Model>(
    instances: T[],
    fields: string[],
    options?: TransactionOperationOptions,
  ): Promise<number> {
    this.ensureConnected();

    if (instances.length === 0 || fields.length === 0) return 0;

    const compiledUpdates: CompiledQuery[] = [];
    for (const instance of instances) {
      const tableName = instance.getTableName();
      const pkCols = this.getPrimaryKeyColumns(instance);
      const isComposite = pkCols.length > 1;
      const pkColSet = new Set(pkCols);
      const fullData = prepareSQLiteData(instance.toDB());
      const id = isComposite
        ? pkCols.map((col) => fullData[col])
        : fullData[pkCols[0]];
      const hasValidPk = isComposite
        ? (id as unknown[]).every((v) => v !== null && v !== undefined)
        : id !== null && id !== undefined;

      if (hasValidPk) {
        const updateData: Record<string, unknown> = {};
        for (const fieldName of fields) {
          const colName = this.resolveFieldColumnName(instance, fieldName);
          if (!pkColSet.has(colName) && colName in fullData) {
            updateData[colName] = fullData[colName];
          } else if (!pkColSet.has(fieldName) && fieldName in fullData) {
            updateData[fieldName] = fullData[fieldName];
          }
        }
        if (Object.keys(updateData).length === 0) continue;

        compiledUpdates.push(
          SQLiteQueryBuilder.buildUpdate(
            tableName,
            id,
            updateData,
            isComposite ? pkCols : pkCols[0],
          ),
        );
      }
    }

    if (compiledUpdates.length === 0) return 0;

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      for (const compiled of compiledUpdates) {
        tx.enqueue(compiled.sql!, compiled.params);
      }
      return compiledUpdates.length;
    }

    const stmts = compiledUpdates.map((c) =>
      this.prepareStatement(c.sql!, c.params)
    );
    const results = await this._db.batch(stmts);
    for (const res of results) {
      this.assertSuccess(res, "bulkUpdate");
    }
    return compiledUpdates.length;
  }

  /**
   * Update multiple rows matching the QueryState with the given values.
   *
   * Note: When called inside `atomic()`, the `UPDATE` statement is buffered for
   * atomic `db.batch([...])` commit and `0` is returned because the affected
   * row count is not known until commit.
   *
   * @param state - The query filter to match rows.
   * @param values - Column → value map of fields to update.
   * @returns The number of rows updated (or `0` when buffered in `atomic()`).
   */
  async updateMany<T extends Model>(
    state: QueryState<T>,
    values: Record<string, unknown>,
    options?: TransactionOperationOptions,
  ): Promise<number> {
    this.ensureConnected();

    const preparedValues = prepareSQLiteData(values);
    const builder = new SQLiteQueryBuilder(state);
    const compiled = builder.buildUpdateMany(preparedValues);

    if (this._debug) {
      console.log("[D1Backend] UpdateMany:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return 0;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "updateMany");
    return res.meta?.changes ?? 0;
  }

  /**
   * Delete multiple rows matching the QueryState.
   *
   * Note: When called inside `atomic()`, the `DELETE` statement is buffered for
   * atomic `db.batch([...])` commit and `0` is returned because the affected
   * row count is not known until commit.
   *
   * @param state - The query filter to match rows.
   * @returns The number of rows deleted (or `0` when buffered in `atomic()`).
   */
  async deleteMany<T extends Model>(
    state: QueryState<T>,
    options?: TransactionOperationOptions,
  ): Promise<number> {
    this.ensureConnected();

    const builder = new SQLiteQueryBuilder(state);
    const compiled = builder.buildDeleteMany();

    if (this._debug) {
      console.log("[D1Backend] DeleteMany:", compiled.sql, compiled.params);
    }

    const tx = this.getActiveD1Transaction(options?.transaction);
    if (tx) {
      tx.enqueue(compiled.sql!, compiled.params);
      return 0;
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .run();
    this.assertSuccess(res, "deleteMany");
    return res.meta?.changes ?? 0;
  }

  // ============================================================================
  // Aggregation
  // ============================================================================

  /**
   * Count rows matching the QueryState.
   */
  async count<T extends Model>(
    state: QueryState<T>,
    options?: TransactionOperationOptions,
  ): Promise<number> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("count", options?.transaction);

    const builder = new SQLiteQueryBuilder(state);
    const compiled = builder.buildCount();

    if (this._debug) {
      console.log("[D1Backend] Count:", compiled.sql, compiled.params);
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .all<{ "COUNT(*)": number }>();
    this.assertSuccess(res, "count");
    return Number(res.results?.[0]?.["COUNT(*)"] ?? 0);
  }

  /**
   * Execute aggregate functions (SUM, AVG, MIN, MAX, COUNT) on the QueryState.
   *
   * @param state - The query state to filter rows.
   * @param aggregations - Map of alias → aggregation descriptor.
   * @returns Map of alias → numeric result.
   */
  async aggregate<T extends Model>(
    state: QueryState<T>,
    aggregations: Aggregations,
    options?: TransactionOperationOptions,
  ): Promise<Record<string, number>> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("aggregate", options?.transaction);

    const builder = new SQLiteQueryBuilder(state);
    const compiled = builder.buildAggregate(aggregations);

    if (this._debug) {
      console.log("[D1Backend] Aggregate:", compiled.sql, compiled.params);
    }

    const res = await this.prepareStatement(compiled.sql!, compiled.params)
      .all<Record<string, unknown>>();
    this.assertSuccess(res, "aggregate");
    const row = res.results?.[0] ?? {};

    const results: Record<string, number> = {};
    for (const [key, value] of Object.entries(row)) {
      results[key] = typeof value === "number"
        ? value
        : parseFloat(value as string) || 0;
    }

    return results;
  }

  // ============================================================================
  // Transactions
  // ============================================================================

  /**
   * Cloudflare D1 does not support interactive `BEGIN` / `COMMIT` / `ROLLBACK`
   * DDL transactions, so `MigrationExecutor` runs migration steps directly
   * (while individual multi-statement schema calls like `createTable()` still
   * batch atomically via `db.batch([...])`).
   */
  override get supportsTransactionalDDL(): boolean {
    return false;
  }

  /**
   * Begin a new write-buffering batch transaction.
   *
   * Statements enqueued while this transaction is active are committed
   * atomically in a single `D1Database.batch([...])` call on `commit()`, or
   * discarded completely on `rollback()`.
   */
  async beginTransaction(): Promise<Transaction> {
    this.ensureConnected();
    await Promise.resolve();
    return new D1Transaction(this._db, this._debug);
  }

  // ============================================================================
  // Schema Operations
  // ============================================================================

  /**
   * Return the async {@link D1SchemaEditor} for DDL and migration operations.
   */
  getSchemaEditor(options?: { dryRun?: boolean }): D1SchemaEditor {
    this.ensureConnected();
    return new D1SchemaEditor(this._db, options);
  }

  /**
   * Return the async {@link D1SchemaEditor} as an {@link IBackendSchemaEditor}.
   */
  getMigrationSchemaEditor(
    options?: { dryRun?: boolean },
  ): IBackendSchemaEditor {
    return this.getSchemaEditor(options);
  }

  /**
   * Check whether a table exists in the D1 database.
   *
   * @param tableName - The table name to look up.
   */
  async tableExists(
    tableName: string,
    options?: TransactionOperationOptions,
  ): Promise<boolean> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("tableExists", options?.transaction);

    const res = await this.prepareStatement(
      `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name=?`,
      [tableName],
    ).all<{ cnt: number }>();
    this.assertSuccess(res, "tableExists");

    return Number(res.results?.[0]?.cnt ?? 0) > 0;
  }

  // ============================================================================
  // Flush
  // ============================================================================

  /**
   * Delete all rows from every user table in the D1 database, preserving
   * schemas and excluding SQLite (`sqlite_%`) and Cloudflare (`_cf_%`) internal
   * tables.
   *
   * Retries tables across passes so child tables referencing parent tables via
   * foreign keys are cleared before parent tables.
   *
   * @returns The total number of rows deleted across all user tables.
   */
  async flush(options?: TransactionOperationOptions): Promise<number> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("flush", options?.transaction);

    const tablesRes = await this.prepareStatement(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
    ).all<{ name: string }>();
    this.assertSuccess(tablesRes, "flush");

    let remaining = (tablesRes.results ?? []).map((r) => r.name);
    let deleted = 0;

    // Retry passes so dependent (child) tables clear before referenced parents
    // when foreign keys are enforced.
    while (remaining.length > 0) {
      const nextRemaining: string[] = [];
      let progress = false;
      let lastError: unknown;

      for (const name of remaining) {
        try {
          const res = await this.prepareStatement(`DELETE FROM "${name}"`)
            .run();
          this.assertSuccess(res, "flush");
          deleted += res.meta?.changes ?? 0;
          progress = true;
        } catch (err) {
          lastError = err;
          nextRemaining.push(name);
        }
      }

      if (!progress) {
        throw lastError ??
          new Error(
            `Failed to flush D1 tables: ${nextRemaining.join(", ")}`,
          );
      }
      remaining = nextRemaining;
    }

    // Reset auto-increment counters if sqlite_sequence exists.
    const seqRes = await this.prepareStatement(
      `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'`,
    ).all<{ cnt: number }>();
    if (Number(seqRes.results?.[0]?.cnt ?? 0) > 0) {
      try {
        await this.prepareStatement(`DELETE FROM sqlite_sequence`).run();
      } catch {
        // Ignore if D1 restricts direct writes to sqlite_sequence
      }
    }

    return deleted;
  }

  // ============================================================================
  // Query Compilation
  // ============================================================================

  /**
   * Compile a QueryState into a {@link CompiledQuery} without executing it.
   *
   * @param state - The QueryState to compile.
   */
  compile<T extends Model>(state: QueryState<T>): CompiledQuery {
    return new SQLiteQueryBuilder(state).buildSelect();
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Retrieve a record by its primary key.
   *
   * @param model - The model class.
   * @param id - The primary key value.
   * @returns The row data, or `null` if not found.
   */
  async getById<T extends Model>(
    model: new () => T,
    id: unknown,
    options?: TransactionOperationOptions,
  ): Promise<Record<string, unknown> | null> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("getById", options?.transaction);

    const instance = new model();
    const tableName = instance.getTableName();
    const entries = this.resolvePrimaryKeyEntries(instance, id);
    const whereClause = entries.map((e) => `"${e.column}" = ?`).join(" AND ");
    const params = entries.map((e) => toSQLiteValue(e.value));

    const res = await this.prepareStatement(
      `SELECT * FROM "${tableName}" WHERE ${whereClause}`,
      params,
    ).all<Record<string, unknown>>();
    this.assertSuccess(res, "getById");

    const rows = res.results ?? [];
    if (rows.length === 0) return null;
    return processSQLiteRow(rows[0], model);
  }

  /**
   * Check whether a record with the given primary key exists.
   *
   * @param model - The model class.
   * @param id - The primary key value.
   */
  async existsById<T extends Model>(
    model: new () => T,
    id: unknown,
    options?: TransactionOperationOptions,
  ): Promise<boolean> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("existsById", options?.transaction);

    const instance = new model();
    const tableName = instance.getTableName();
    const entries = this.resolvePrimaryKeyEntries(instance, id);
    const whereClause = entries.map((e) => `"${e.column}" = ?`).join(" AND ");
    const params = entries.map((e) => toSQLiteValue(e.value));

    const res = await this.prepareStatement(
      `SELECT COUNT(*) AS cnt FROM "${tableName}" WHERE ${whereClause}`,
      params,
    ).all<{ cnt: number }>();
    this.assertSuccess(res, "existsById");

    return Number(res.results?.[0]?.cnt ?? 0) > 0;
  }

  /**
   * Execute a simple filter query on a table.
   *
   * Used internally by nested lookup resolution to query related tables.
   *
   * @param tableName - The table to query.
   * @param filters - Exact / in-list filter conditions.
   */
  protected async executeSimpleFilter(
    tableName: string,
    filters: ParsedFilter[],
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();
    this.assertNotInBufferedTransaction("executeSimpleFilter");

    const conditions: string[] = [];
    const params: unknown[] = [];

    for (const filter of filters) {
      if (filter.lookup === "exact") {
        if (filter.value === null) {
          conditions.push(`"${filter.field}" IS NULL`);
        } else {
          conditions.push(`"${filter.field}" = ?`);
          params.push(filter.value);
        }
      } else if (filter.lookup === "in") {
        if (Array.isArray(filter.value) && filter.value.length > 0) {
          const placeholders = filter.value.map(() => "?").join(", ");
          conditions.push(`"${filter.field}" IN (${placeholders})`);
          params.push(...filter.value);
        }
      }
    }

    let sql = `SELECT * FROM "${tableName}"`;
    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    const res = await this.prepareStatement(sql, params)
      .all<Record<string, unknown>>();
    this.assertSuccess(res, "executeSimpleFilter");
    return res.results ?? [];
  }
}
