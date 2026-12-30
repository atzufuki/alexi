/**
 * Abstract DatabaseBackend base class for Alexi ORM
 *
 * This module defines the interface that all database backends must implement.
 *
 * @module
 */

import type { Model } from "../models/model.ts";
import { ModelRegistry } from "../models/model.ts";
import { ForeignKey } from "../fields/relations.ts";
import {
  type AtomicOptions,
  bindTransaction,
  getActiveTransaction,
  isStartingAtomicTransaction,
  registerOnCommit,
  resolveTransactionForBackend,
  runAtomic,
  type TransactionOperationOptions,
} from "../transaction.ts";
import { evaluateExpression, isFExpression } from "../query/f.ts";
import type {
  Aggregations,
  CompiledQuery,
  LookupType,
  ParsedFilter,
  QueryState,
  ResolvedQ,
} from "../query/types.ts";

export { Model } from "../models/model.ts";
export type {
  Aggregations,
  CompiledQuery,
  LookupType,
  ParsedFilter,
  QueryState,
  ResolvedQ,
} from "../query/types.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Database configuration options
 */
export interface DatabaseConfig {
  /** Database engine identifier */
  engine: string;
  /** Database name or path */
  name: string;
  /** Host for network databases */
  host?: string;
  /** Port for network databases */
  port?: number;
  /** Username for authentication */
  user?: string;
  /** Password for authentication */
  password?: string;
  /** Additional backend-specific options */
  options?: Record<string, unknown>;
}

/**
 * Transaction interface
 */
export interface Transaction {
  /** Commit the transaction */
  commit(): Promise<void>;
  /** Rollback the transaction */
  rollback(): Promise<void>;
  /** Whether the transaction is active */
  isActive: boolean;
  /** Create a named savepoint within this transaction (SQL backends) */
  savepoint?(name: string): Promise<void>;
  /** Release (commit) a named savepoint (SQL backends) */
  releaseSavepoint?(name: string): Promise<void>;
  /** Roll back to a named savepoint without aborting the outer transaction (SQL backends) */
  rollbackToSavepoint?(name: string): Promise<void>;
}

/**
 * Unified schema editor interface for database DDL and migrations.
 */
export interface SchemaEditor {
  /** Create a table for a model */
  createTable(model: typeof Model): Promise<void>;
  /** Drop a table by model class or table name */
  dropTable(modelOrTableName: typeof Model | string): Promise<void>;
  /** Add a field from a model to an existing table */
  addField(model: typeof Model, fieldName: string): Promise<void>;
  /** Remove a field from a model's table */
  removeField(model: typeof Model, fieldName: string): Promise<void>;
  /**
   * Create an index on a model or table.
   *
   * Prefix a field/column name with `"-"` for a descending index column
   * (e.g., `["account", "-document_date"]`).
   */
  createIndex(
    modelOrTable: typeof Model | string,
    fields: string[],
    options?: { name?: string; unique?: boolean; where?: string },
  ): Promise<void>;
  /** Drop an index by (model, indexName) or (indexName) */
  dropIndex(
    modelOrIndexName: typeof Model | string,
    indexName?: string,
  ): Promise<void>;
}

// ============================================================================
// Abstract Backend Class
// ============================================================================

/**
 * Abstract base class for database backends
 *
 * All database backends must extend this class and implement its abstract methods.
 *
 * @example
 * ```ts
 * class PostgreSQLBackend extends DatabaseBackend {
 *   async connect(): Promise<void> {
 *     // Connect to PostgreSQL
 *   }
 *   // ... implement other methods
 * }
 * ```
 */
export abstract class DatabaseBackend {
  /** Backend configuration used to establish connections and tune behavior. */
  protected _config: DatabaseConfig;
  /** Whether `connect()` has completed successfully. */
  protected _connected = false;

  /**
   * Create a backend instance.
   *
   * @param config Backend-specific configuration values.
   */
  constructor(config: DatabaseConfig) {
    this._config = config;
  }

  /**
   * Get the configuration
   */
  get config(): DatabaseConfig {
    return this._config;
  }

