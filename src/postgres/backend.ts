/**
 * PostgreSQL Database Backend for Alexi ORM
 *
 * Provides full SQL database support using the npm:pg driver.
 * Supports connection pooling, transactions, and Deno Deploy's managed PostgreSQL.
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
  type SchemaEditor,
  type Transaction,
} from "@alexi/core/db";
import type { PostgresConfig } from "./types.ts";
import {
  fromPostgresValue,
  PostgresQueryBuilder,
  toPostgresValue,
} from "./query_builder.ts";
import { PostgresSchemaEditor } from "./schema_editor.ts";
import type { IBackendSchemaEditor } from "@alexi/core/db/migrations";

// Import pg driver
import pg from "npm:pg@8";
const Pool = pg.Pool;
type Pool = InstanceType<typeof pg.Pool>;
type PoolClient = Awaited<ReturnType<Pool["connect"]>>;

// ============================================================================
// PostgreSQL Transaction
// ============================================================================

/**
 * Transaction implementation for PostgreSQL
 */
class PostgresTransaction implements Transaction {
  private _client: PoolClient;
  private _active = true;

  constructor(client: PoolClient) {
    this._client = client;
  }

  get isActive(): boolean {
    return this._active;
  }

  get client(): PoolClient {
    return this._client;
  }

  async commit(): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }

    try {
      await this._client.query("COMMIT");
    } finally {
      this._active = false;
      this._client.release();
    }
  }

  async rollback(): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }

    try {
      await this._client.query("ROLLBACK");
    } finally {
      this._active = false;
      this._client.release();
    }
  }

  async savepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }
    const safeName = name.replaceAll('"', '""');
    await this._client.query(`SAVEPOINT "${safeName}"`);
  }

  async releaseSavepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }
    const safeName = name.replaceAll('"', '""');
    await this._client.query(`RELEASE SAVEPOINT "${safeName}"`);
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    if (!this._active) {
      throw new Error("Transaction is no longer active");
    }
    const safeName = name.replaceAll('"', '""');
    await this._client.query(`ROLLBACK TO SAVEPOINT "${safeName}"`);
    await this._client.query(`RELEASE SAVEPOINT "${safeName}"`);
  }
}

// ============================================================================
// PostgreSQL Backend
// ============================================================================

/**
 * PostgreSQL database backend
 *
 * Uses connection pooling via `npm:pg` for optimal performance.
 * Supports both connection strings and individual connection parameters.
 *
 * @experimental This backend is functional but not yet considered
 * production-ready. Use in production at your own risk. Feedback and
 * bug reports are welcome.
 *
 * @category Backends
 *
 * @example
 * ```ts
 * // Using connection string
 * const backend = new PostgresBackend({
 *   engine: 'postgres',
 *   name: 'mydb',
 *   connectionString: 'postgresql://user:pass@localhost:5432/mydb'
 * });
 *
 * // Using individual parameters
 * const backend = new PostgresBackend({
 *   engine: 'postgres',
 *   name: 'mydb',
 *   host: 'localhost',
 *   port: 5432,
 *   user: 'myuser',
 *   password: 'mypass'
 * });
 *
 * await backend.connect();
 *
 * // Use with models
 * const articles = await Article.objects.using(backend).all().fetch();
 * ```
 */
export class PostgresBackend extends DatabaseBackend {
  private _pool: Pool | null = null;
  private _schema: string;
  private _debug: boolean;
  private _testIsolation: "database" | "schema";

  constructor(config: PostgresConfig) {
    super({
      engine: "postgres",
      name: config.name,
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      options: {
        connectionString: config.connectionString,
        ssl: config.ssl,
        pool: config.pool,
        schema: config.schema,
        testIsolation: config.testIsolation,
      },
    });
    this._schema = config.schema ?? "public";
    this._debug = config.debug ?? false;
    this._testIsolation = config.testIsolation ?? "database";
  }

  /**
   * Get the connection pool
   */
  get pool(): Pool {
    if (!this._pool) {
      throw new Error("PostgreSQL backend is not connected");
    }
    return this._pool;
  }

  /**
   * Get the schema name
   */
  get schema(): string {
    return this._schema;
  }

