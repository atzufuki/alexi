/**
 * Async Cloudflare D1 Schema Editor
 *
 * Implements both `SchemaEditor` and `IBackendSchemaEditor` over Cloudflare
 * Workers' asynchronous `D1Database` binding by extending the shared
 * pure-TypeScript {@link BaseSQLiteSchemaEditor} in
 * `@alexi/core/db/dialects/sqlite`.
 *
 * Multi-statement operations such as `createTable()` (table + indexes + M2M
 * through tables) are executed atomically via `db.batch([...])` when running
 * live, and recorded without executing when `{ dryRun: true }` is passed.
 *
 * @module
 */

import { BaseSQLiteSchemaEditor } from "@alexi/core/db/dialects/sqlite";
import type { SQLStatement } from "@alexi/core/db/migrations";
import type { D1Database, D1PreparedStatement } from "./types.ts";

// ============================================================================
// D1SchemaEditor
// ============================================================================

/**
 * Async schema editor for Cloudflare D1.
 *
 * Implements both `SchemaEditor` and `IBackendSchemaEditor`.
 * Pass `{ dryRun: true }` to collect generated SQL statements without
 * executing them against D1.
 *
 * @category Backends
 */
export class D1SchemaEditor extends BaseSQLiteSchemaEditor {
  private _db: D1Database;

  /**
   * @param db - Cloudflare D1 database binding (`env.DB`).
   * @param options - Optional configuration (`dryRun`).
   */
  constructor(db: D1Database, options?: { dryRun?: boolean }) {
    super(options);
    this._db = db;
  }

  private _prepare(sql: string, params?: unknown[]): D1PreparedStatement {
    const stmt = this._db.prepare(sql);
    if (params && params.length > 0) {
      return stmt.bind(...params);
    }
    return stmt;
  }

  /** Execute a single DDL/DML statement asynchronously against D1. */
  protected override async runDDL(
    sql: string,
    params?: unknown[],
  ): Promise<void> {
    const result = await this._prepare(sql, params).run();
    if (result.success === false) {
      throw new Error(
        result.error ?? `D1 DDL statement failed: ${sql.substring(0, 80)}`,
      );
    }
  }

  /**
   * Execute a group of related DDL statements (e.g. table + indexes + M2M
   * through tables) atomically via `db.batch([...])` when more than one
   * statement is emitted.
   */
  protected override async executeStatements(
    statements: SQLStatement[],
  ): Promise<void> {
    for (const stmt of statements) {
      this._statements.push({
        sql: stmt.sql,
        ...(stmt.params && stmt.params.length > 0
          ? { params: stmt.params }
          : {}),
        description: stmt.description ?? stmt.sql.substring(0, 80),
      });
    }

    if (this._dryRun || statements.length === 0) {
      return;
    }

    if (statements.length === 1) {
      await this.runDDL(statements[0].sql, statements[0].params);
      return;
    }

    const prepared = statements.map((s) => this._prepare(s.sql, s.params));
    const results = await this._db.batch(prepared);
    for (const res of results) {
      if (res.success === false) {
        throw new Error(
          res.error ?? "D1 DDL batch execution failed",
        );
      }
    }
  }

  /** Execute a read-only SQL query asynchronously against D1. */
  protected override async queryRows<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]> {
    const result = await this._prepare(sql, params).all<T>();
    if (result.success === false) {
      throw new Error(
        result.error ?? `D1 schema query failed: ${sql.substring(0, 80)}`,
      );
    }
    return result.results ?? [];
  }

  /**
   * Cloudflare D1 enforces foreign keys across every `db.batch()` execution
   * (implicit transaction) and does not persist `PRAGMA foreign_keys = OFF`
   * across DDL statements. Table rebuilds must therefore guard against
   * destructive `ON DELETE CASCADE` / `SET NULL` / `SET DEFAULT` child FKs
   * before issuing `DROP TABLE`.
   */
  protected override _canDisableForeignKeys(): boolean {
    return false;
  }

  /**
   * Get all user table names in the D1 database, excluding Cloudflare D1's
   * internal `_cf_*` metadata tables.
   */
  override async getTables(): Promise<string[]> {
    const rows = await this.queryRows<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' ORDER BY name`,
    );
    return rows.map((r) => r.name);
  }
}
