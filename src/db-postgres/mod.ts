/**
 * PostgreSQL Backend package for Alexi ORM (`@alexi/db-postgres`).
 *
 * Provides the PostgreSQL database backend, query builder, schema editor,
 * and migration schema editor powered by `npm:pg`.
 *
 * @module @alexi/db-postgres
 */

export { PostgresBackend } from "./backend.ts";
export type { PostgresConfig } from "./types.ts";
export { PostgresSchemaEditor } from "./schema_editor.ts";
export { PostgresMigrationSchemaEditor } from "./migration_schema_editor.ts";
export {
  escapeLikePattern,
  fromPostgresValue,
  PostgresQueryBuilder,
  toPostgresValue,
} from "./query_builder.ts";
export { FIELD_TYPE_MAP, LOOKUP_OPERATORS, PG_TYPES } from "./types.ts";
