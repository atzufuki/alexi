/**
 * Migration Schema Editor
 *
 * Provides schema modification operations for migrations with support for
 * the deprecation model (never delete data, rename to _deprecated_*).
 *
 * @module
 */

import type { Model } from "../models/model.ts";
import type { Field } from "../fields/field.ts";
import { CompositePrimaryKey } from "../fields/composite_pk.ts";

// Use unknown for generic field type in migration context
// deno-lint-ignore no-explicit-any
type AnyField = Field<any>;
import type { DatabaseBackend } from "../backends/backend.ts";

// ============================================================================
// Operation Log Types
// ============================================================================

/**
 * Represents a single schema operation recorded during `forwards()`.
 *
 * The executor uses this log to automatically derive `backwards()` by
 * replaying operations in reverse order with their inverse counterparts.
 *
 * @category Migrations
 */
export type ForwardsOp =
  | { type: "createModel"; model: typeof Model }
  | {
    type: "deprecateModel";
    model: typeof Model;
    tableName: string;
  }
  | { type: "dropModel"; tableName: string }
  | {
    type: "addField";
    model: typeof Model;
    fieldName: string;
    field: AnyField;
  }
  | {
    type: "deprecateField";
    model: typeof Model;
    fieldName: string;
    columnName: string;
  }
  | {
    type: "alterField";
    model: typeof Model;
    fieldName: string;
    newField: AnyField;
    options?: AlterFieldOptions;
  }
  | {
    type: "createIndex";
    model: typeof Model;
    fields: string[];
    options?: CreateIndexOptions;
    resolvedIndexName?: string;
  }
  | { type: "dropIndex"; model: typeof Model; indexName: string }
  | {
    type: "alterUniqueTogether";
    model: typeof Model;
    uniqueTogether: string[][];
    previousUniqueTogether?: string[][];
    options?: AlterUniqueTogetherOptions;
  }
  | { type: "executeSQL"; sql: string; params?: unknown[] }
  | { type: "runDataMigration"; tableName: string };

// ============================================================================
// Types
// ============================================================================

/**
 * Information about a deprecated item
 */
export interface DeprecationInfo {
  /** Type of deprecated item (model, field) */
  type: "model" | "field";
  /** Original name */
  originalName: string;
  /** New deprecated name */
  deprecatedName: string;
  /** Migration that created the deprecation */
  migrationName: string;
  /** Table name (for fields) or original table name (for models) */
  tableName: string;
  /** Timestamp of deprecation */
  deprecatedAt: Date;
}

/**
 * Options for altering a field
 */
export interface AlterFieldOptions {
  /** Custom function to transform data during migration */
  transform?: (oldValue: unknown) => unknown;
  /** Whether to preserve null values (default: true) */
  preserveNulls?: boolean;
}

/**
 * Options for {@link MigrationSchemaEditor.alterUniqueTogether}.
 */
export interface AlterUniqueTogetherOptions {
  /**
   * Explicit mapping from field name to database column name for fields that
   * are no longer present on the target snapshot `model` (for example, a
   * removed `ForeignKey` or a removed field with a custom `dbColumn`).
   */
  fieldColumns?: Record<string, string>;
}

/**
 * Parse a Django-style index field entry (`"created_at"` or `"-created_at"`).
 */
export function parseIndexField(
  field: string,
): { name: string; descending: boolean } {
  if (field.startsWith("-")) {
    return { name: field.slice(1), descending: true };
  }
  return { name: field, descending: false };
}

/**
 * Build the default auto-generated index name for a table and index fields.
 *
 * Strips any leading `"-"` descending prefix and appends `_desc` for
 * descending columns so identifiers stay valid and distinct from ascending
 * indexes on the same column (e.g., `["-created_at"]` → `idx_posts_created_at_desc`).
 */
export function defaultIndexName(
  tableName: string,
  fields: string[],
): string {
  const parts = fields.map((f) => {
    const { name, descending } = parseIndexField(f);
    return descending ? `${name}_desc` : name;
  });
  return `idx_${tableName}_${parts.join("_")}`;
}

/**
 * Options for creating an index
 */
export interface CreateIndexOptions {
  /** Custom index name */
  name?: string;
  /** Whether the index should be unique */
  unique?: boolean;
  /** Partial index condition (PostgreSQL only) */
  where?: string;
}

/**
 * SQL statement for logging/dry-run
 */
export interface SQLStatement {
  /** The SQL query */
  sql: string;
  /** Query parameters */
  params?: unknown[];
  /** Description of what this statement does */
  description?: string;
}

// ============================================================================
// Abstract Schema Editor Interface
// ============================================================================

/**
 * Interface for backend-specific schema editors
 *
 * Each database backend must implement this interface to support migrations.
 */
export interface IBackendSchemaEditor {
  // Basic operations
  createTable(model: typeof Model): Promise<void>;
  dropTable(tableName: string): Promise<void>;
  renameTable(oldName: string, newName: string): Promise<void>;
  tableExists(tableName: string): Promise<boolean>;
  columnExists(tableName: string, columnName: string): Promise<boolean>;