  /**
   * Check if connected to the database
   */
  get isConnected(): boolean {
    return this._connected;
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  /**
   * Connect to the database
   */
  abstract connect(): Promise<void>;

  /**
   * Disconnect from the database
   */
  abstract disconnect(): Promise<void>;

  /**
   * Ensure the backend is connected, throwing if not
   */
  protected ensureConnected(): void {
    if (!this._connected) {
      throw new Error(
        `Database backend '${this._config.engine}' is not connected. ` +
          `Call connect() first.`,
      );
    }
  }

  // ============================================================================
  // Query Execution
  // ============================================================================

  /**
   * Execute a query and return results
   */
  abstract execute<T extends Model>(
    state: QueryState<T>,
  ): Promise<Record<string, unknown>[]>;

  /**
   * Execute a raw query (for SQL backends)
   */
  abstract executeRaw<R = unknown>(
    query: string,
    params?: unknown[],
  ): Promise<R[]>;

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  /**
   * Insert a new record
   */
  abstract insert<T extends Model>(
    instance: T,
  ): Promise<Record<string, unknown>>;

  /**
   * Update an existing record
   */
  abstract update<T extends Model>(instance: T): Promise<void>;

  /**
   * Partially update an existing record, writing only the specified fields.
   *
   * When `fields` is provided only those field values are persisted; all other
   * fields on the stored record are left unchanged.  In REST backends this maps
   * to a `PATCH` request; in key-value backends the stored object is fetched,
   * merged, and written back atomically.
   *
   * @param instance - The model instance containing the new field values.
   * @param fields - Names of the fields to write (model property names, not column names).
   */
  abstract partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
  ): Promise<void>;

  /**
   * Delete a record
   */
  abstract delete<T extends Model>(instance: T): Promise<void>;

  /**
   * Delete a record by table name and primary key
   */
  abstract deleteById(tableName: string, id: unknown): Promise<void>;

  /**
   * Get a record by ID directly
   *
   * @param model - The model class
   * @param id - The primary key value
   * @returns The record data or null if not found
   */
  abstract getById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<Record<string, unknown> | null>;

  /**
   * Check if a record exists by ID
   *
   * @param model - The model class
   * @param id - The primary key value
   * @returns True if the record exists
   */
  abstract existsById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<boolean>;

  // ============================================================================
  // Bulk Operations
  // ============================================================================

  /**
   * Insert multiple records
   */
  abstract bulkInsert<T extends Model>(
    instances: T[],
  ): Promise<Record<string, unknown>[]>;

  /**
   * Update multiple records
   */
  abstract bulkUpdate<T extends Model>(
    instances: T[],
    fields: string[],
  ): Promise<number>;

  /**
   * Update records matching a query
   */
  abstract updateMany<T extends Model>(
    state: QueryState<T>,
    values: Record<string, unknown>,
  ): Promise<number>;

  /**
   * Delete records matching a query
   */
  abstract deleteMany<T extends Model>(state: QueryState<T>): Promise<number>;

  /**
   * Delete **all** data from the database, preserving the schema.
   *
   * Equivalent to Django's `management.call_command("flush")`.
   * Returns the number of deleted rows / entries.
   *
   * Implementations should remove every user-data row from every table (or
   * every key from a key-value store) while keeping table definitions intact.
   * The `_migrations` bookkeeping table (if present) should also be cleared so
   * that migrations can be re-applied from scratch.
   */
  abstract flush(): Promise<number>;

  // ============================================================================
  // Aggregation
  // ============================================================================

  /**
   * Count records matching a query
   */
  abstract count<T extends Model>(state: QueryState<T>): Promise<number>;

  /**
   * Perform aggregations on a query
   */
  abstract aggregate<T extends Model>(
    state: QueryState<T>,
    aggregations: Aggregations,
  ): Promise<Record<string, number>>;

  // ============================================================================
  // Transactions
  // ============================================================================

  /**
   * Whether this backend supports executing DDL statements inside transactions
   * (e.g. `CREATE TABLE` / `ALTER TABLE` rolled back on error).
   *
   * SQL backends (SQLite, PostgreSQL) override this to `true`.
   */
  get supportsTransactionalDDL(): boolean {
    return false;
  }

  /**
   * Begin a new transaction
   */
  abstract beginTransaction(): Promise<Transaction>;

