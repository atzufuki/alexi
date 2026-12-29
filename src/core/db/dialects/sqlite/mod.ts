/**
 * Pure-TypeScript SQLite Dialect Utilities (`@alexi/core/db/dialects/sqlite`)
 *
 * Provides the SQLite query builder, value converters, type/operator maps, and
 * abstract DDL schema editor shared by native SQLite (`@alexi/db-sqlite`) and
 * Cloudflare D1 (`@alexi/cloudflare/d1`) with zero FFI or runtime-specific
 * dependencies.
 *
 * @module @alexi/core/db/dialects/sqlite
 */

export { FIELD_TYPE_MAP, LOOKUP_OPERATORS } from "./types.ts";
export {
  fromSQLiteValue,
  prepareSQLiteData,
  processSQLiteRow,
  SQLiteQueryBuilder,
  toSQLiteValue,
} from "./query_builder.ts";
export {
  BaseSQLiteSchemaEditor,
  type SQLiteColumnInfo,
} from "./schema_editor.ts";
