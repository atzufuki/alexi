/**
 * Cloudflare D1 Migration Schema Editor
 *
 * Re-exports {@link D1SchemaEditor} as `D1MigrationSchemaEditor` to match the
 * `@alexi/db-sqlite/schema` and `@alexi/db-postgres/schema` conventions.
 *
 * @module @alexi/cloudflare/d1/schema
 */

export {
  D1SchemaEditor,
  D1SchemaEditor as D1MigrationSchemaEditor,
} from "./schema_editor.ts";
export type { D1Database } from "./types.ts";
