/**
 * Migration Recorders
 *
 * Backend-specific implementations for tracking migrations and deprecations.
 *
 * @module @alexi/core/db/migrations/recorders
 */

// Interfaces
export type {
  DeprecationRecord,
  IDeprecationRecorder,
  IMigrationRecorder,
  MigrationRecord,
} from "./interfaces.ts";

// PostgreSQL implementations
export { PostgresMigrationRecorder } from "./postgres_migration.ts";
export { PostgresDeprecationRecorder } from "./postgres_deprecation.ts";

// SQLite implementations
export { SQLiteMigrationRecorder } from "./sqlite_migration.ts";
export { SQLiteDeprecationRecorder } from "./sqlite_deprecation.ts";

// DenoKV implementations
export { DenoKVMigrationRecorder } from "./denokv_migration.ts";
export { DenoKVDeprecationRecorder } from "./denokv_deprecation.ts";

// IndexedDB implementations
export { IndexedDBMigrationRecorder } from "./indexeddb_migration.ts";
export { IndexedDBDeprecationRecorder } from "./indexeddb_deprecation.ts";

// Factory functions
export {
  createDeprecationRecorder,
  createMigrationRecorder,
} from "./factory.ts";