  /**
   * Return the active context-bound transaction's `PoolClient` when inside an
   * `atomic()` block (via `AsyncLocalStorage` or explicit transaction binding),
   * or the connection `Pool` otherwise.
   */
  private _getQueryExecutor(
    explicitTransaction?: Transaction,
  ): Pool | PoolClient {
    const activeTx = this.resolveTransaction(explicitTransaction);
    if (activeTx && activeTx instanceof PostgresTransaction) {
      return activeTx.client;
    }
    return this._pool!;
  }

  // ============================================================================
  // Connection Management
  // ============================================================================

  async connect(): Promise<void> {
    if (this._connected) {
      return;
    }

    const config = this._config;
    const options = config.options as {
      connectionString?: string;
      ssl?: boolean | object;
      pool?: {
        min?: number;
        max?: number;
        idleTimeoutMillis?: number;
        connectionTimeoutMillis?: number;
      };
    };

    // Build pool configuration
    const poolConfig: Record<string, unknown> = {};

    // Use connection string if provided
    if (options?.connectionString) {
      poolConfig.connectionString = options.connectionString;
    } else {
      // Use individual parameters
      poolConfig.host = config.host ?? "localhost";
      poolConfig.port = config.port ?? 5432;
      poolConfig.user = config.user;
      poolConfig.password = config.password;
      poolConfig.database = config.name;
    }

    // SSL configuration
    if (options?.ssl !== undefined) {
      poolConfig.ssl = options.ssl;
    }

    // Pool settings
    if (options?.pool) {
      poolConfig.min = options.pool.min ?? 0;
      poolConfig.max = options.pool.max ?? 10;
      poolConfig.idleTimeoutMillis = options.pool.idleTimeoutMillis ?? 10000;
      poolConfig.connectionTimeoutMillis =
        options.pool.connectionTimeoutMillis ?? 0;
    }

    this._pool = new Pool(poolConfig);

    // Test connection
    const client = await this._pool.connect();
    try {
      // Set search path to specified schema
      await client.query(`SET search_path TO "${this._schema}"`);
    } finally {
      client.release();
    }

    this._connected = true;

    if (this._debug) {
      console.log(`[PostgresBackend] Connected to ${config.name}`);
    }
  }

  async disconnect(): Promise<void> {
    if (this._pool) {
      await this._pool.end();
      this._pool = null;
    }
    this._connected = false;

    if (this._debug) {
      console.log("[PostgresBackend] Disconnected");
    }
  }

  // ============================================================================
  // Test Isolation
  // ============================================================================

  /**
   * Create an isolated copy of this PostgreSQL database for `migrate --test`.
   *
   * The isolation strategy is controlled by the `testIsolation` config option:
   *
   * - `"database"` *(default)* — uses `CREATE DATABASE "<temp>" TEMPLATE
   *   "<original>"` to produce an identical copy.  Requires the `CREATEDB`
   *   privilege and zero active sessions on the source database at call time.
   *   This method temporarily disconnects the original backend, creates the
   *   copy via a maintenance connection to the `postgres` system database, then
   *   reconnects.
   *
   * - `"schema"` — creates a temporary schema inside the **same** database
   *   (`CREATE SCHEMA "test_<timestamp>"`).  Only requires normal
   *   table-creation privileges and works on managed environments such as
   *   Deno Deploy, Supabase, and Railway.  The returned backend shares the same
   *   connection pool but points at the new schema.
   *
   * @returns A new connected backend backed by the temporary database/schema.
   */
  override async copyForTest(): Promise<PostgresBackend> {
    if (this._testIsolation === "schema") {
      return this._copyForTestSchema();
    }
    return this._copyForTestDatabase();
  }

