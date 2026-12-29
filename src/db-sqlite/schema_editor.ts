/**
 * Unified SQLite Schema Editor
 *
 * Single schema editor implementation for native SQLite (`@db/sqlite`),
 * backed by the shared pure-TypeScript {@link BaseSQLiteSchemaEditor} in
 * `@alexi/core/db/dialects/sqlite`.
 *
 * @module
 */

import { BaseSQLiteSchemaEditor } from "@alexi/core/db/dialects/sqlite";

// ============================================================================
// SQLite DB handle contract
// ============================================================================

/**
 * Minimal synchronous DB interface used by {@link SQLiteSchemaEditor}.
 */
export interface SQLiteDB {
  /** Execute a SQL string with no result expectation. */
  exec(sql: string, ...params: unknown[]): void;
  /** Prepare a statement and return an object with an `all()` method. */
  prepare<T = Record<string, unknown>>(
    sql: string,
  ): { all(...params: unknown[]): T[] };
}

// ============================================================================
// Unified SQLiteSchemaEditor
// ============================================================================

/**
 * Unified schema editor for native SQLite.
 *
 * Implements both `SchemaEditor` and `IBackendSchemaEditor`.
 * Pass `{ dryRun: true }` to collect generated SQL statements without
 * executing them against the database.
 *
 * @category Backends
 */
export class SQLiteSchemaEditor extends BaseSQLiteSchemaEditor {
  private _db: SQLiteDB;

  /**
   * @param db - An open SQLite database handle.
   * @param options - Optional configuration (`dryRun`).
   */
  constructor(db: SQLiteDB, options?: { dryRun?: boolean }) {
    super(options);
    this._db = db;
  }

  /** Execute a DDL/DML statement synchronously against `@db/sqlite`. */
  protected override async runDDL(
    sql: string,
    params?: unknown[],
  ): Promise<void> {
    if (params && params.length > 0) {
      this._db.exec(sql, params);
    } else {
      this._db.exec(sql);
    }
    await Promise.resolve();
  }

  /** Execute a read-only SQL query synchronously against `@db/sqlite`. */
  protected override async queryRows<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]> {
    const rows = this._db.prepare<T>(sql).all(...(params ?? []));
    await Promise.resolve();
    return rows;
  }
}
