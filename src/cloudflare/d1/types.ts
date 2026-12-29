/**
 * Cloudflare D1 Structural Types & Configuration
 *
 * Minimal structural TypeScript interfaces matching Cloudflare Workers'
 * `D1Database` binding API (`@cloudflare/workers-types`) without adding a hard
 * runtime or npm dependency on `@cloudflare/workers-types`.
 *
 * @module
 */

import type { DatabaseConfig } from "@alexi/core/db";

export {
  FIELD_TYPE_MAP,
  LOOKUP_OPERATORS,
} from "@alexi/core/db/dialects/sqlite";

// ============================================================================
// Cloudflare D1 Structural Interfaces
// ============================================================================

/**
 * Execution metadata returned by Cloudflare D1 queries.
 */
export interface D1Meta {
  /** Query duration in milliseconds. */
  duration?: number;
  /** Database size after execution in bytes. */
  size_after?: number;
  /** Number of rows read. */
  rows_read?: number;
  /** Number of rows written. */
  rows_written?: number;
  /** Last inserted SQLite rowid, if applicable. */
  last_row_id?: number;
  /** Whether the statement mutated the database. */
  changed_db?: boolean;
  /** Number of rows changed by an `INSERT`, `UPDATE`, or `DELETE`. */
  changes?: number;
  /** Region / primary routing telemetry. */
  served_by?: string;
  served_by_region?: string;
  served_by_primary?: boolean;
  timings?: {
    sql_duration_ms?: number;
  };
}

/**
 * Base response returned by `D1PreparedStatement.run()`.
 */
export interface D1Response {
  /** Whether the query succeeded. */
  success: boolean;
  /** Error message when `success` is `false`. */
  error?: string;
  /** Execution metadata. */
  meta: D1Meta;
}

/**
 * Result returned by `D1PreparedStatement.all()` and `D1Database.batch()`.
 */
export interface D1Result<T = Record<string, unknown>> extends D1Response {
  /** Returned rows (empty array for statements without result rows). */
  results: T[];
}

/**
 * Result returned by `D1Database.exec()`.
 */
export interface D1ExecResult {
  /** Number of statements executed. */
  count: number;
  /** Total execution duration in milliseconds. */
  duration: number;
}

/**
 * Structural interface matching Cloudflare Workers' `D1PreparedStatement`.
 */
export interface D1PreparedStatement {
  /** Bind positional `?` parameters and return a new prepared statement. */
  bind(...values: unknown[]): D1PreparedStatement;
  /** Return the first row's named column value, or `null` if no row matched. */
  first<T = unknown>(colName: string): Promise<T | null>;
  /** Return the first matching row, or `null` if no row matched. */
  first<T = Record<string, unknown>>(): Promise<T | null>;
  /** Execute the statement without returning rows (or with metadata). */
  run(): Promise<D1Response>;
  /** Execute the statement and return all matching rows with metadata. */
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

/**
 * Structural interface matching Cloudflare Workers' `D1Database` binding
 * (e.g. `env.DB`).
 */
export interface D1Database {
  /** Prepare a SQL statement with optional `?` placeholders. */
  prepare(query: string): D1PreparedStatement;
  /**
   * Execute multiple prepared statements sequentially inside a single atomic
   * SQLite transaction. If any statement fails, the entire batch rolls back.
   */
  batch<T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]>;
  /** Execute one or more raw SQL statements directly (no parameter binding). */
  exec(query: string): Promise<D1ExecResult>;
  /** Optional raw database export (present on older Workers runtimes). */
  dump?(): Promise<ArrayBuffer>;
}

/**
 * Statement input accepted by {@link D1Backend.batch}.
 */
export type D1BatchStatement =
  | string
  | { sql: string; params?: unknown[] }
  | D1PreparedStatement;

// ============================================================================
// Configuration & Errors
// ============================================================================

/**
 * Configuration for {@link D1Backend}.
 *
 * @example
 * ```ts
 * import { D1Backend } from "@alexi/cloudflare/d1";
 *
 * export default {
 *   async fetch(request: Request, env: { DB: D1Database }) {
 *     const backend = new D1Backend({ database: env.DB });
 *     // ...
 *   },
 * };
 * ```
 */
export interface D1Config extends Omit<DatabaseConfig, "engine" | "name"> {
  /**
   * Backend engine identifier.
   *
   * Defaults to `"d1"` when omitted.
   *
   * @default "d1"
   */
  engine?: "d1";

  /**
   * Logical database name (defaults to `"d1"` when omitted).
   *
   * @default "d1"
   */
  name?: string;

  /**
   * Cloudflare Workers D1 database binding (e.g. `env.DB`).
   */
  database: D1Database;

  /**
   * Enable verbose console logging of all SQL statements and parameters.
   *
   * @default false
   */
  debug?: boolean;
}

/**
 * Raised when an operation incompatible with Cloudflare D1's batch-only
 * transaction model is attempted inside an `atomic()` block (for example,
 * executing an interactive read or inserting an auto-increment primary key
 * whose generated ID would be required before `db.batch()` commits).
 */
export class D1TransactionError extends Error {
  /** Create a new {@link D1TransactionError}. */
  constructor(message: string) {
    super(message);
    this.name = "D1TransactionError";
  }
}