  /**
   * Schema-based test isolation: `CREATE SCHEMA "test_<timestamp>"`.
   *
   * Requires only normal table-creation privileges.  Works on all managed
   * PostgreSQL environments.
   */
  private async _copyForTestSchema(): Promise<PostgresBackend> {
    this.ensureConnected();

    const tempSchema = `test_${Date.now()}`;

    await this._pool!.query(`CREATE SCHEMA "${tempSchema}"`);

    if (this._debug) {
      console.log(
        `[PostgresBackend] Created test schema: ${tempSchema}`,
      );
    }

    const config = this._config;
    const options = config.options as {
      connectionString?: string;
      ssl?: boolean | object;
      pool?: Record<string, unknown>;
      testIsolation?: "database" | "schema";
    };

    const tempConfig: PostgresConfig = {
      engine: "postgres",
      name: config.name,
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      schema: tempSchema,
      debug: this._debug,
      testIsolation: "schema",
    };

    if (options?.connectionString) {
      tempConfig.connectionString = options.connectionString;
    }

    if (options?.ssl !== undefined) {
      tempConfig.ssl = options.ssl as PostgresConfig["ssl"];
    }

    const copy = new PostgresBackend(tempConfig);
    await copy.connect();
    (copy as PostgresBackend & { _tempSchemaName?: string })._tempSchemaName =
      tempSchema;
    return copy;
  }

  /**
   * Database-based test isolation: `CREATE DATABASE "<temp>" TEMPLATE "<original>"`.
   *
   * Requires the `CREATEDB` privilege.  Not available on most managed
   * PostgreSQL services — use `testIsolation: "schema"` in those environments.
   */
  private async _copyForTestDatabase(): Promise<PostgresBackend> {
    const config = this._config;
    const options = config.options as {
      connectionString?: string;
      ssl?: boolean | object;
    };

    const originalName = config.name;
    const tempName = `${originalName}_test_${Date.now()}`;

    // Build a maintenance pool config that connects to the 'postgres' system
    // database so we can issue CREATE DATABASE without being connected to the
    // template database.
    const maintenancePoolConfig: Record<string, unknown> = {
      database: "postgres",
    };

    if (options?.connectionString) {
      // Rewrite the database portion of the connection string to 'postgres'.
      const url = new URL(options.connectionString);
      url.pathname = "/postgres";
      maintenancePoolConfig.connectionString = url.toString();
    } else {
      maintenancePoolConfig.host = config.host ?? "localhost";
      maintenancePoolConfig.port = config.port ?? 5432;
      maintenancePoolConfig.user = config.user;
      maintenancePoolConfig.password = config.password;
    }

    if (options?.ssl !== undefined) {
      maintenancePoolConfig.ssl = options.ssl;
    }

    // Disconnect from the original database so it can be used as a template
    // (CREATE DATABASE ... TEMPLATE requires no other sessions on the source).
    await this.disconnect();

    const maintenancePool = new Pool(maintenancePoolConfig);
    try {
      const client = await maintenancePool.connect();
      try {
        await client.query(
          `CREATE DATABASE "${tempName}" TEMPLATE "${originalName}"`,
        );
      } finally {
        client.release();
      }
    } finally {
      await maintenancePool.end();
    }

    // Reconnect the original backend.
    await this.connect();

    if (this._debug) {
      console.log(
        `[PostgresBackend] Created test copy database: ${tempName}`,
      );
    }

    // Build config for the temp database — same connection params, different name.
    const tempConfig: PostgresConfig = {
      engine: "postgres",
      name: tempName,
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      schema: this._schema !== "public" ? this._schema : undefined,
      debug: this._debug,
    };

    if (options?.connectionString) {
      const url = new URL(options.connectionString);
      url.pathname = `/${tempName}`;
      tempConfig.connectionString = url.toString();
    }

    const copy = new PostgresBackend(tempConfig);
    await copy.connect();
    (copy as PostgresBackend & { _tempDbName?: string })._tempDbName = tempName;
    (copy as PostgresBackend & {
      _maintenancePoolConfig?: Record<string, unknown>;
    })._maintenancePoolConfig = maintenancePoolConfig;
    return copy;
  }

  /**
   * Destroy the temporary database or schema created by {@link copyForTest}.
   *
   * - For `"schema"` isolation: runs `DROP SCHEMA "<temp>" CASCADE`.
   * - For `"database"` isolation: disconnects and runs `DROP DATABASE "<temp>"`
   *   via a maintenance connection to the `postgres` system database.
   */
  override async destroyTestCopy(): Promise<void> {
    if (this._testIsolation === "schema") {
      return this._destroyTestCopySchema();
    }
    return this._destroyTestCopyDatabase();
  }