  // Column operations
  addColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void>;
  dropColumn(tableName: string, columnName: string): Promise<void>;
  renameColumn(
    tableName: string,
    oldName: string,
    newName: string,
  ): Promise<void>;
  alterColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void>;

  // Index operations
  createIndex(
    tableName: string,
    columns: string[],
    options?: CreateIndexOptions,
  ): Promise<void>;
  dropIndex(indexName: string): Promise<void>;

  // Data operations
  copyColumnData(
    tableName: string,
    sourceColumn: string,
    targetColumn: string,
    transform?: string,
  ): Promise<void>;
  /**
   * Optional transactional per-record data migration (implemented by NoSQL /
   * IndexedDB schema editors).
   *
   * Return a modified object to update a record, `null` to delete it, or
   * `undefined` to leave it unchanged.
   */
  runDataMigration?(
    modelOrTable: typeof Model | string,
    transform: (
      record: Record<string, unknown>,
    ) => Record<string, unknown> | null | undefined,
  ): Promise<number>;

  // Constraint operations
  addForeignKey(
    tableName: string,
    columnName: string,
    referencedTable: string,
    referencedColumn: string,
    onDelete?: string,
  ): Promise<void>;
  dropConstraint(tableName: string, constraintName: string): Promise<void>;

  /**
   * Optional lifecycle hook invoked before a migration transaction starts
   * (e.g. SQLite disables `PRAGMA foreign_keys` outside `BEGIN` so table
   * rebuilds do not fire `ON DELETE CASCADE`).
   */
  beginMigration?(): Promise<void>;

  /**
   * Optional lifecycle hook invoked before committing a migration transaction
   * to verify deferred or suspended constraints (e.g. SQLite
   * `PRAGMA foreign_key_check`).
   */
  checkConstraints?(): Promise<void>;

  /**
   * Optional lifecycle hook invoked after a migration transaction finishes
   * (e.g. SQLite restores `PRAGMA foreign_keys`).
   */
  endMigration?(succeeded: boolean): Promise<void>;

  /**
   * Optional backend-native `alterField` implementation that preserves the
   * deprecation model while keeping `NOT NULL` / `UNIQUE` constraints on the
   * altered column and relaxing blocking constraints on the deprecated column.
   */
  alterFieldWithDeprecation?(
    tableName: string,
    columnName: string,
    deprecatedName: string,
    newField: AnyField,
    transform?: string,
  ): Promise<void>;

  /**
   * Optional backend-native reversal for {@link alterFieldWithDeprecation}
   * ensuring the deprecated column does not keep blocking constraints after
   * rollback.
   */
  reverseAlterFieldWithDeprecation?(
    tableName: string,
    columnName: string,
    deprecatedName: string,
  ): Promise<void>;

  /**
   * Optional backend-native `uniqueTogether` update accepting resolved
   * database column name tuples.
   */
  alterUniqueTogether?(
    tableName: string,
    oldUniqueTogether: string[][],
    newUniqueTogether: string[][],
  ): Promise<void>;

  // Utility
  executeRaw(sql: string, params?: unknown[]): Promise<void>;
  getGeneratedSQL(): SQLStatement[];
}

// ============================================================================
// Migration Schema Editor
// ============================================================================

/**
 * Migration Schema Editor
 *
 * High-level API for schema changes in migrations. This wraps backend-specific
 * schema editors and provides the deprecation model.
 *
 * ## Deprecation Model
 *
 * Instead of deleting data, deprecation renames columns/tables:
 * - `deprecateField("email")` → renames column to `_deprecated_0001_email`
 * - `deprecateModel(User)` → renames table to `_deprecated_0001_users`
 *
 * This allows:
 * - Safe rollbacks (data is still there)
 * - Freeing names for reuse
 * - Audit trail of what was deprecated
 *
 * ## AlterField via Deprecation
 *
 * When altering a field type, we use a safe multi-step process:
 * 1. Add new column with the new type
 * 2. Copy data from old column (with optional transform)
 * 3. Deprecate old column
 * 4. Rename new column to original name
 *
 * @example
 * ```ts
 * async forwards(schema: MigrationSchemaEditor): Promise<void> {
 *   // Create a new model
 *   await schema.createModel(UserModel);
 *
 *   // Add a field
 *   await schema.addField(UserModel, "email", new EmailField());
 *
 *   // Alter a field type (safe: uses add/copy/deprecate/rename)
 *   await schema.alterField(UserModel, "age", new CharField({ maxLength: 3 }));
 * }
 *
 * async backwards(schema: MigrationSchemaEditor): Promise<void> {
 *   // Deprecate instead of delete
 *   await schema.deprecateField(UserModel, "email");
 *   await schema.deprecateModel(UserModel);
 * }
 * ```
 */
