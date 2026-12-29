/**
 * Cloudflare D1 ORM Backend & Schema Editor (`@alexi/cloudflare/d1`)
 *
 * Pure-TypeScript, zero-FFI Cloudflare D1 database backend and asynchronous
 * migration schema editor for Alexi ORM.
 *
 * @example
 * ```ts
 * import { D1Backend } from "@alexi/cloudflare/d1";
 * import { setBackend } from "@alexi/core/db";
 *
 * export default {
 *   async fetch(request: Request, env: { DB: D1Database }) {
 *     setBackend(new D1Backend({ database: env.DB }));
 *     // Query models via Model.objects...
 *   },
 * };
 * ```
 *
 * @module @alexi/cloudflare/d1
 */

export { D1Backend } from "./backend.ts";
export { D1SchemaEditor } from "./schema_editor.ts";
export { D1MigrationSchemaEditor } from "./migration_schema_editor.ts";
export {
  D1TransactionError,
  FIELD_TYPE_MAP,
  LOOKUP_OPERATORS,
} from "./types.ts";
export type {
  D1BatchStatement,
  D1Config,
  D1Database,
  D1ExecResult,
  D1Meta,
  D1PreparedStatement,
  D1Response,
  D1Result,
} from "./types.ts";
export {
  fromSQLiteValue,
  SQLiteQueryBuilder,
  toSQLiteValue,
} from "@alexi/core/db/dialects/sqlite";