  private async _destroyTestCopySchema(): Promise<void> {
    const tempSchemaName =
      (this as PostgresBackend & { _tempSchemaName?: string })._tempSchemaName;

    if (tempSchemaName) {
      if (this._pool) {
        await this._pool.query(
          `DROP SCHEMA IF EXISTS "${tempSchemaName}" CASCADE`,
        );

        if (this._debug) {
          console.log(
            `[PostgresBackend] Dropped test schema: ${tempSchemaName}`,
          );
        }
      }
    }

    await this.disconnect();
  }

  private async _destroyTestCopyDatabase(): Promise<void> {
    const tempDbName =
      (this as PostgresBackend & { _tempDbName?: string })._tempDbName;
    const maintenancePoolConfig = (
      this as PostgresBackend & {
        _maintenancePoolConfig?: Record<string, unknown>;
      }
    )._maintenancePoolConfig;

    await this.disconnect();

    if (tempDbName && maintenancePoolConfig) {
      const maintenancePool = new Pool(maintenancePoolConfig);
      try {
        const client = await maintenancePool.connect();
        try {
          await client.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
        } finally {
          client.release();
        }
      } finally {
        await maintenancePool.end();
      }

      if (this._debug) {
        console.log(
          `[PostgresBackend] Dropped test copy database: ${tempDbName}`,
        );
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

    const builder = new PostgresQueryBuilder(state, this._schema);
    const compiled = builder.buildSelect();

    if (this._debug) {
      console.log("[PostgresBackend] Execute:", compiled.sql, compiled.params);
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    const selectRelatedModels = builder.getSelectRelatedModels();
    const annotationAliases = new Set(Object.keys(state.annotations));
    return result.rows.map((row: Record<string, unknown>) =>
      this.processRow(row, state.model, selectRelatedModels, annotationAliases)
    );
  }

  async executeRaw<R = unknown>(
    query: string,
    params?: unknown[],
  ): Promise<R[]> {
    this.ensureConnected();

    if (this._debug) {
      console.log("[PostgresBackend] ExecuteRaw:", query, params);
    }

    const result = await this._getQueryExecutor().query(query, params ?? []);
    return result.rows as R[];
  }

  /**
   * Process a database row, converting types as needed
   */
  private processRow<T extends Model>(
    row: Record<string, unknown>,
    model: new () => T,
    selectRelatedModels?: Map<string, new () => Model>,
    annotationAliases?: Set<string>,
  ): Record<string, unknown> {
    const instance = new model();
    const fields = instance.getFields();
    const colToFieldType = new Map<string, string>();
    for (const [key, field] of Object.entries(fields)) {
      const fType = field?.constructor?.name;
      if (fType) {
        colToFieldType.set(key, fType);
        colToFieldType.set(field.getColumnName(), fType);
      }
    }

    const processed: Record<string, unknown> = {};
    const relatedData: Record<string, Record<string, unknown>> = {};
    const relatedFieldTypes = new Map<string, Map<string, string>>();

    for (const [key, value] of Object.entries(row)) {
      if (key.startsWith("___sr___")) {
        const rest = key.slice("___sr___".length);
        const sepIdx = rest.indexOf("___col___");
        if (sepIdx !== -1) {
          const path = rest.slice(0, sepIdx);
          const col = rest.slice(sepIdx + "___col___".length);
          let typeMap = relatedFieldTypes.get(path);
          if (!typeMap) {
            typeMap = new Map();
            const relModel = selectRelatedModels?.get(path);
            if (relModel) {
              const relInst = new relModel();
              for (const [rk, rf] of Object.entries(relInst.getFields())) {
                const rt = rf?.constructor?.name;
                if (rt) {
                  typeMap.set(rk, rt);
                  typeMap.set(rf.getColumnName(), rt);
                }
              }
            }
            relatedFieldTypes.set(path, typeMap);
          }
          if (!relatedData[path]) relatedData[path] = {};
          relatedData[path][col] = fromPostgresValue(value, typeMap.get(col));
          continue;
        }
      }

      if (annotationAliases?.has(key) && typeof value === "string") {
        const num = Number(value);
        processed[key] = Number.isNaN(num) ? value : num;
        continue;
      }

      processed[key] = fromPostgresValue(value, colToFieldType.get(key));
    }

    if (Object.keys(relatedData).length > 0) {
      processed.__selectRelated = relatedData;
    }

    return processed;
  }

  // ============================================================================
  // CRUD Operations
  // ============================================================================

  async insert<T extends Model>(
    instance: T,
  ): Promise<Record<string, unknown>> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const data = this.prepareData(instance.toDB());

    if (isComposite) {
      if (pkCols.some((col) => data[col] === null || data[col] === undefined)) {
        throw new Error(
          `Cannot insert '${instance.constructor.name}': all composite primary key columns (${
            pkCols.join(", ")
          }) must be non-null.`,
        );
      }
    } else {
      // Remove null PK to let PostgreSQL generate it
      const pkCol = pkCols[0];
      if (data[pkCol] === null || data[pkCol] === undefined) {
        delete data[pkCol];
      }
    }

    const compiled = PostgresQueryBuilder.buildInsert(
      tableName,
      data,
      this._schema,
    );

    if (this._debug) {
      console.log("[PostgresBackend] Insert:", compiled.sql, compiled.params);
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    return result.rows[0];
  }

  async update<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const data = this.prepareData(instance.toDB());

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

    const compiled = PostgresQueryBuilder.buildUpdate(
      tableName,
      id,
      data,
      this._schema,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log("[PostgresBackend] Update:", compiled.sql, compiled.params);
    }

    await this._getQueryExecutor().query(compiled.sql!, compiled.params);
  }

  async partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
  ): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const pkColSet = new Set(pkCols);
    const fullData = this.prepareData(instance.toDB());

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

    // Keep only the requested fields, mapping model field names to column names
    // (e.g. ForeignKey "author" -> "author_id").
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

    const compiled = PostgresQueryBuilder.buildUpdate(
      tableName,
      id,
      data,
      this._schema,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log(
        "[PostgresBackend] PartialUpdate:",
        compiled.sql,
        compiled.params,
      );
    }

    await this._getQueryExecutor().query(compiled.sql!, compiled.params);
  }