export class MigrationSchemaEditor {
  private _backend: DatabaseBackend;
  private _backendEditor: IBackendSchemaEditor;
  private _migrationName: string;
  private _dryRun: boolean;
  private _recordOnly: boolean;
  private _verbosity: number;
  private _deprecations: DeprecationInfo[] = [];
  private _statements: SQLStatement[] = [];
  private _operationLog: ForwardsOp[] = [];

  constructor(
    backend: DatabaseBackend,
    backendEditor: IBackendSchemaEditor,
    migrationName: string,
    options?: { dryRun?: boolean; verbosity?: number; recordOnly?: boolean },
  ) {
    this._backend = backend;
    this._backendEditor = backendEditor;
    this._migrationName = migrationName;
    this._dryRun = options?.dryRun ?? false;
    this._recordOnly = options?.recordOnly ?? false;
    this._verbosity = options?.verbosity ?? 1;
  }

  // ==========================================================================
  // Model Operations
  // ==========================================================================

  /**
   * Create a table for a model
   *
   * Creates the table with all fields defined on the model.
   *
   * @param model - Model class (snapshot model with static meta)
   */
  async createModel(model: typeof Model): Promise<void> {
    this._log(`Creating table for ${model.name}...`);
    if (!this._recordOnly) {
      await this._backendEditor.createTable(model);
    }
    this._operationLog.push({ type: "createModel", model });
    this._logVerbose(`  Created table: ${this._getTableName(model)}`);
  }

  /**
   * Deprecate a model (rename table to _deprecated_*)
   *
   * This preserves all data but frees the table name for reuse.
   *
   * @param model - Model class to deprecate
   * @returns Deprecation info for tracking
   */
  async deprecateModel(model: typeof Model): Promise<DeprecationInfo> {
    const tableName = this._getTableName(model);
    const deprecatedName = this._getDeprecatedName(tableName);

    this._log(`Deprecating model ${model.name}...`);

    if (!this._recordOnly) {
      // If a stale deprecated artifact from a prior rollback cycle exists,
      // drop it before renaming so that repeated rollbacks don't fail.
      const staleExists = await this._backendEditor.tableExists(deprecatedName);
      if (staleExists) {
        this._logVerbose(
          `  Dropping stale deprecated table ${deprecatedName} from prior rollback`,
        );
        await this._backendEditor.dropTable(deprecatedName);
      }
      await this._backendEditor.renameTable(tableName, deprecatedName);
    }

    const info: DeprecationInfo = {
      type: "model",
      originalName: tableName,
      deprecatedName,
      migrationName: this._migrationName,
      tableName,
      deprecatedAt: new Date(),
    };

    this._deprecations.push(info);
    this._operationLog.push({ type: "deprecateModel", model, tableName });
    this._logVerbose(`  Renamed ${tableName} → ${deprecatedName}`);

    return info;
  }

  /**
   * Drop a model's table permanently.
   *
   * **Warning:** This permanently deletes the table and all its data.
   * Use {@link deprecateModel} instead if you want to preserve data.
   *
   * This is the correct operation to use in `backwards()` to reverse a
   * `createModel` call in `forwards()` — the table did not exist before
   * the migration ran, so it should be dropped entirely rather than renamed.
   *
   * @param model - Model class whose table should be dropped
   *
   * @example
   * ```ts
   * async forwards(schema: MigrationSchemaEditor): Promise<void> {
   *   await schema.createModel(TicketThreadModel);
   * }
   *
   * async backwards(schema: MigrationSchemaEditor): Promise<void> {
   *   await schema.dropModel(TicketThreadModel);
   * }
   * ```
   */
  async dropModel(model: typeof Model): Promise<void> {
    const tableName = this._getTableName(model);

    this._log(`Dropping table for ${model.name}...`);
    if (!this._recordOnly) {
      await this._backendEditor.dropTable(tableName);
    }
    this._operationLog.push({ type: "dropModel", tableName });
    this._logVerbose(`  Dropped table: ${tableName}`);
  }

  /**
   * Restore a deprecated model (reverse deprecation)
   *
   * @param originalTableName - Original table name before deprecation
   * @param migrationName - Migration that created the deprecation
   */
  async restoreModel(
    originalTableName: string,
    migrationName?: string,
  ): Promise<void> {
    const deprecatedName = this._getDeprecatedName(
      originalTableName,
      migrationName,
    );

    this._log(`Restoring model ${originalTableName}...`);

    if (!this._recordOnly) {
      // Check if deprecated table exists
      const exists = await this._backendEditor.tableExists(deprecatedName);
      if (!exists) {
        throw new Error(
          `Cannot restore: deprecated table '${deprecatedName}' does not exist`,
        );
      }

      await this._backendEditor.renameTable(deprecatedName, originalTableName);
    }
    this._logVerbose(`  Renamed ${deprecatedName} → ${originalTableName}`);
  }

  // ==========================================================================
  // Field Operations
  // ==========================================================================

