/**
 * Migration Schema Editors
 *
 * Pure-TypeScript backend schema editors for migrations.
 * Native SQL driver schema editors live in `@alexi/db-postgres` and
 * `@alexi/db-sqlite`.
 *
 * @module @alexi/core/db/migrations/schema
 */

export { DenoKVMigrationSchemaEditor } from "./denokv.ts";
export {
  type IndexedDBDataTransform,
  IndexedDBSchemaEditor,
} from "./indexeddb.ts";