  async delete<T extends Model>(instance: T): Promise<void> {
    this.ensureConnected();

    const tableName = instance.getTableName();
    const pkCols = this.getPrimaryKeyColumns(instance);
    const isComposite = pkCols.length > 1;
    const id = instance.pk;

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const preparedId = isComposite && Array.isArray(id)
      ? id.map((v) => toPostgresValue(v))
      : toPostgresValue(id);

    const compiled = PostgresQueryBuilder.buildDelete(
      tableName,
      preparedId,
      this._schema,
      isComposite ? pkCols : pkCols[0],
    );

    if (this._debug) {
      console.log("[PostgresBackend] Delete:", compiled.sql, compiled.params);
    }

    await this._getQueryExecutor().query(compiled.sql!, compiled.params);
  }

  async deleteById(tableName: string, id: unknown): Promise<void> {
    this.ensureConnected();

    if (id === null || id === undefined) {
      throw new Error("Cannot delete a record without an ID");
    }

    const compiled = PostgresQueryBuilder.buildDelete(
      tableName,
      id,
      this._schema,
    );

    if (this._debug) {
      console.log(
        "[PostgresBackend] DeleteById:",
        compiled.sql,
        compiled.params,
      );
    }

    await this._getQueryExecutor().query(compiled.sql!, compiled.params);
  }

  /**
   * Prepare data for insertion/update
   */
  private prepareData(data: Record<string, unknown>): Record<string, unknown> {
    const prepared: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      prepared[key] = toPostgresValue(value);
    }
    return prepared;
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