  /**
   * Add a field to an existing model
   *
   * @param model - Model class (snapshot model)
   * @param fieldName - Name of the field to add
   * @param field - Field instance defining the column
   */
  async addField(
    model: typeof Model,
    fieldName: string,
    field: AnyField,
  ): Promise<void> {
    if (field instanceof CompositePrimaryKey) {
      throw new Error(
        `Cannot add CompositePrimaryKey '${fieldName}' to existing model '${model.name}' via addField(). ` +
          `Changing a table's primary key requires recreating the table or using schema.executeSQL().`,
      );
    }
    const tableName = this._getTableName(model);

    this._log(`Adding field ${fieldName} to ${model.name}...`);
    if (!this._recordOnly) {
      await this._backendEditor.addColumn(tableName, fieldName, field);
    }
    this._operationLog.push({ type: "addField", model, fieldName, field });
    this._logVerbose(`  Added column: ${fieldName}`);
  }

  /**
   * Drop a field from a model
   *
   * **Warning:** This permanently deletes the column and its data.
   * Use `deprecateField()` instead if you want to preserve data.
   *
   * This is primarily useful in `backwards()` methods to drop fields
   * that were added in `forwards()`.
   *
   * @param model - Model class
   * @param fieldName - Field name to drop
   */
  async dropField(model: typeof Model, fieldName: string): Promise<void> {
    const tableName = this._getTableName(model);

    this._log(`Dropping field ${fieldName} from ${model.name}...`);
    if (!this._recordOnly) {
      await this._backendEditor.dropColumn(tableName, fieldName);
    }
    this._logVerbose(`  Dropped column: ${fieldName}`);
  }

  /**
   * Deprecate a field (rename column to _deprecated_*)
   *
   * This preserves the data but frees the column name for reuse.
   *
   * For `ForeignKey` and `OneToOneField` fields the actual database column has
   * an `_id` suffix (e.g. field `"provider"` → column `"provider_id"`).
   * The correct column name is resolved automatically by instantiating the
   * model snapshot and inspecting the field. The optional `field` argument
   * is kept for backward compatibility but is no longer required.
   *
   * @param model - Model class
   * @param fieldName - JS field name to deprecate (e.g. `"provider"`)
   * @param field - Optional field instance; if omitted the field is looked up
   *   from a model instance automatically
   * @returns Deprecation info for tracking
   */
  async deprecateField(
    model: typeof Model,
    fieldName: string,
    field?: AnyField,
  ): Promise<DeprecationInfo> {
    const tableName = this._getTableName(model);
    // Resolve the field instance: prefer the caller-supplied one, then fall back
    // to looking it up on a fresh model instance (handles FK _id suffix, etc.)
    const resolvedField: AnyField | undefined = field ??
      // deno-lint-ignore no-explicit-any
      (new (model as any)())[fieldName] as AnyField | undefined;
    if (resolvedField instanceof CompositePrimaryKey) {
      throw new Error(
        `Cannot deprecate CompositePrimaryKey '${fieldName}' on '${model.name}' via deprecateField(). ` +
          `Changing a table's primary key requires recreating the table or using schema.executeSQL().`,
      );
    }
    const columnName = resolvedField
      ? this._resolveColumnName(fieldName, resolvedField)
      : fieldName;
    const deprecatedName = this._getDeprecatedName(columnName);

    this._log(`Deprecating field ${fieldName} on ${model.name}...`);

    if (!this._recordOnly) {
      // If a stale deprecated artifact from a prior rollback cycle exists,
      // drop it before renaming so that repeated rollbacks don't fail.
      const staleExists = await this._backendEditor.columnExists(
        tableName,
        deprecatedName,
      );
      if (staleExists) {
        this._logVerbose(
          `  Dropping stale deprecated column ${deprecatedName} from prior rollback`,
        );
        await this._backendEditor.dropColumn(tableName, deprecatedName);
      }
      await this._backendEditor.renameColumn(
        tableName,
        columnName,
        deprecatedName,
      );
    }

    const info: DeprecationInfo = {
      type: "field",
      originalName: columnName,
      deprecatedName,
      migrationName: this._migrationName,
      tableName,
      deprecatedAt: new Date(),
    };

    this._deprecations.push(info);
    this._operationLog.push({
      type: "deprecateField",
      model,
      fieldName,
      columnName,
    });
    this._logVerbose(`  Renamed ${columnName} → ${deprecatedName}`);

    return info;
  }

  /**
   * Restore a deprecated field (reverse deprecation)
   *
   * @param model - Model class
   * @param originalFieldName - Original field name before deprecation
   * @param migrationName - Migration that created the deprecation (optional)
   */
  async restoreField(
    model: typeof Model,
    originalFieldName: string,
    migrationName?: string,
  ): Promise<void> {
    const tableName = this._getTableName(model);
    const deprecatedName = this._getDeprecatedName(
      originalFieldName,
      migrationName,
    );

    this._log(`Restoring field ${originalFieldName} on ${model.name}...`);

    if (!this._recordOnly) {
      await this._backendEditor.renameColumn(
        tableName,
        deprecatedName,
        originalFieldName,
      );
    }
    this._logVerbose(`  Renamed ${deprecatedName} → ${originalFieldName}`);
  }

