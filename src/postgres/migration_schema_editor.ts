/**
 * PostgreSQL Migration Schema Editor
 *
 * Re-exports the unified {@link PostgresSchemaEditor} as
 * `PostgresMigrationSchemaEditor` for backwards compatibility.
 *
 * @module
 */

export {
  PostgresSchemaEditor,
  PostgresSchemaEditor as PostgresMigrationSchemaEditor,
} from "./schema_editor.ts";
export type { PostgresQueryable } from "./schema_editor.ts";