    return await this.atomic(async (tx) => {
      const executor = this._getQueryExecutor(tx);
      const results: Record<string, unknown>[] = [];

      for (const instance of instances) {
        const tableName = instance.getTableName();
        const pkCols = this.getPrimaryKeyColumns(instance);
        const isComposite = pkCols.length > 1;
        const data = this.prepareData(instance.toDB());

        if (isComposite) {
          if (
            pkCols.some((col) => data[col] === null || data[col] === undefined)
          ) {
            throw new Error(
              `Cannot bulkInsert '${instance.constructor.name}': all composite primary key columns (${
                pkCols.join(", ")
              }) must be non-null.`,
            );
          }
        } else {
          const pkCol = pkCols[0];
          if (data[pkCol] === null || data[pkCol] === undefined) {
            delete data[pkCol];
          }
        }

        const compiled = PostgresQueryBuilder.buildInsert(
          tableName,
          data,
          this._schema,
        );
        const result = await executor.query(compiled.sql!, compiled.params);
        results.push(result.rows[0]);
      }

      return results;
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

    return await this.atomic(async (tx) => {
      const executor = this._getQueryExecutor(tx);
      let count = 0;

      for (const instance of instances) {
        const tableName = instance.getTableName();
        const pkCols = this.getPrimaryKeyColumns(instance);
        const isComposite = pkCols.length > 1;
        const pkColSet = new Set(pkCols);
        const fullData = this.prepareData(instance.toDB());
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

          const compiled = PostgresQueryBuilder.buildUpdate(
            tableName,
            id,
            updateData,
            this._schema,
            isComposite ? pkCols : pkCols[0],
          );
          await executor.query(compiled.sql!, compiled.params);
          count++;
        }
      }

      return count;
    });
  }