  /**
   * Alter a field's type or constraints
   *
   * Uses the safe deprecation pattern:
   * 1. Add new column with temp name and new type
   * 2. Copy data from old column (with optional transform)
   * 3. Deprecate old column
   * 4. Rename new column to original name
   *
   * @param model - Model class
   * @param fieldName - Field name to alter
   * @param newField - New field definition
   * @param options - Alter options (transform function, etc.)
   */
  async alterField(
    model: typeof Model,
    fieldName: string,
    newField: AnyField,
    options?: AlterFieldOptions,
  ): Promise<void> {
    if (newField instanceof CompositePrimaryKey) {
      throw new Error(
        `Cannot alter CompositePrimaryKey '${fieldName}' on '${model.name}' via alterField(). ` +
          `Changing a table's primary key requires recreating the table or using schema.executeSQL().`,
      );
    }
    const tableName = this._getTableName(model);
    const columnName = this._resolveColumnName(fieldName, newField);
    const deprecatedName = this._getDeprecatedName(columnName);

    this._log(`Altering field ${fieldName} on ${model.name}...`);

    if (!this._recordOnly) {
      const transform = options?.transform
        ? this._buildTransformExpression(options.transform)
        : undefined;

      if (
        typeof this._backendEditor.alterFieldWithDeprecation === "function"
      ) {
        await this._backendEditor.alterFieldWithDeprecation(
          tableName,
          columnName,
          deprecatedName,
          newField,
          transform,
        );
      } else {
        // Generic fallback for schemaless / NoSQL backends (DenoKV, IndexedDB)
        const tempName = `_temp_${columnName}`;

        // Step 1: Add new column with temporary name.
        // Stage the temporary column as nullable/non-unique before copying data.
        this._logVerbose(`  Step 1: Adding temp column ${tempName}`);
        const needsNullableStaging = (!newField.options?.null &&
          !(typeof newField.hasDefault === "function" &&
            newField.hasDefault())) ||
          Boolean(newField.options?.unique);
        const tempField =
          needsNullableStaging && typeof newField.clone === "function"
            ? newField.clone({ null: true, unique: false })
            : newField;
        await this._backendEditor.addColumn(tableName, tempName, tempField);

        // Step 2: Copy data from old column to new column
        this._logVerbose(`  Step 2: Copying data ${columnName} → ${tempName}`);
        await this._backendEditor.copyColumnData(
          tableName,
          columnName,
          tempName,
          transform,
        );

        // Step 3: Deprecate old column
        this._logVerbose(`  Step 3: Deprecating old column ${columnName}`);
        // If a stale deprecated column from a prior rollback cycle exists,
        // drop it before renaming so repeated rollback/re-apply cycles succeed.
        const staleExists = await this._backendEditor.columnExists(
          tableName,
          deprecatedName,
        );
        if (staleExists) {
          this._logVerbose(
            `  Dropping stale deprecated column ${deprecatedName} from prior rollback`,
          );
          await this._backendEditor.dropColumn(tableName, deprecatedName);
        }
        await this._backendEditor.renameColumn(
          tableName,
          columnName,
          deprecatedName,
        );

        // Step 4: Rename temp column to original name
        this._logVerbose(`  Step 4: Renaming ${tempName} → ${columnName}`);
        await this._backendEditor.renameColumn(tableName, tempName, columnName);
      }

      this._deprecations.push({
        type: "field",
        originalName: columnName,
        deprecatedName,
        migrationName: this._migrationName,
        tableName,
        deprecatedAt: new Date(),
      });
    }

    this._operationLog.push({
      type: "alterField",
      model,
      fieldName,
      newField,
      options,
    });
  }