  /**
   * Return the active context-bound transaction for this backend if running
   * inside an `AsyncLocalStorage`-backed {@link atomic} block, or if this
   * backend was explicitly bound via {@link withTransaction}, or if a matching
   * active `transaction` handle is passed explicitly.
   *
   * When `AsyncLocalStorage` is unavailable, calling this method with no
   * arguments on an unbound backend always returns `undefined` so unrelated
   * standalone queries never implicitly join another request's transaction.
   */
  getActiveTransaction(transaction?: Transaction): Transaction | undefined {
    return getActiveTransaction(this, transaction);
  }

  /**
   * Resolve the transaction to use for a database operation.
   *
   * - If called on a transaction-scoped proxy created via
   *   {@link withTransaction}, validates that the proxy's bound transaction is
   *   still active and throws `TransactionContextError` if it has closed.
   * - If `transaction` is explicitly supplied, validates that it is an active
   *   `atomic()` transaction belonging to this backend and returns it, or
   *   throws `TransactionContextError`.
   * - Otherwise returns {@link getActiveTransaction}().
   */
  protected resolveTransaction(
    transaction?: Transaction,
  ): Transaction | undefined {
    return resolveTransactionForBackend(
      this,
      transaction,
      "database operation",
    );
  }

  /**
   * Whether `atomic()` is currently invoking {@link beginTransaction} on this
   * backend.
   *
   * Single-connection backends (such as SQLite) can check this synchronously at
   * the start of `beginTransaction()` to distinguish `atomic()`-managed
   * transactions (which isolate standalone operations) from direct manual
   * `beginTransaction()` calls.
   */
  protected isStartingAtomicTransaction(): boolean {
    return isStartingAtomicTransaction(this);
  }

  /**
   * Return a transaction-scoped view of this backend explicitly bound to `tx`.
   *
   * Use this (or `{ transaction: tx }` options) to bind ORM operations inside
   * `atomic(async (tx) => ...)` when `AsyncLocalStorage` is unavailable, while
   * keeping the original backend unbound for concurrent standalone queries.
   */
  withTransaction(transaction: Transaction): this {
    return bindTransaction(this, transaction);
  }

  /**
   * Execute a function within a context-bound transaction.
   *
   * - Automatically commits on success and rolls back on error.
   * - Nested `atomic()` calls on the same backend automatically use SQL
   *   `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` when
   *   supported by the backend (unless `options.savepoint === false`).
   * - Queued {@link onCommit} callbacks run after the outermost transaction
   *   commits and are discarded if the transaction (or enclosing savepoint)
   *   rolls back.
   */
  async atomic<R>(
    fn: (transaction: Transaction) => Promise<R>,
    options?: AtomicOptions,
  ): Promise<R> {
    return await runAtomic(this, fn, options);
  }

  /**
   * Register a callback to execute after the current transaction commits.
   *
   * If no transaction is currently active for this backend, the callback is
   * executed immediately. Pass `{ transaction: tx }` to bind explicitly in
   * runtimes without `AsyncLocalStorage`.
   */
  onCommit(
    callback: () => void | Promise<void>,
    options?: TransactionOperationOptions,
  ): void {
    registerOnCommit(this, callback, options);
  }

  // ============================================================================
  // Test Isolation
  // ============================================================================

  /**
   * Create an isolated copy of this backend for use with `migrate --test`.
   *
   * The returned backend is fully connected and contains an identical copy of
   * the current database. The caller is responsible for calling
   * {@link destroyTestCopy} on the returned instance when done.
   *
   * Backends that cannot be copied (e.g. remote backends) should throw an
   * error with an actionable message.
   *
   * The default implementation throws `NotImplementedError`. Override in each
   * concrete backend.
   *
   * @returns A new, connected backend instance backed by the temporary copy.
   * @throws {Error} If the backend does not support test isolation.
   */
  async copyForTest(): Promise<DatabaseBackend> {
    throw new Error(
      `The '${this._config.engine}' backend does not support test isolation ` +
        `(copyForTest). Run 'migrate --test' against a local backend instead.`,
    );
  }

  /**
   * Destroy the temporary copy created by {@link copyForTest}.
   *
   * This method is called on the **copy** instance (not the original) after
   * the test run finishes. It should disconnect from the database and remove
   * all associated resources (files, databases, etc.).
   *
   * The default implementation only disconnects. Override when additional
   * cleanup (e.g. file deletion, `DROP DATABASE`) is required.
   */
  async destroyTestCopy(): Promise<void> {
    await this.disconnect();
  }