  async updateMany<T extends Model>(
    state: QueryState<T>,
    values: Record<string, unknown>,
  ): Promise<number> {
    this.ensureConnected();

    const preparedValues = this.prepareData(values);
    const builder = new PostgresQueryBuilder(state, this._schema);
    const compiled = builder.buildUpdateMany(preparedValues);

    if (this._debug) {
      console.log(
        "[PostgresBackend] UpdateMany:",
        compiled.sql,
        compiled.params,
      );
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    return result.rowCount ?? 0;
  }

  async deleteMany<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const builder = new PostgresQueryBuilder(state, this._schema);
    const compiled = builder.buildDeleteMany();

    if (this._debug) {
      console.log(
        "[PostgresBackend] DeleteMany:",
        compiled.sql,
        compiled.params,
      );
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    return result.rowCount ?? 0;
  }

  // ============================================================================
  // Aggregation
  // ============================================================================

  async count<T extends Model>(state: QueryState<T>): Promise<number> {
    this.ensureConnected();

    const builder = new PostgresQueryBuilder(state, this._schema);
    const compiled = builder.buildCount();

    if (this._debug) {
      console.log("[PostgresBackend] Count:", compiled.sql, compiled.params);
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    return parseInt(result.rows[0].count, 10);
  }

  async aggregate<T extends Model>(
    state: QueryState<T>,
    aggregations: Aggregations,
  ): Promise<Record<string, number>> {
    this.ensureConnected();

    const builder = new PostgresQueryBuilder(state, this._schema);
    const compiled = builder.buildAggregate(aggregations);

    if (this._debug) {
      console.log(
        "[PostgresBackend] Aggregate:",
        compiled.sql,
        compiled.params,
      );
    }

    const result = await this._getQueryExecutor().query(
      compiled.sql!,
      compiled.params,
    );
    const row = result.rows[0] ?? {};

    // Convert all values to numbers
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

  /** PostgreSQL supports transactional DDL inside `BEGIN` / `COMMIT` / `ROLLBACK`. */
  override get supportsTransactionalDDL(): boolean {
    return true;
  }

  async beginTransaction(): Promise<Transaction> {
    this.ensureConnected();

    const client = await this._pool!.connect();
    await client.query(`SET search_path TO "${this._schema}"`);
    await client.query("BEGIN");

    return new PostgresTransaction(client);
  }

  // ============================================================================
  // Schema Operations
  // ============================================================================

  getSchemaEditor(
    options?: { dryRun?: boolean },
  ): PostgresSchemaEditor {
    this.ensureConnected();
    // Route schema editor queries through _getQueryExecutor() so DDL inside
    // atomic() blocks executes on the active transaction's PoolClient.
    const queryable = {
      query: (sql: string, params?: unknown[]) =>
        this._getQueryExecutor().query(sql, params),
    };
    return new PostgresSchemaEditor(queryable, {
      schema: this._schema,
      dryRun: options?.dryRun,
    });
  }

  /**
   * Get the unified {@link PostgresSchemaEditor} as an {@link IBackendSchemaEditor}.
   */
  getMigrationSchemaEditor(
    options?: { dryRun?: boolean },
  ): IBackendSchemaEditor {
    return this.getSchemaEditor(options);
  }

  async tableExists(tableName: string): Promise<boolean> {
    this.ensureConnected();

    const result = await this._getQueryExecutor().query(
      `SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = $1 AND table_name = $2
      )`,
      [this._schema, tableName],
    );

    return result.rows[0]?.exists === true;
  }

  // ============================================================================
  // Flush
  // ============================================================================

  /**
   * Delete all rows from every user table in the configured schema.
   *
   * Truncates all tables (except `_migrations`) using
   * `TRUNCATE … RESTART IDENTITY CASCADE` so that auto-increment sequences
   * are reset and FK constraints are respected.
   *
   * @returns The number of tables truncated.
   */
  async flush(): Promise<number> {
    this.ensureConnected();

    const result = await this._pool!.query(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = $1
          AND table_type = 'BASE TABLE'`,
      [this._schema],
    );

    const tables: string[] = result.rows.map(
      (r: Record<string, string>) => r.table_name,
    );

    if (tables.length === 0) {
      return 0;
    }

    const quoted = tables
      .map((t) => `"${this._schema}"."${t}"`)
      .join(", ");

    await this._pool!.query(
      `TRUNCATE ${quoted} RESTART IDENTITY CASCADE`,
    );

    return tables.length;
  }

  // ============================================================================
  // Query Compilation
  // ============================================================================

  compile<T extends Model>(state: QueryState<T>): CompiledQuery {
    const builder = new PostgresQueryBuilder(state, this._schema);
    return builder.buildSelect();
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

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
    const whereClause = entries
      .map((e, i) => `"${e.column}" = $${i + 1}`)
      .join(" AND ");
    const params = entries.map((e) => toPostgresValue(e.value));

    const result = await this._getQueryExecutor().query(
      `SELECT * FROM "${this._schema}"."${tableName}" WHERE ${whereClause}`,
      params,
    );

    if (result.rows.length === 0) {
      return null;
    }

    return this.processRow(result.rows[0], model);
  }

  /**
   * Check if a record exists by ID
   */
  async existsById<T extends Model>(
    model: new () => T,
    id: unknown,
  ): Promise<boolean> {
    this.ensureConnected();

    const instance = new model();
    const tableName = instance.getTableName();
    const entries = this.resolvePrimaryKeyEntries(instance, id);
    const whereClause = entries
      .map((e, i) => `"${e.column}" = $${i + 1}`)
      .join(" AND ");
    const params = entries.map((e) => toPostgresValue(e.value));

    const result = await this._getQueryExecutor().query(
      `SELECT EXISTS (SELECT 1 FROM "${this._schema}"."${tableName}" WHERE ${whereClause})`,
      params,
    );

    return result.rows[0]?.exists === true;
  }

  /**
   * Execute a simple filter query on a table
   * Used by nested lookup resolution to query related tables.
   */
  protected async executeSimpleFilter(
    tableName: string,
    filters: ParsedFilter[],
  ): Promise<Record<string, unknown>[]> {
    this.ensureConnected();

    // Build a simple WHERE clause
    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    for (const filter of filters) {
      if (filter.lookup === "exact") {
        if (filter.value === null) {
          conditions.push(`"${filter.field}" IS NULL`);
        } else {
          conditions.push(`"${filter.field}" = $${paramIndex++}`);
          params.push(filter.value);
        }
      } else if (filter.lookup === "in") {
        conditions.push(`"${filter.field}" = ANY($${paramIndex++})`);
        params.push(filter.value);
      }
      // Add more lookups as needed
    }

    let sql = `SELECT * FROM "${this._schema}"."${tableName}"`;
    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    const result = await this._getQueryExecutor().query(sql, params);
    return result.rows;
  }
}
