/**
 * SQLite Backend Types
 *
 * Type definitions for the SQLite database backend.
 *
 * @module
 */

import type { DatabaseConfig } from "@alexi/core/db";

export {
  FIELD_TYPE_MAP,
  LOOKUP_OPERATORS,
} from "@alexi/core/db/dialects/sqlite";

/**
 * SQLite-specific configuration.
 *
 * SQLite is a file-based, zero-config SQL database ideal for local
 * development, CI, single-file deployments and embedded use cases.
 *
 * @example
 * ```ts
 * // File-based database
 * const backend = new SQLiteBackend({ path: "./data/app.db" });
 *
 * // In-memory database (useful for tests)
 * const backend = new SQLiteBackend({ path: ":memory:" });
 * ```
 */
export interface SQLiteConfig extends Omit<DatabaseConfig, "engine" | "name"> {
  /**
   * Backend engine identifier.
   *
   * Defaults to `"sqlite"` when omitted.
   *
   * @default "sqlite"
   */
  engine?: "sqlite";

  /**
   * Logical database name (defaults to the `path` value when omitted).
   */
  name?: string;

  /**
   * File system path to the SQLite database file.
   *
   * Use `":memory:"` for an in-memory database (data is lost on disconnect).
   * Defaults to `":memory:"` when not provided.
   *
   * @default ":memory:"
   */
  path?: string;

  /**
   * Enable verbose console logging of all SQL statements and parameters.
   *
   * @default false
   */
  debug?: boolean;
}