  /**
   * Update the `uniqueTogether` constraints on a model's table.
   *
   * Resolves field names to database column names (including `ForeignKey`
   * `_id` suffixes and custom `dbColumn` options) before delegating to the
   * backend schema editor.
   *
   * @param model - Model class (snapshot model)
   * @param uniqueTogether - Target `uniqueTogether` field-name tuples
   * @param previousUniqueTogether - Prior `uniqueTogether` tuples (used for
   *   removing old constraints and for automatic rollback via `autoReverse()`)
   */
  async alterUniqueTogether(
    model: typeof Model,
    uniqueTogether: string[][],
    previousUniqueTogether: string[][] = [],
    options?: AlterUniqueTogetherOptions,
  ): Promise<void> {
    const tableName = this._getTableName(model);

    this._log(`Altering uniqueTogether on ${model.name}...`);

    if (!this._recordOnly) {
      // deno-lint-ignore no-explicit-any
      const instance = new (model as any)() as Record<string, unknown>;
      const resolvedColumnCache = new Map<string, string>();
      const resolveFieldColumn = async (fieldName: string): Promise<string> => {
        const cached = resolvedColumnCache.get(fieldName);
        if (cached !== undefined) {
          return cached;
        }

        const field = instance[fieldName] as AnyField | undefined;
        let resolved: string;
        if (field) {
          resolved = this._resolveColumnName(fieldName, field);
        } else if (options?.fieldColumns?.[fieldName]) {
          resolved = options.fieldColumns[fieldName];
        } else if (
          await this._backendEditor.columnExists(tableName, fieldName)
        ) {
          resolved = fieldName;
        } else if (
          !fieldName.endsWith("_id") &&
          await this._backendEditor.columnExists(tableName, `${fieldName}_id`)
        ) {
          resolved = `${fieldName}_id`;
        } else {
          resolved = fieldName;
        }

        resolvedColumnCache.set(fieldName, resolved);
        return resolved;
      };

      const resolveTuple = async (tuple: string[]): Promise<string[]> => {
        const cols: string[] = [];
        for (const fieldName of tuple) {
          cols.push(await resolveFieldColumn(fieldName));
        }
        return cols;
      };

      const resolvedNew: string[][] = [];
      for (const tuple of uniqueTogether) {
        if (tuple.length > 0) {
          resolvedNew.push(await resolveTuple(tuple));
        }
      }
      const resolvedOld: string[][] = [];
      for (const tuple of previousUniqueTogether) {
        if (tuple.length > 0) {
          resolvedOld.push(await resolveTuple(tuple));
        }
      }

      if (typeof this._backendEditor.alterUniqueTogether === "function") {
        await this._backendEditor.alterUniqueTogether(
          tableName,
          resolvedOld,
          resolvedNew,
        );
      } else {
        // Generic fallback using unique indexes (DenoKV, IndexedDB, DryRun)
        const keyOf = (cols: string[]): string => [...cols].sort().join(",");
        const oldMap = new Map(resolvedOld.map((cols) => [keyOf(cols), cols]));
        const newMap = new Map(resolvedNew.map((cols) => [keyOf(cols), cols]));

        for (const [key, cols] of oldMap) {
          if (!newMap.has(key)) {
            await this._backendEditor.dropIndex(
              `idx_${tableName}_${cols.join("_")}_uniq`,
            );
          }
        }
        for (const [key, cols] of newMap) {
          if (!oldMap.has(key)) {
            await this._backendEditor.createIndex(tableName, cols, {
              name: `idx_${tableName}_${cols.join("_")}_uniq`,
              unique: true,
            });
          }
        }
      }
    }

    this._operationLog.push({
      type: "alterUniqueTogether",
      model,
      uniqueTogether,
      previousUniqueTogether,
      ...(options ? { options } : {}),
    });
  }

  // ==========================================================================
  // Index Operations
  // ==========================================================================

  /**
   * Create an index
   *
   * @param model - Model class
   * @param fields - Field names to index
   * @param options - Index options (name, unique, etc.)
   */
  async createIndex(
    model: typeof Model,
    fields: string[],
    options?: CreateIndexOptions,
  ): Promise<void> {
    const tableName = this._getTableName(model);

    this._log(`Creating index on ${model.name}(${fields.join(", ")})...`);
    if (!this._recordOnly) {
      await this._backendEditor.createIndex(tableName, fields, options);
    }

    // Resolve the index name the same way the backend would
    const resolvedIndexName = options?.name ??
      defaultIndexName(tableName, fields);
    this._operationLog.push({
      type: "createIndex",
      model,
      fields,
      options,
      resolvedIndexName,
    });
  }

  /**
   * Drop an index
   *
   * @param _model - Model class (for context)
   * @param indexName - Name of the index to drop
   */
  async dropIndex(_model: typeof Model, indexName: string): Promise<void> {
    this._log(`Dropping index ${indexName}...`);
    if (!this._recordOnly) {
      await this._backendEditor.dropIndex(indexName);
    }
    this._operationLog.push({ type: "dropIndex", model: _model, indexName });
  }

  // ==========================================================================
  // Raw SQL
  // ==========================================================================

  /**
   * Execute raw SQL
   *
   * Use sparingly - prefer the higher-level methods.
   *
   * @param sql - SQL statement
   * @param params - Query parameters
   */
  async executeSQL(sql: string, params?: unknown[]): Promise<void> {
    this._logVerbose(`Executing SQL: ${sql}`);
    if (!this._recordOnly) {
      await this._backendEditor.executeRaw(sql, params);
    }
    this._operationLog.push({ type: "executeSQL", sql, params });
  }

