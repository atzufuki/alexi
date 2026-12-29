/**
 * Migration Schema Editors
 *
 * Pure-TypeScript backend schema editors for migrations.
 * Native SQL driver schema editors live in `@alexi/postgres` and
 * `@alexi/sqlite`.
 *
 * @module @alexi/core/db/migrations/schema
 */

export { DenoKVMigrationSchemaEditor } from "./denokv.ts";
export {
  type IndexedDBDataTransform,
  IndexedDBSchemaEditor,
} from "./indexeddb.ts";
