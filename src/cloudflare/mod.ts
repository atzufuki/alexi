/**
 * Cloudflare Workers Adapter Package for Alexi (`@alexi/cloudflare`)
 *
 * Pure-TypeScript, zero-FFI platform adapters for Cloudflare Workers bindings,
 * starting with the Cloudflare D1 ORM backend (`@alexi/cloudflare/d1`).
 *
 * @example
 * ```ts
 * import { D1Backend } from "@alexi/cloudflare/d1";
 * import { setBackend } from "@alexi/core/db";
 *
 * export default {
 *   async fetch(request: Request, env: { DB: D1Database }) {
 *     setBackend(new D1Backend({ database: env.DB }));
 *     // Query Alexi models...
 *   },
 * };
 * ```
 *
 * @module @alexi/cloudflare
 */

export {
  D1Backend,
  D1MigrationSchemaEditor,
  D1SchemaEditor,
  D1TransactionError,
  FIELD_TYPE_MAP,
  fromSQLiteValue,
  LOOKUP_OPERATORS,
  SQLiteQueryBuilder,
  toSQLiteValue,
} from "./d1/mod.ts";
export type {
  D1BatchStatement,
  D1Config,
  D1Database,
  D1ExecResult,
  D1Meta,
  D1PreparedStatement,
  D1Response,
  D1Result,
} from "./d1/mod.ts";