  /**
   * Execute an atomic per-record data migration on backends whose schema editor
   * supports transactional record transforms (e.g. {@link IndexedDBSchemaEditor}).
   *
   * Return a modified record object to update it, `null` to delete it, or
   * `undefined` to leave it unchanged.
   *
   * @param modelOrTable - Model class or table / object store name
   * @param transform - Per-record transform function
   * @returns Number of records modified or deleted
   */
  async runDataMigration(
    modelOrTable: typeof Model | string,
    transform: (
      record: Record<string, unknown>,
    ) => Record<string, unknown> | null | undefined,
  ): Promise<number> {
    const tableName = typeof modelOrTable === "string"
      ? modelOrTable
      : this._getTableName(modelOrTable);
    this._log(`Running data migration on ${tableName}...`);

    let count = 0;
    if (!this._recordOnly) {
      if (typeof this._backendEditor.runDataMigration !== "function") {
        throw new Error(
          `Backend '${this._backend.config.engine}' does not support schema.runDataMigration(). ` +
            `Use a DataMigration with ORM queries or executeSQL() instead.`,
        );
      }
      count = await this._backendEditor.runDataMigration(tableName, transform);
    }

    this._operationLog.push({ type: "runDataMigration", tableName });
    this._logVerbose(`  Migrated ${count} record(s) in ${tableName}`);
    return count;
  }

  // ==========================================================================
  // Backend Selection
  // ==========================================================================

  /**
   * Get a schema editor for a specific backend
   *
   * Use this when you need to run backend-specific operations.
   *
   * @param backendName - Name of the backend to use
   * @returns Schema editor for that backend
   *
   * @example
   * ```ts
   * // Run PostgreSQL-specific SQL
   * const pg = schema.using("postgres");
   * await pg.executeSQL("CREATE EXTENSION IF NOT EXISTS pg_trgm");
   * ```
   */
  using(_backendName: string): MigrationSchemaEditor {
    // TODO: Implement backend switching
    // For now, return self (single backend)
    return this;
  }

  // ==========================================================================
  // Utilities
  // ==========================================================================

  /**
   * Get all deprecations created during this migration
   */
  getDeprecations(): DeprecationInfo[] {
    return [...this._deprecations];
  }

  /**
   * Get the operation log recorded during `forwards()`.
   *
   * The executor uses this to automatically derive `backwards()` when
   * the migration does not override it.
   */
  getOperationLog(): ForwardsOp[] {
    return [...this._operationLog];
  }

  /**
   * Returns `true` if the operation log contains any `executeSQL` entries.
   *
   * Raw SQL cannot be automatically reversed. When present, the executor
   * will warn and skip auto-reversal unless `backwards()` is overridden.
   */
  hasRawSQL(): boolean {
    return this._operationLog.some((op) => op.type === "executeSQL");
  }

  /**
   * Automatically reverse all recorded `forwards()` operations.
   *
   * Replays the operation log in reverse order, applying the inverse of
   * each operation:
   *
   * | `forwards()` | auto `backwards()` |
   * |---|---|
   * | `createModel` | `deprecateModel` |
   * | `deprecateModel` | `restoreModel` |
   * | `dropModel` | *(skipped — table was permanently dropped)* |
   * | `addField` | `deprecateField` |
   * | `deprecateField` | `restoreField` |
   * | `alterField(new)` | restores original column from deprecated slot |
   * | `createIndex` | `dropIndex` |
   * | `dropIndex` | *(skipped — index definition not available)* |
   * | `executeSQL` | *(skipped — cannot auto-reverse raw SQL)* |
   *
   * @param log - The operation log from the corresponding `forwards()` run.
   * @throws {Error} If the log contains `executeSQL` entries (raw SQL cannot be auto-reversed).
   */
  async autoReverse(log: ForwardsOp[]): Promise<void> {
    const hasSql = log.some((op) => op.type === "executeSQL");
    if (hasSql) {
      throw new Error(
        "Cannot auto-reverse: migration contains executeSQL() calls. " +
          "Override backwards() manually or use DataMigration.",
      );
    }

    const hasDataMig = log.some((op) => op.type === "runDataMigration");
    if (hasDataMig) {
      throw new Error(
        "Cannot auto-reverse: migration contains runDataMigration() calls. " +
          "Override backwards() manually or use DataMigration.",
      );
    }

    // Replay in reverse order
    for (const op of [...log].reverse()) {
      switch (op.type) {
        case "createModel":
          await this.deprecateModel(op.model);
          break;

        case "deprecateModel":
          await this.restoreModel(op.tableName, this._migrationName);
          break;

        case "dropModel":
          // Table was permanently dropped — cannot auto-recreate.
          this._logVerbose(
            `  Skipping auto-reverse of dropModel(${op.tableName}) — table was permanently dropped`,
          );
          break;

        case "addField":
          await this.deprecateField(
            op.model,
            this._resolveColumnName(op.fieldName, op.field),
          );
          break;

        case "deprecateField":
          await this.restoreField(
            op.model,
            op.columnName,
            this._migrationName,
          );
          break;

        case "alterField": {
          // forwards() preserved the old column values under _deprecated_<mig>_<col>
          // and installed the altered column under <col>.
          // backwards() swaps them back while ensuring the deprecated slot does
          // not keep blocking constraints.
          const tableName = this._getTableName(op.model);
          const columnName = this._resolveColumnName(op.fieldName, op.newField);
          const deprecatedName = this._getDeprecatedName(columnName);

          if (!this._recordOnly) {
            if (
              typeof this._backendEditor.reverseAlterFieldWithDeprecation ===
                "function"
            ) {
              await this._backendEditor.reverseAlterFieldWithDeprecation(
                tableName,
                columnName,
                deprecatedName,
              );
            } else {
              const bwdTempName = `_bwd_${columnName}`;
              // Step 1: park the current (new-type) column aside
              await this._backendEditor.renameColumn(
                tableName,
                columnName,
                bwdTempName,
              );
              // Step 2: restore the original column from its deprecated slot
              await this._backendEditor.renameColumn(
                tableName,
                deprecatedName,
                columnName,
              );
              // Step 3: rename the parked new-type column to the deprecated slot
              //         (keeps the data accessible, frees _bwd_ name)
              await this._backendEditor.renameColumn(
                tableName,
                bwdTempName,
                deprecatedName,
              );
            }
          }
          break;
        }

        case "alterUniqueTogether":
          await this.alterUniqueTogether(
            op.model,
            op.previousUniqueTogether ?? [],
            op.uniqueTogether,
            op.options,
          );
          break;

        case "createIndex":
          if (op.resolvedIndexName) {
            await this.dropIndex(op.model, op.resolvedIndexName);
          }
          break;

        case "dropIndex":
          // Index definition is not stored — cannot auto-recreate.
          this._logVerbose(
            `  Skipping auto-reverse of dropIndex(${op.indexName}) — index definition not available`,
          );
          break;

        case "executeSQL":
        case "runDataMigration":
          // Should never reach here due to the guards above, but satisfies exhaustiveness.
          break;
      }
    }
  }