  // ============================================================================
  // Schema Operations
  // ============================================================================

  /**
   * Get a schema editor for this backend
   */
  abstract getSchemaEditor(): SchemaEditor;

  /**
   * Check if a table exists
   */
  abstract tableExists(tableName: string): Promise<boolean>;

  // ============================================================================
  // Query Compilation
  // ============================================================================

  /**
   * Compile a query state into a backend-specific format
   */
  abstract compile<T extends Model>(state: QueryState<T>): CompiledQuery;

  // ============================================================================
  // Utility Methods
  // ============================================================================

  /**
   * Get the database column name of the model's primary key field.
   * Defaults to `"id"` if the model declares no explicit primary key field.
   */
  protected getPrimaryKeyColumn<T extends Model>(instance: T): string {
    const pkCols = this.getPrimaryKeyColumns(instance);
    return pkCols[0] ?? "id";
  }

  /**
   * Get all database column names composing the model's primary key.
   *
   * - Single-PK models return a 1-element array (e.g. `["id"]`).
   * - Composite-PK models return the constituent column names in declared order
   *   (e.g. `["obligation_id", "period_key"]`).
   */
  protected getPrimaryKeyColumns<T extends Model>(instance: T): string[] {
    const pkFields = instance.getPrimaryKeyFields();
    if (pkFields.length > 0) {
      return pkFields.map((f) => f.getColumnName());
    }
    return ["id"];
  }

  /**
   * Resolve a primary key value (scalar or composite tuple) into ordered
   * `{ column, value }` pairs for the given model class.
   */
  protected resolvePrimaryKeyEntries<T extends Model>(
    modelOrInstance: (new () => T) | T,
    id: unknown,
  ): Array<{ column: string; value: unknown }> {
    const instance = typeof modelOrInstance === "function"
      ? new modelOrInstance()
      : modelOrInstance;
    const pkCols = this.getPrimaryKeyColumns(instance);
    if (pkCols.length > 1) {
      if (!Array.isArray(id) || id.length !== pkCols.length) {
        throw new Error(
          `Composite primary key for '${instance.constructor.name}' requires an array of ${pkCols.length} values (${
            pkCols.join(", ")
          }).`,
        );
      }
      return pkCols.map((column, i) => ({ column, value: id[i] }));
    }
    return [{ column: pkCols[0], value: id }];
  }

  /**
   * Map a model field name to its database column name (e.g. ForeignKey
   * `"author"` → `"author_id"`, or custom `dbColumn`).
   */
  protected resolveFieldColumnName<T extends Model>(
    instance: T,
    fieldName: string,
  ): string {
    const modelFields = instance.getFields();
    const field = modelFields[fieldName];
    if (field) {
      return field.getColumnName();
    }
    return fieldName;
  }

  /**
   * Apply filter conditions to check if a record matches
   * Used by NoSQL backends that filter in memory
   */
  protected matchesFilters(
    record: Record<string, unknown>,
    filters: ParsedFilter[],
  ): boolean {
    for (const filter of filters) {
      const fieldValue = this.getNestedValue(record, filter.field);
      const compareValue = isFExpression(filter.value)
        ? evaluateExpression(
          filter.value,
          (fName) => this.getNestedValue(record, fName),
        )
        : filter.value;
      const matches = this.evaluateLookup(
        fieldValue,
        filter.lookup,
        compareValue,
      );

      // If filter is negated, invert the match result
      const result = filter.negated ? !matches : matches;

      if (!result) {
        return false;
      }
    }

    return true;
  }

  /**
   * Recursively evaluate a ResolvedQ expression tree against a record.
   * Used by NoSQL backends that filter in memory.
   */
  protected matchesResolvedQ(
    record: Record<string, unknown>,
    node: ResolvedQ,
  ): boolean {
    const results: boolean[] = [];

    if (node.conditions.length > 0) {
      results.push(this.matchesFilters(record, node.conditions));
    }

    for (const child of node.children) {
      if (child.conditions.length === 0 && child.children.length === 0) {
        continue;
      }
      results.push(this.matchesResolvedQ(record, child));
    }

    if (results.length === 0) {
      return true;
    }

    const matched = node.connector === "OR"
      ? results.some(Boolean)
      : results.every(Boolean);

    return node.negated ? !matched : matched;
  }

