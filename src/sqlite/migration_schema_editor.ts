/**
 * SQLite Migration Schema Editor
 *
 * Re-exports the unified {@link SQLiteSchemaEditor} as
 * `SQLiteMigrationSchemaEditor` for backwards compatibility.
 *
 * @module
 */

export {
  SQLiteSchemaEditor,
  SQLiteSchemaEditor as SQLiteMigrationSchemaEditor,
} from "./schema_editor.ts";
export type { SQLiteDB } from "./schema_editor.ts";