  /**
   * Prepare the underlying backend editor before a migration transaction starts.
   */
  async beginMigration(): Promise<void> {
    if (
      !this._recordOnly &&
      typeof this._backendEditor.beginMigration === "function"
    ) {
      await this._backendEditor.beginMigration();
    }
  }

  /**
   * Verify any deferred or suspended constraints before a migration commits.
   */
  async checkConstraints(): Promise<void> {
    if (
      !this._recordOnly &&
      typeof this._backendEditor.checkConstraints === "function"
    ) {
      await this._backendEditor.checkConstraints();
    }
  }

  /**
   * Finalize the underlying backend editor after a migration transaction ends.
   */
  async endMigration(succeeded: boolean): Promise<void> {
    if (
      !this._recordOnly &&
      typeof this._backendEditor.endMigration === "function"
    ) {
      await this._backendEditor.endMigration(succeeded);
    }
  }

  /**
   * Get all SQL statements (for dry-run mode)
   */
  getStatements(): SQLStatement[] {
    return this._backendEditor.getGeneratedSQL();
  }

  /**
   * Get the current backend
   */
  getBackend(): DatabaseBackend {
    return this._backend;
  }

  // ==========================================================================
  // Private Helpers
  // ==========================================================================

  private _getTableName(model: typeof Model): string {
    // Check for static meta.dbTable first (snapshot models)
    const meta = (model as unknown as { meta?: { dbTable?: string } }).meta;
    if (meta?.dbTable) {
      return meta.dbTable;
    }
    // Fall back to Model.getTableName() if available
    if (typeof model.getTableName === "function") {
      return model.getTableName();
    }
    // Last resort: lowercase class name
    return model.name.toLowerCase().replace(/model$/i, "");
  }

  private _getDeprecatedName(
    name: string,
    migrationName?: string,
  ): string {
    const migration = migrationName ?? this._migrationName;
    // Extract just the number part (0001 from 0001_initial)
    const migrationNum = migration.split("_")[0];
    return `_deprecated_${migrationNum}_${name}`;
  }

  private _buildTransformExpression(
    _transform: (oldValue: unknown) => unknown,
  ): string {
    // For now, we can't serialize arbitrary JS functions to SQL
    // This would need backend-specific handling
    // TODO: Support common transforms (CAST, COALESCE, etc.)
    throw new Error(
      "Custom transform functions are not yet supported. " +
        "Use executeSQL() for complex transformations.",
    );
  }

  /**
   * Resolve the actual database column name for a field.
   *
   * `ForeignKey` and `OneToOneField` are stored with an `_id` suffix
   * (e.g. field name `"category"` → column `"category_id"`).
   * All other fields use the field name directly.
   */
  private _resolveColumnName(fieldName: string, field: AnyField): string {
    const dbColumn = (field as unknown as { options?: { dbColumn?: string } })
      .options?.dbColumn;
    if (typeof dbColumn === "string" && dbColumn.length > 0) {
      return dbColumn;
    }
    const typeName = (field as unknown as { _type?: string })._type ??
      (field as unknown as { constructor?: { name?: string } }).constructor
        ?.name;
    if (typeName === "ForeignKey" || typeName === "OneToOneField") {
      return `${fieldName}_id`;
    }
    return fieldName;
  }

  private _log(message: string): void {
    if (this._verbosity >= 1 && !this._dryRun) {
      console.log(message);
    }
  }

  private _logVerbose(message: string): void {
    if (this._verbosity >= 2) {
      console.log(message);
    }
  }
}