  /**
   * Check whether a record matches both flat AND filters and compound Q trees.
   */
  protected matchesQueryFilters(
    record: Record<string, unknown>,
    filters: ParsedFilter[],
    qFilters?: ResolvedQ[],
  ): boolean {
    if (!this.matchesFilters(record, filters)) {
      return false;
    }
    if (qFilters && qFilters.length > 0) {
      for (const node of qFilters) {
        if (!this.matchesResolvedQ(record, node)) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Recursively resolve nested FK lookups inside ResolvedQ trees.
   */
  protected async resolveNestedQFilters<T extends Model>(
    modelClass: new () => T,
    qFilters: ResolvedQ[],
  ): Promise<ResolvedQ[]> {
    const resolved: ResolvedQ[] = [];
    for (const node of qFilters) {
      const conditions = node.conditions.length > 0
        ? await this.resolveNestedFilters(modelClass, node.conditions)
        : [];
      const children = node.children.length > 0
        ? await this.resolveNestedQFilters(modelClass, node.children)
        : [];
      resolved.push({
        conditions,
        connector: node.connector,
        negated: node.negated,
        children,
      });
    }
    return resolved;
  }

  /**
   * Get a nested value from an object using double-underscore notation
   */
  protected getNestedValue(
    obj: Record<string, unknown>,
    path: string,
  ): unknown {
    const parts = path.split("__");
    let value: unknown = obj;

    for (const part of parts) {
      if (value === null || value === undefined) {
        return undefined;
      }
      value = (value as Record<string, unknown>)[part];
    }

    return value;
  }

  // ============================================================================
  // Nested Lookup Resolution (for NoSQL backends)
  // ============================================================================

  /**
   * Check if a filter field contains a nested lookup (FK chain)
   *
   * A nested lookup is a field like "projectRole__project" where:
   * - "projectRole" is a ForeignKey field on the current model
   * - "project" is a field on the related model (or another FK for deeper nesting)
   *
   * @param modelClass - The model class to check against
   * @param field - The filter field string (e.g., "projectRole__project")
   * @returns True if this is a nested FK lookup
   */
  protected isNestedForeignKeyLookup<T extends Model>(
    modelClass: new () => T,
    field: string,
  ): boolean {
    if (!field.includes("__")) {
      return false;
    }

    const parts = field.split("__");
    const firstPart = parts[0];

    // Check if the first part is a ForeignKey field
    const instance = new modelClass();
    const fields = instance.getFields();
    const fieldObj = fields[firstPart];

    return fieldObj instanceof ForeignKey;
  }

  /**
   * Parse a nested FK lookup into its components
   *
   * @param field - The filter field (e.g., "projectRole__project__id")
   * @returns Object with fkFieldName, remainingPath, and finalField
   */
  protected parseNestedLookup(field: string): {
    fkFieldName: string;
    remainingPath: string;
    finalField: string;
  } {
    const parts = field.split("__");
    const fkFieldName = parts[0];
    const remainingPath = parts.slice(1).join("__");
    const finalField = parts[parts.length - 1];

    return { fkFieldName, remainingPath, finalField };
  }

  /**
   * Resolve nested FK lookups in filters by fetching related IDs
   *
   * This transforms filters like `{ projectRole__project: 123 }` into
   * `{ projectRole: [1, 2, 3] }` where [1,2,3] are the projectRole IDs
   * that match the condition.
   *
   * @param modelClass - The model class for the query
   * @param filters - Original filters that may contain nested lookups
   * @returns Resolved filters with nested lookups replaced by ID-based filters
   */
  protected async resolveNestedFilters<T extends Model>(
    modelClass: new () => T,
    filters: ParsedFilter[],
  ): Promise<ParsedFilter[]> {
    const resolvedFilters: ParsedFilter[] = [];

    for (const filter of filters) {
      if (this.isNestedForeignKeyLookup(modelClass, filter.field)) {
        // Resolve the nested lookup
        const resolved = await this.resolveNestedForeignKeyFilter(
          modelClass,
          filter,
        );
        if (resolved) {
          resolvedFilters.push(resolved);
        } else {
          // No matching IDs found - add impossible filter
          const fkFieldName = filter.field.split("__")[0];
          const instance = new modelClass();
          const fkColumnName = this.getColumnNameForField(
            instance,
            fkFieldName,
          );
          resolvedFilters.push({
            field: fkColumnName,
            lookup: "in",
            value: [],
            negated: filter.negated,
          });
        }
      } else {
        // Regular filter, keep as-is
        resolvedFilters.push(filter);
      }
    }

    return resolvedFilters;
  }

  /**
   * Resolve a single nested FK filter by traversing the FK chain
   *
   * For a filter like `{ projectRole__project: 123 }`:
   * 1. Find the ForeignKey field "projectRole" and its related model
   * 2. Query the related model for records where "project" = 123
   * 3. Collect the IDs of matching related records
   * 4. Return a filter `{ projectRole__in: [matching_ids] }`
   *
   * @param modelClass - The model class for the query
   * @param filter - The nested filter to resolve
   * @returns Resolved filter or null if no matches
   */
  protected async resolveNestedForeignKeyFilter<T extends Model>(
    modelClass: new () => T,
    filter: ParsedFilter,
  ): Promise<ParsedFilter | null> {
    const { fkFieldName, remainingPath } = this.parseNestedLookup(filter.field);

    // Get the FK field and its related model
    const instance = new modelClass();
    const fields = instance.getFields();
    const fkField = fields[fkFieldName] as ForeignKey<Model>;

    if (!fkField) {
      throw new Error(
        `Field '${fkFieldName}' not found on model '${modelClass.name}'`,
      );
    }

    // Get the related model class
    let relatedModelClass = fkField.getRelatedModel();
    if (!relatedModelClass && typeof fkField.relatedModel === "string") {
      relatedModelClass = ModelRegistry.instance.get(fkField.relatedModel);
    }

    if (!relatedModelClass) {
      throw new Error(
        `Could not resolve related model for FK field '${fkFieldName}'`,
      );
    }

    // Resolve the concrete target column referenced by this FK (respecting
    // explicit `toField` and rejecting composite-PK targets without `toField`).
    const targetColumnName = fkField.resolveTargetField(
      relatedModelClass,
    ).columnName;

    // Determine if this is a simple lookup (e.g., "project") or deeper nesting
    const remainingParts = remainingPath.split("__").filter((p) => p);

    if (remainingParts.length === 1) {
      // Simple case: projectRole__project = 123
      // Query related model for records where `project` = 123
      // and collect their target column values
      const targetField = remainingParts[0];
      const matchingIds = await this.fetchMatchingForeignKeyIds(
        relatedModelClass,
        targetField,
        filter.lookup,
        filter.value,
        targetColumnName,
      );

      if (matchingIds.length === 0) {
        return null;
      }

      // Get the column name for the FK field (e.g., projectRole -> projectRole_id)
      const fkColumnName = fkField.getColumnName();

      return {
        field: fkColumnName,
        lookup: "in",
        value: matchingIds,
        negated: filter.negated,
      };
    } else {
      // Deeper nesting: projectRole__project__organisation = 123
      // Recursively resolve the next level
      const nestedFilter: ParsedFilter = {
        field: remainingPath,
        lookup: filter.lookup,
        value: filter.value,
        negated: false, // Handle negation at the top level
      };

      // Recursively resolve on the related model
      const resolvedNestedFilters = await this.resolveNestedFilters(
        relatedModelClass as new () => Model,
        [nestedFilter],
      );

      if (resolvedNestedFilters.length === 0) {
        return null;
      }

      // Now fetch target column values from the related model that match the resolved filter
      const matchingIds = await this.fetchIdsMatchingFilters(
        relatedModelClass,
        resolvedNestedFilters,
        targetColumnName,
      );

      if (matchingIds.length === 0) {
        return null;
      }

      // Get the column name for the FK field (e.g., projectRole -> projectRole_id)
      const fkColumnName = fkField.getColumnName();

      return {
        field: fkColumnName,
        lookup: "in",
        value: matchingIds,
        negated: filter.negated,
      };
    }
  }

  /**
   * Fetch referenced target column values from a related model where a field
   * matches a condition.
   *
   * @param modelClass - The related model class
   * @param targetField - The field to filter on (field name, not column name)
   * @param lookup - The lookup type
   * @param value - The value to match
   * @param targetColumn - Optional referenced target column name (defaults to PK column)
   * @returns Array of matching target column values
   */
  protected async fetchMatchingForeignKeyIds<T extends Model>(
    modelClass: new () => T,
    targetField: string,
    lookup: LookupType,
    value: unknown,
    targetColumn?: string,
  ): Promise<unknown[]> {
    const instance = new modelClass();
    const tableName = instance.getTableName();

    // Translate field name to column name (handles ForeignKey & custom dbColumn)
    const columnName = this.getColumnNameForField(instance, targetField);

    // Create a minimal query state for the related model
    const filter: ParsedFilter = {
      field: columnName,
      lookup,
      value,
      negated: false,
    };

    // Use the backend's own execute method with a simple filter
    const records = await this.executeSimpleFilter(tableName, [filter]);

    // Extract referenced target column values (defaults to primary key column)
    const valueCol = targetColumn ?? this.getPrimaryKeyColumn(instance);

    return records
      .map((r) => r[valueCol])
      .filter((v) => v !== null && v !== undefined);
  }

  /**
   * Get the column name for a field (handles ForeignKey and custom `dbColumn`)
   *
   * For concrete fields, this returns `field.getColumnName()` (e.g.,
   * `"project_id"` for ForeignKey `"project"` or `"period_key"` for a field
   * with `dbColumn: "period_key"`).
   *
   * @param instance - A model instance to get fields from
   * @param fieldName - The field name to translate
   * @returns The database column name
   */
  protected getColumnNameForField<T extends Model>(
    instance: T,
    fieldName: string,
  ): string {
    if (fieldName === "pk") {
      const pkFields = instance.getPrimaryKeyFields();
      if (pkFields.length === 1) {
        return pkFields[0].getColumnName();
      }
    }

    const fields = instance.getFields();
    const field = fields[fieldName];

    if (field && field.contributesToColumns()) {
      return field.getColumnName();
    }

    return fieldName;
  }

  /**
   * Fetch referenced target column values from a model that match a set of filters.
   *
   * @param modelClass - The model class
   * @param filters - Filters to apply
   * @param targetColumn - Optional referenced target column name (defaults to PK column)
   * @returns Array of matching target column values
   */
  protected async fetchIdsMatchingFilters<T extends Model>(
    modelClass: new () => T,
    filters: ParsedFilter[],
    targetColumn?: string,
  ): Promise<unknown[]> {
    const instance = new modelClass();
    const tableName = instance.getTableName();

    const records = await this.executeSimpleFilter(tableName, filters);

    const valueCol = targetColumn ?? this.getPrimaryKeyColumn(instance);

    return records
      .map((r) => r[valueCol])
      .filter((v) => v !== null && v !== undefined);
  }

  /**
   * Execute a simple filter query on a table
   *
   * This is an abstract method that NoSQL backends should implement
   * to support nested lookup resolution. It performs a basic filter
   * operation without the full QueryState machinery.
   *
   * @param tableName - The table/collection name
   * @param filters - Filters to apply
   * @returns Matching records
   */
  protected abstract executeSimpleFilter(
    tableName: string,
    filters: ParsedFilter[],
  ): Promise<Record<string, unknown>[]>;

  /**
   * Evaluate a lookup operation
   */
  protected evaluateLookup(
    fieldValue: unknown,
    lookup: string,
    compareValue: unknown,
  ): boolean {
    switch (lookup) {
      case "exact":
        return fieldValue === compareValue;

      case "iexact":
        return String(fieldValue).toLowerCase() ===
          String(compareValue).toLowerCase();

      case "contains":
        return String(fieldValue).includes(String(compareValue));

      case "icontains":
        return String(fieldValue).toLowerCase().includes(
          String(compareValue).toLowerCase(),
        );

      case "startswith":
        return String(fieldValue).startsWith(String(compareValue));

      case "istartswith":
        return String(fieldValue).toLowerCase().startsWith(
          String(compareValue).toLowerCase(),
        );

      case "endswith":
        return String(fieldValue).endsWith(String(compareValue));

      case "iendswith":
        return String(fieldValue).toLowerCase().endsWith(
          String(compareValue).toLowerCase(),
        );

      case "in":
        return (
          Array.isArray(compareValue) &&
          compareValue.some((v) => String(v) === String(fieldValue))
        );

      case "gt":
        return (fieldValue as number) > (compareValue as number);

      case "gte":
        return (fieldValue as number) >= (compareValue as number);

      case "lt":
        return (fieldValue as number) < (compareValue as number);

      case "lte":
        return (fieldValue as number) <= (compareValue as number);

      case "range": {
        const [min, max] = compareValue as [number, number];
        const val = fieldValue as number;
        return val >= min && val <= max;
      }

      case "isnull":
        return (fieldValue === null || fieldValue === undefined) ===
          compareValue;

      case "regex":
        return new RegExp(String(compareValue)).test(String(fieldValue));

      case "iregex":
        return new RegExp(String(compareValue), "i").test(String(fieldValue));

      case "year":
        return fieldValue instanceof Date &&
          fieldValue.getFullYear() === compareValue;

      case "month":
        return fieldValue instanceof Date &&
          fieldValue.getMonth() + 1 === compareValue;

      case "day":
        return fieldValue instanceof Date &&
          fieldValue.getDate() === compareValue;

      case "week": {
        if (!(fieldValue instanceof Date)) return false;
        const startOfYear = new Date(fieldValue.getFullYear(), 0, 1);
        const days = Math.floor(
          (fieldValue.getTime() - startOfYear.getTime()) /
            (24 * 60 * 60 * 1000),
        );
        const weekNumber = Math.ceil((days + startOfYear.getDay() + 1) / 7);
        return weekNumber === compareValue;
      }

      case "weekday":
        return fieldValue instanceof Date &&
          fieldValue.getDay() === compareValue;

      default:
        console.warn(`Unknown lookup type: ${lookup}`);
        return false;
    }
  }

  /**
   * Sort records by ordering specifications (optionally reversed)
   */
  protected sortRecords(
    records: Record<string, unknown>[],
    ordering: { field: string; direction: "ASC" | "DESC" }[],
    reversed = false,
  ): Record<string, unknown>[] {
    if (ordering.length === 0) {
      return reversed ? [...records].reverse() : records;
    }

    return [...records].sort((a, b) => {
      for (const { field, direction } of ordering) {
        const effectiveDirection = reversed
          ? (direction === "ASC" ? "DESC" : "ASC")
          : direction;
        const aValue = this.getNestedValue(a, field);
        const bValue = this.getNestedValue(b, field);

        let comparison = 0;

        if (aValue === bValue) {
          comparison = 0;
        } else if (aValue === null || aValue === undefined) {
          comparison = 1;
        } else if (bValue === null || bValue === undefined) {
          comparison = -1;
        } else if (typeof aValue === "string" && typeof bValue === "string") {
          comparison = aValue.localeCompare(bValue);
        } else if (aValue instanceof Date && bValue instanceof Date) {
          comparison = aValue.getTime() - bValue.getTime();
        } else {
          comparison = (aValue as number) - (bValue as number);
        }

        if (comparison !== 0) {
          return effectiveDirection === "DESC" ? -comparison : comparison;
        }
      }

      return 0;
    });
  }

  /**
   * Deduplicate records according to `distinctFields` (used by NoSQL backends).
   */
  protected applyDistinct(
    records: Record<string, unknown>[],
    distinctFields: string[],
  ): Record<string, unknown>[] {
    if (distinctFields.length === 0) {
      return records;
    }

    const seen = new Set<string>();
    const result: Record<string, unknown>[] = [];
    const allFields = distinctFields.length === 1 && distinctFields[0] === "*";

    for (const record of records) {
      const key = allFields
        ? JSON.stringify(record)
        : JSON.stringify(distinctFields.map((f) => record[f]));
      if (!seen.has(key)) {
        seen.add(key);
        result.push(record);
      }
    }

    return result;
  }

  /**
   * Apply limit and offset to records
   */
  protected applyLimitOffset(
    records: Record<string, unknown>[],
    limit: number | null,
    offset: number | null,
  ): Record<string, unknown>[] {
    let result = records;

    if (offset !== null && offset > 0) {
      result = result.slice(offset);
    }

    if (limit !== null && limit > 0) {
      result = result.slice(0, limit);
    }

    return result;
  }
}
