/**
 * Pure-TypeScript Abstract SQLite Schema Editor
 *
 * Shared SQLite DDL generator and base class for both synchronous
 * (`@alexi/sqlite`) and asynchronous (`@alexi/cloudflare/d1`) SQLite
 * schema editors.
 *
 * Supports both direct `SchemaEditor` DDL operations and `IBackendSchemaEditor`
 * migration operations (dry-run SQL collection, deprecation renames,
 * `OnDelete` foreign-key constraints, `ModelMeta.indexes`,
 * `ModelMeta.uniqueTogether`, and `ManyToManyField` through tables).
 *
 * @module
 */

import type { Field } from "../../fields/field.ts";
import { CompositePrimaryKey } from "../../fields/composite_pk.ts";
import {
  type Model,
  type ModelMeta,
  ModelRegistry,
} from "../../models/model.ts";
import type { SchemaEditor } from "../../backends/backend.ts";
import {
  type CreateIndexOptions,
  defaultIndexName,
  type IBackendSchemaEditor,
  parseIndexField,
  type SQLStatement,
} from "../../migrations/schema_editor.ts";
import { FIELD_TYPE_MAP } from "./types.ts";

// deno-lint-ignore no-explicit-any
type AnyField = Field<any>;

// ============================================================================
// Internal helpers
// ============================================================================

function getFieldType(field: unknown): string | null {
  if (!field || typeof field !== "object") return null;
  const f = field as Record<string, unknown>;
  if (typeof f._type === "string") return f._type;
  const ctor = (field as { constructor?: { name?: string } }).constructor;
  return ctor?.name ?? null;
}

function getFieldOptions(field: unknown): Record<string, unknown> {
  if (!field || typeof field !== "object") return {};
  const f = field as Record<string, unknown>;
  const opts =
    (f.options && typeof f.options === "object" ? f.options : {}) as Record<
      string,
      unknown
    >;
  return {
    maxLength: f.maxLength ?? opts.maxLength ?? f._maxLength,
    primaryKey: opts.primaryKey ?? f._primaryKey ?? f.primaryKey,
    null: opts.null ?? f._null ?? f.null,
    blank: opts.blank ?? f._blank ?? f.blank,
    default: opts.default ?? f._default ?? f.default,
    unique: opts.unique ?? f._unique ?? f.unique,
    dbIndex: opts.dbIndex ?? f._dbIndex ?? f.dbIndex,
    dbColumn: opts.dbColumn ?? f._dbColumn ?? f.dbColumn,
    precision: f.maxDigits ?? opts.maxDigits ?? f._precision ?? f.precision,
    scale: f.decimalPlaces ?? opts.decimalPlaces ?? f._scale ?? f.scale,
    relatedModel: f.relatedModel ?? opts.relatedModel ?? f._relatedModel,
    onDelete: f.onDelete ?? opts.onDelete ?? f._onDelete,
    toField: f.toField ?? opts.toField ?? f._toField,
    through: f.through ?? opts.through,
    autoCreated: f.autoCreated ?? opts.autoCreated,
  };
}

// ============================================================================
// Abstract BaseSQLiteSchemaEditor
// ============================================================================

/**
 * Column metadata returned by {@link BaseSQLiteSchemaEditor.getColumns}.
 */
export interface SQLiteColumnInfo {
  /** Column name. */
  name: string;
  /** Declared SQLite column type string. */
  type: string;
  /** Whether NULL values are permitted. */
  nullable: boolean;
  /** Default value expression, or `null`. */
  default: string | null;
}

/**
 * Abstract SQLite schema editor containing all SQLite DDL generation logic.
 *
 * Subclasses only implement {@link runDDL} and {@link queryRows} (and
 * optionally override {@link executeStatements} for batch execution).
 *
 * @category Backends
 */
export abstract class BaseSQLiteSchemaEditor
  implements IBackendSchemaEditor, SchemaEditor {
  /** Whether statements are only recorded without touching the database. */
  protected _dryRun: boolean;
  /** Collected SQL statements (recorded in both live and dry-run modes). */
  protected _statements: SQLStatement[] = [];
  /** Whether `beginMigration()` suspended `PRAGMA foreign_keys` for this migration. */
  private _foreignKeysDisabledByMigration = false;

  /**
   * @param options - Optional configuration (`dryRun`).
   */
  constructor(options?: { dryRun?: boolean }) {
    this._dryRun = options?.dryRun ?? false;
  }

  // ==========================================================================
  // Abstract Execution Primitives
  // ==========================================================================

  /**
   * Execute a single DDL/DML statement against the underlying SQLite engine.
   *
   * @param sql - SQL statement string.
   * @param params - Optional positional parameter bindings.
   */
  protected abstract runDDL(sql: string, params?: unknown[]): Promise<void>;

  /**
   * Execute a read-only SQL query and return all matching rows.
   *
   * @param sql - SQL query string.
   * @param params - Optional positional parameter bindings.
   */
  protected abstract queryRows<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;

  // ==========================================================================
  // Internal Utilities
  // ==========================================================================

  /** Quote a SQLite identifier with double quotes. */
  protected quote(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
  }

  /** Record and execute a single SQL statement (skipped in dry-run mode). */
  protected async execute(sql: string, params?: unknown[]): Promise<void> {
    this._statements.push({
      sql,
      ...(params && params.length > 0 ? { params } : {}),
      description: sql.substring(0, 80),
    });
    if (!this._dryRun) {
      await this.runDDL(sql, params);
    }
  }

  /**
   * Record and execute a group of related DDL statements (e.g. a table plus
   * its indexes and M2M through tables).
   *
   * Subclasses such as Cloudflare D1 may override this to execute the group
   * atomically via `db.batch(...)`.
   */
  protected async executeStatements(statements: SQLStatement[]): Promise<void> {
    for (const stmt of statements) {
      await this.execute(stmt.sql, stmt.params);
    }
  }

  private resolveColumnName(
    instance: Record<string, unknown>,
    fieldName: string,
  ): string {
    const field = instance[fieldName];
    if (
      field &&
      typeof field === "object" &&
      typeof (field as { getColumnName?: () => string }).getColumnName ===
        "function"
    ) {
      return (field as { getColumnName: () => string }).getColumnName();
    }
    return fieldName;
  }

  private resolveRelatedModelClass(
    relatedModel: unknown,
  ): (new () => Model) | undefined {
    if (typeof relatedModel === "function") {
      return relatedModel as new () => Model;
    }
    if (typeof relatedModel === "string") {
      return ModelRegistry.instance.get(relatedModel);
    }
    return undefined;
  }

  private getRelatedTableName(relatedModel: unknown): string {
    const modelClass = this.resolveRelatedModelClass(relatedModel);
    if (modelClass) {
      const m = modelClass as unknown as typeof Model;
      if (typeof m.getTableName === "function") {
        return m.getTableName();
      }
      return m.name.toLowerCase() + "s";
    }
    return String(relatedModel).toLowerCase() + "s";
  }

  private getRelatedPkInfo(
    relatedModel: unknown,
    toField?: string,
  ): { column: string; sqlType: string } {
    const modelClass = this.resolveRelatedModelClass(relatedModel);
    if (modelClass) {
      let inst: Model | null = null;
      try {
        inst = new modelClass();
      } catch {
        // Fallback when related model cannot be instantiated
      }
      if (inst) {
        const pkField = inst.getPrimaryKeyField();
        if (pkField instanceof CompositePrimaryKey) {
          // Only allow FK targeting a composite-PK model if `toField` explicitly
          // references a separate single unique column field (not the composite PK).
          const target = toField ? inst.getFields()[toField] : undefined;
          if (
            !toField ||
            toField === pkField.name ||
            !target ||
            target instanceof CompositePrimaryKey ||
            !target.contributesToColumns() ||
            !target.options.unique
          ) {
            throw new Error(
              `ForeignKey cannot reference model '${modelClass.name}' because it uses a ` +
                `CompositePrimaryKey (${pkField.fields.join(", ")}). ` +
                `ForeignKey targeting composite primary keys is not supported (Django 5.2 limitation).`,
            );
          }
          const targetType = getFieldType(target);
          return {
            column: target.getColumnName(),
            sqlType: targetType
              ? this.mapFkTargetSqlType(targetType)
              : "INTEGER",
          };
        }
        if (toField && toField !== "id") {
          const target = inst.getFields()[toField];
          const targetType = getFieldType(target);
          const mapped = targetType
            ? this.mapFkTargetSqlType(targetType)
            : "INTEGER";
          return {
            column: target?.getColumnName() ?? toField,
            sqlType: mapped,
          };
        }
        const pkType = getFieldType(pkField);
        return {
          column: pkField?.getColumnName() ?? "id",
          sqlType: pkType ? this.mapFkTargetSqlType(pkType) : "INTEGER",
        };
      }
    }
    return { column: toField ?? "id", sqlType: "INTEGER" };
  }

  private mapFkTargetSqlType(fieldType: string): string {
    switch (fieldType) {
      case "UUIDField":
      case "CharField":
      case "TextField":
        return "TEXT";
      default:
        return "INTEGER";
    }
  }

  private mapOnDelete(onDelete?: string): string {
    switch (onDelete?.toUpperCase()) {
      case "CASCADE":
        return "CASCADE";
      case "PROTECT":
        return "RESTRICT";
      case "SET_NULL":
        return "SET NULL";
      case "SET_DEFAULT":
        return "SET DEFAULT";
      case "DO_NOTHING":
        return "NO ACTION";
      default:
        return "CASCADE";
    }
  }

  private formatDefault(value: unknown, fieldType: string): string | null {
    if (value === undefined || value === null) return null;

    if (typeof value === "function") {
      if (fieldType === "DateTimeField") return "CURRENT_TIMESTAMP";
      if (fieldType === "DateField") return "CURRENT_DATE";
      if (fieldType === "TimeField") return "CURRENT_TIME";
      return null;
    }

    if (typeof value === "string") {
      return `'${value.replace(/'/g, "''")}'`;
    }
    if (typeof value === "number") return String(value);
    if (typeof value === "boolean") return value ? "1" : "0";
    if (value instanceof Date) return `'${value.toISOString()}'`;
    if (typeof value === "object") {
      return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
    }

    return null;
  }

  private buildColumnDefinition(
    fieldName: string,
    fieldType: string,
    field: unknown,
    explicitColumnName?: string,
    inCompositePk = false,
  ): string | null {
    if (
      fieldType === "ManyToManyField" || fieldType === "CompositePrimaryKey"
    ) {
      return null;
    }

    const options = getFieldOptions(field);
    let columnName = explicitColumnName ??
      (options.dbColumn as string | undefined) ?? fieldName;
    let sqlType = FIELD_TYPE_MAP[fieldType];

    if (!sqlType) {
      console.warn(
        `[alexi] buildColumnDefinition: unknown field type "${fieldType}" for column "${fieldName}" — column will be skipped.`,
      );
      return null;
    }

    // ForeignKey / OneToOneField: match referenced PK column type & emit REFERENCES
    let referencesClause = "";
    if (fieldType === "ForeignKey" || fieldType === "OneToOneField") {
      columnName = explicitColumnName ??
        (options.dbColumn as string | undefined) ??
        `${fieldName}_id`;
      const pkInfo = this.getRelatedPkInfo(
        options.relatedModel,
        options.toField as string | undefined,
      );
      sqlType = fieldType === "OneToOneField"
        ? `${pkInfo.sqlType} UNIQUE`
        : pkInfo.sqlType;

      if (options.relatedModel) {
        const refTable = this.getRelatedTableName(options.relatedModel);
        const onDelete = this.mapOnDelete(options.onDelete as string);
        referencesClause = ` REFERENCES ${this.quote(refTable)}(${
          this.quote(pkInfo.column)
        }) ON DELETE ${onDelete}`;
      }
    }

    if (fieldType === "CharField" && options.maxLength) {
      sqlType = "TEXT";
    }

    if (sqlType.includes("{column}")) {
      sqlType = sqlType.replace(/{column}/g, this.quote(columnName));
    }

    const parts: string[] = [this.quote(columnName), sqlType];

    // PRIMARY KEY (for non-AutoField single primary keys like UUIDField, CharField)
    if (
      !inCompositePk && options.primaryKey && !sqlType.includes("PRIMARY KEY")
    ) {
      parts.push("PRIMARY KEY");
    }

    // NOT NULL (constituent columns of a composite primary key are always NOT NULL)
    if (inCompositePk || (options.null === false && !options.primaryKey)) {
      parts.push("NOT NULL");
    }

    // UNIQUE (if not already in type string and not primaryKey)
    if (
      options.unique &&
      !options.primaryKey &&
      !fieldType.includes("AutoField") &&
      !sqlType.includes("UNIQUE")
    ) {
      parts.push("UNIQUE");
    }

    // DEFAULT
    if (options.default !== undefined && options.default !== null) {
      const defaultValue = this.formatDefault(options.default, fieldType);
      if (defaultValue !== null) {
        parts.push(`DEFAULT ${defaultValue}`);
      }
    }

    return parts.join(" ") + referencesClause;
  }

  private buildCreateIndexSQL(
    tableName: string,
    columns: string[],
    options?: CreateIndexOptions,
  ): string {
    const indexName = options?.name ?? defaultIndexName(tableName, columns);
    const unique = options?.unique ? "UNIQUE " : "";
    const columnList = columns
      .map((c) => {
        const { name, descending } = parseIndexField(c);
        return descending ? `${this.quote(name)} DESC` : this.quote(name);
      })
      .join(", ");

    let sql = `CREATE ${unique}INDEX IF NOT EXISTS ${this.quote(indexName)} ` +
      `ON ${this.quote(tableName)} (${columnList})`;
    if (options?.where) {
      sql += ` WHERE ${options.where}`;
    }
    return sql;
  }

  // ==========================================================================
  // Table Operations
  // ==========================================================================

  /**
   * Create a table for a model, including foreign key constraints,
   * `meta.uniqueTogether`, `meta.indexes`, `field.options.dbIndex`, and
   * auto-created `ManyToManyField` through tables.
   */
  async createTable(model: typeof Model): Promise<void> {
    const ownMeta: ModelMeta =
      Object.prototype.hasOwnProperty.call(model, "meta") ? model.meta : {};
    if (ownMeta.abstract) {
      throw new Error(
        `Cannot create table for abstract model '${model.name}'.`,
      );
    }

    const tableName = model.getTableName();
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)();
    // Ensure fields are initialized so getColumnName() works accurately
    if (typeof instance.getFields === "function") {
      instance.getFields();
    }

    const columns: string[] = [];
    const constraints: string[] = [];
    const dbIndexColumns: string[] = [];
    const m2mFields: Array<{ name: string; field: unknown }> = [];

    // Detect CompositePrimaryKey (Django 5.2-style virtual field)
    let compositePkField: CompositePrimaryKey | null = null;
    const compositePkFieldSet = new Set<string>();
    for (const [fieldName, field] of Object.entries(instance)) {
      if (fieldName.startsWith("_") || fieldName === "pk") continue;
      if (field instanceof CompositePrimaryKey) {
        compositePkField = field;
        for (const f of field.fields) {
          compositePkFieldSet.add(f);
        }
        break;
      }
    }

    for (const [fieldName, field] of Object.entries(instance)) {
      if (fieldName.startsWith("_") || fieldName === "pk") continue;
      const fieldType = getFieldType(field);
      if (!fieldType) continue;

      if (fieldType === "CompositePrimaryKey") {
        continue;
      }

      if (fieldType === "ManyToManyField") {
        m2mFields.push({ name: fieldName, field });
        continue;
      }

      const inCompositePk = compositePkFieldSet.has(fieldName);
      const columnDef = this.buildColumnDefinition(
        fieldName,
        fieldType,
        field,
        undefined,
        inCompositePk,
      );
      if (columnDef) {
        columns.push(columnDef);
        const opts = getFieldOptions(field);
        if (opts.dbIndex && !opts.primaryKey && !opts.unique) {
          dbIndexColumns.push(this.resolveColumnName(instance, fieldName));
        }
      }
    }

    if (columns.length === 0) {
      throw new Error(`Model ${model.name} has no valid fields`);
    }

    // CompositePrimaryKey table-level PRIMARY KEY constraint
    if (compositePkField) {
      const pkCols = compositePkField.fields.map((f) => {
        if (!(f in instance)) {
          throw new Error(
            `CompositePrimaryKey on '${model.name}' references nonexistent field '${f}'.`,
          );
        }
        return this.quote(this.resolveColumnName(instance, f));
      });
      constraints.push(`PRIMARY KEY (${pkCols.join(", ")})`);
    }

    // ModelMeta.uniqueTogether constraints
    const meta = model.meta ?? {};
    if (meta.uniqueTogether && meta.uniqueTogether.length > 0) {
      for (const tuple of meta.uniqueTogether) {
        if (tuple.length === 0) continue;
        const cols = tuple.map((f) =>
          this.quote(this.resolveColumnName(instance, f))
        );
        constraints.push(`UNIQUE (${cols.join(", ")})`);
      }
    }

    const statements: SQLStatement[] = [];

    const allParts = [...columns, ...constraints];
    const tableSql = `CREATE TABLE IF NOT EXISTS ${
      this.quote(tableName)
    } (\n  ${allParts.join(",\n  ")}\n)`;
    statements.push({ sql: tableSql, description: tableSql.substring(0, 80) });

    // Create field-level dbIndex indexes
    for (const col of dbIndexColumns) {
      const idxSql = this.buildCreateIndexSQL(tableName, [col]);
      statements.push({ sql: idxSql, description: idxSql.substring(0, 80) });
    }

    // Create ModelMeta.indexes
    if (meta.indexes && meta.indexes.length > 0) {
      for (const idx of meta.indexes) {
        if (!idx.fields || idx.fields.length === 0) continue;
        const cols = idx.fields.map((f) => {
          const { name, descending } = parseIndexField(f);
          const col = this.resolveColumnName(instance, name);
          return descending ? `-${col}` : col;
        });
        const idxSql = this.buildCreateIndexSQL(tableName, cols, {
          name: idx.name,
          unique: idx.unique,
        });
        statements.push({ sql: idxSql, description: idxSql.substring(0, 80) });
      }
    }

    // Create auto-generated ManyToMany through tables
    for (const { name, field } of m2mFields) {
      const opts = getFieldOptions(field);
      if (opts.through || opts.autoCreated === false) {
        continue;
      }
      if (!opts.relatedModel) continue;

      const throughTable = `${tableName}_${name}`;
      const sourcePkInfo = this.getRelatedPkInfo(model);
      const targetTable = this.getRelatedTableName(opts.relatedModel);
      const targetPkInfo = this.getRelatedPkInfo(opts.relatedModel);

      const targetModelClass = this.resolveRelatedModelClass(opts.relatedModel);
      const isSelf = targetModelClass === (model as unknown as new () => Model);
      const sourceName = model.name.toLowerCase();
      const targetName = targetModelClass
        ? targetModelClass.name.toLowerCase()
        : String(opts.relatedModel).toLowerCase();
      const sourceCol = isSelf ? `from_${sourceName}_id` : `${sourceName}_id`;
      const targetCol = isSelf ? `to_${targetName}_id` : `${targetName}_id`;

      const m2mSql =
        `CREATE TABLE IF NOT EXISTS ${this.quote(throughTable)} (\n` +
        `  "id" INTEGER PRIMARY KEY AUTOINCREMENT,\n` +
        `  ${
          this.quote(sourceCol)
        } ${sourcePkInfo.sqlType} NOT NULL REFERENCES ${
          this.quote(tableName)
        }(${this.quote(sourcePkInfo.column)}) ON DELETE CASCADE,\n` +
        `  ${
          this.quote(targetCol)
        } ${targetPkInfo.sqlType} NOT NULL REFERENCES ${
          this.quote(targetTable)
        }(${this.quote(targetPkInfo.column)}) ON DELETE CASCADE,\n` +
        `  UNIQUE (${this.quote(sourceCol)}, ${this.quote(targetCol)})\n` +
        `)`;
      statements.push({ sql: m2mSql, description: m2mSql.substring(0, 80) });
    }

    await this.executeStatements(statements);
  }

  /**
   * Drop a table by model class or table name.
   */
  async dropTable(modelOrTableName: typeof Model | string): Promise<void> {
    const tableName = typeof modelOrTableName === "string"
      ? modelOrTableName
      : modelOrTableName.getTableName();

    const statements: SQLStatement[] = [];

    // If a Model class was given, also drop auto-created M2M through tables
    if (typeof modelOrTableName !== "string") {
      try {
        // deno-lint-ignore no-explicit-any
        const instance = new (modelOrTableName as any)();
        for (const [fieldName, field] of Object.entries(instance)) {
          if (fieldName.startsWith("_") || fieldName === "pk") continue;
          if (getFieldType(field) === "ManyToManyField") {
            const opts = getFieldOptions(field);
            if (!opts.through && opts.autoCreated !== false) {
              const sql = `DROP TABLE IF EXISTS ${
                this.quote(`${tableName}_${fieldName}`)
              }`;
              statements.push({ sql, description: sql.substring(0, 80) });
            }
          }
        }
      } catch {
        // Ignore instantiation errors during drop
      }
    }

    const dropSql = `DROP TABLE IF EXISTS ${this.quote(tableName)}`;
    statements.push({ sql: dropSql, description: dropSql.substring(0, 80) });

    await this.executeStatements(statements);
  }

  /**
   * Rename a table (requires SQLite ≥ 3.25.0).
   */
  async renameTable(oldName: string, newName: string): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.quote(oldName)} RENAME TO ${this.quote(newName)}`,
    );
  }

  /**
   * Check whether a table exists in the database.
   */
  async tableExists(tableName: string): Promise<boolean> {
    if (this._dryRun) return false;
    const rows = await this.queryRows<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name=?`,
      [tableName],
    );
    return Number(rows[0]?.cnt ?? 0) > 0;
  }

  /**
   * Check whether a column exists in the given table.
   */
  async columnExists(
    tableName: string,
    columnName: string,
  ): Promise<boolean> {
    if (this._dryRun) return false;
    const rows = await this.queryRows<{ name: string }>(
      `PRAGMA table_info(${this.quote(tableName)})`,
    );
    return rows.some((r) => r.name === columnName);
  }

  // ==========================================================================
  // Field & Column Operations
  // ==========================================================================

  /**
   * Add a field defined on a model to an existing table.
   */
  async addField(model: typeof Model, fieldName: string): Promise<void> {
    const tableName = model.getTableName();
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)();
    const field = (instance as Record<string, unknown>)[fieldName];

    if (!field) {
      throw new Error(`Field ${fieldName} not found on model ${model.name}`);
    }

    await this.addColumn(tableName, fieldName, field as AnyField);
  }

  /**
   * Remove a field from a model's table (SQLite ≥ 3.35.0 `DROP COLUMN`).
   */
  async removeField(model: typeof Model, fieldName: string): Promise<void> {
    const tableName = model.getTableName();
    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)();
    if (typeof instance.getFields === "function") {
      instance.getFields();
    }
    const columnName = this.resolveColumnName(instance, fieldName);
    await this.dropColumn(tableName, columnName);
  }

  /**
   * Add a column to an existing table.
   */
  async addColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void> {
    const fieldType = getFieldType(field);
    if (!fieldType) {
      throw new Error(`Cannot determine type for field "${columnName}"`);
    }

    const columnDef = this.buildColumnDefinition(columnName, fieldType, field);
    if (!columnDef) {
      throw new Error(
        `Cannot build column definition for field "${columnName}" (type: ${fieldType})`,
      );
    }

    await this.execute(
      `ALTER TABLE ${this.quote(tableName)} ADD COLUMN ${columnDef}`,
    );
  }

  /**
   * Drop a column from a table (requires SQLite ≥ 3.35.0).
   */
  async dropColumn(tableName: string, columnName: string): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.quote(tableName)} DROP COLUMN ${
        this.quote(columnName)
      }`,
    );
  }

  /**
   * Rename a column (requires SQLite ≥ 3.25.0).
   */
  async renameColumn(
    tableName: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.quote(tableName)} RENAME COLUMN ${
        this.quote(oldName)
      } TO ${this.quote(newName)}`,
    );
  }

  /**
   * Alter a column's type or constraints.
   *
   * SQLite does not support `ALTER COLUMN` directly; migrations use
   * `MigrationSchemaEditor.alterField()` (add temp → copy → deprecate → rename).
   */
  async alterColumn(
    _tableName: string,
    columnName: string,
    _field: AnyField,
  ): Promise<void> {
    await Promise.resolve();
    throw new Error(
      `SQLite does not support ALTER COLUMN for column "${columnName}". ` +
        `Use MigrationSchemaEditor.alterField() or recreate the table instead.`,
    );
  }

  // ==========================================================================
  // Index Operations
  // ==========================================================================

  /**
   * Create an index on a model or table.
   */
  async createIndex(
    modelOrTable: typeof Model | string,
    columns: string[],
    options?: CreateIndexOptions,
  ): Promise<void> {
    const tableName = typeof modelOrTable === "string"
      ? modelOrTable
      : modelOrTable.getTableName();
    const sql = this.buildCreateIndexSQL(tableName, columns, options);
    await this.execute(sql);
  }

  /**
   * Drop an index by `(indexName)` or `(model, indexName)`.
   */
  async dropIndex(
    modelOrIndexName: typeof Model | string,
    indexName?: string,
  ): Promise<void> {
    const resolved = typeof modelOrIndexName === "string"
      ? modelOrIndexName
      : (indexName ?? "");
    await this.execute(`DROP INDEX IF EXISTS ${this.quote(resolved)}`);
  }

  // ==========================================================================
  // Data Operations
  // ==========================================================================

  /**
   * Copy data from one column to another within the same table.
   */
  async copyColumnData(
    tableName: string,
    sourceColumn: string,
    targetColumn: string,
    transform?: string,
  ): Promise<void> {
    const source = transform ?? this.quote(sourceColumn);
    await this.execute(
      `UPDATE ${this.quote(tableName)} SET ${
        this.quote(targetColumn)
      } = ${source}`,
    );
  }

  // ==========================================================================
  // Constraint Operations
  // ==========================================================================

  /**
   * Add a foreign key constraint.
   *
   * SQLite does not support adding foreign keys via `ALTER TABLE`; declare FKs
   * in `CREATE TABLE` via {@link createTable}.
   */
  async addForeignKey(
    _tableName: string,
    _columnName: string,
    _referencedTable: string,
    _referencedColumn: string,
    _onDelete = "CASCADE",
  ): Promise<void> {
    await Promise.resolve();
  }

  /**
   * Drop a named constraint (no-op on SQLite).
   */
  async dropConstraint(
    _tableName: string,
    _constraintName: string,
  ): Promise<void> {
    await Promise.resolve();
  }

  // ==========================================================================
  // Migration Lifecycle & Table-Rebuild Operations
  // ==========================================================================

  private static readonly _DESTRUCTIVE_ON_DELETE_ACTIONS = new Set([
    "CASCADE",
    "SET NULL",
    "SET DEFAULT",
  ]);
  private static readonly _ORIG_COL_META_PREFIX = "/* alexi:orig=";
  private static readonly _ORIG_COL_META_REGEX =
    /\s*\/\*\s*alexi:orig=([0-9a-fA-F]+)\s*\*\//;

  /**
   * Whether this SQLite engine allows disabling `PRAGMA foreign_keys = OFF`
   * across DDL table rebuilds.
   *
   * Native SQLite connections support turning `PRAGMA foreign_keys = OFF`
   * outside a transaction. Cloudflare D1 enforces foreign keys across every
   * `db.batch()` execution and does not persist `PRAGMA foreign_keys = OFF`
   * across DDL drops, so `D1SchemaEditor` overrides this to `false`.
   */
  protected _canDisableForeignKeys(): boolean {
    return true;
  }

  /**
   * Suspend `PRAGMA foreign_keys` before a migration transaction starts so
   * SQLite table rebuilds (`DROP TABLE` + `ALTER TABLE RENAME`) do not trigger
   * `ON DELETE CASCADE` on child tables.
   */
  async beginMigration(): Promise<void> {
    if (this._dryRun || !this._canDisableForeignKeys()) return;
    try {
      const rows = await this.queryRows<{ foreign_keys?: number }>(
        "PRAGMA foreign_keys",
      );
      if (Number(rows[0]?.foreign_keys ?? 0) === 1) {
        await this.runDDL("PRAGMA foreign_keys = OFF");
        const after = await this.queryRows<{ foreign_keys?: number }>(
          "PRAGMA foreign_keys",
        );
        if (Number(after[0]?.foreign_keys ?? 1) === 0) {
          this._foreignKeysDisabledByMigration = true;
        }
      }
    } catch {
      // Some SQLite environments may disallow toggling PRAGMA foreign_keys;
      // table rebuilds will fail closed if destructive child FKs exist.
    }
  }

  /**
   * Verify foreign key integrity before committing a migration transaction
   * when {@link beginMigration} suspended `PRAGMA foreign_keys`.
   */
  async checkConstraints(): Promise<void> {
    if (this._dryRun) return;
    if (this._foreignKeysDisabledByMigration) {
      await this._assertForeignKeysValid();
    }
  }

  /**
   * Restore `PRAGMA foreign_keys = ON` after a migration transaction finishes.
   */
  async endMigration(_succeeded: boolean): Promise<void> {
    if (this._dryRun) return;
    if (this._foreignKeysDisabledByMigration) {
      this._foreignKeysDisabledByMigration = false;
      try {
        await this.runDDL("PRAGMA foreign_keys = ON");
      } catch {
        // Ignore if database handle was already closed
      }
    }
  }

  /**
   * Alter a column via SQLite table reconstruction while preserving the
   * deprecation model:
   * - The altered column gets the full requested DDL (`NOT NULL`, `UNIQUE`,
   *   `DEFAULT`, `CHECK`, `REFERENCES`, etc.).
   * - The original values are preserved in `deprecatedName` with `NOT NULL`
   *   and `UNIQUE` stripped so subsequent inserts are never blocked, while the
   *   original column DDL is embedded in an inline SQL comment so rollback can
   *   restore original constraints accurately.
   * - All other columns, table constraints, indexes, and triggers are kept.
   */
  async alterFieldWithDeprecation(
    tableName: string,
    columnName: string,
    deprecatedName: string,
    newField: AnyField,
    transform?: string,
  ): Promise<void> {
    const fieldType = getFieldType(newField);
    if (!fieldType) {
      throw new Error(`Cannot determine type for field "${columnName}"`);
    }

    const newColDef = this.buildColumnDefinition(
      columnName,
      fieldType,
      newField,
      columnName,
    );
    if (!newColDef) {
      throw new Error(
        `Cannot build column definition for field "${columnName}" (type: ${fieldType})`,
      );
    }

    if (this._dryRun) {
      const rebuildTable = `_alexi_rebuild_${tableName}`;
      await this.execute(
        `-- Rebuild table ${this.quote(tableName)} to alter column ${
          this.quote(columnName)
        } (${newColDef}) and preserve ${this.quote(deprecatedName)}`,
      );
      await this.execute(
        `ALTER TABLE ${this.quote(rebuildTable)} RENAME TO ${
          this.quote(tableName)
        }`,
      );
      return;
    }

    const { parsed, existingCols, indexes, triggers } = await this
      ._inspectTableForRebuild(tableName);

    const oldColInfo = existingCols.find((c) => c.name === columnName);
    if (!oldColInfo) {
      throw new Error(
        `Column "${columnName}" does not exist on table "${tableName}"`,
      );
    }

    const oldColParsed = parsed.columns.find((c) => c.name === columnName);
    if (!oldColParsed) {
      throw new Error(
        `Could not locate column "${columnName}" in DDL for table "${tableName}"`,
      );
    }

    // Build relaxed deprecated column definition (nullable, non-unique) while
    // storing the original column DDL in an inline comment so rollback restores
    // NOT NULL, UNIQUE, DEFAULT, CHECK, REFERENCES, etc.
    const origColSql = this._stripOrigColumnMeta(oldColParsed.sql);
    const origMetaComment = this._encodeOrigColumnMeta(origColSql);
    const deprecatedType = oldColInfo.type.trim();
    const deprecatedColDef = deprecatedType.length > 0
      ? `${this.quote(deprecatedName)} ${deprecatedType} ${origMetaComment}`
      : `${this.quote(deprecatedName)} ${origMetaComment}`;

    const rebuiltColDefs: string[] = [];
    const targetCols: string[] = [];
    const selectExprs: string[] = [];

    const options = getFieldOptions(newField);
    const defaultSql = options.null === false &&
        options.default !== undefined &&
        options.default !== null
      ? this.formatDefault(options.default, fieldType)
      : null;

    for (const col of parsed.columns) {
      if (col.name === deprecatedName) {
        // Drop stale deprecated column from a prior rollback cycle
        continue;
      }
      if (col.name === columnName) {
        rebuiltColDefs.push(newColDef);
        targetCols.push(this.quote(columnName));
        if (transform) {
          selectExprs.push(transform);
        } else if (defaultSql !== null) {
          selectExprs.push(
            `COALESCE(${this.quote(columnName)}, ${defaultSql})`,
          );
        } else {
          selectExprs.push(this.quote(columnName));
        }
      } else {
        rebuiltColDefs.push(col.sql);
        targetCols.push(this.quote(col.name));
        selectExprs.push(this.quote(col.name));
      }
    }

    // Append relaxed deprecated column storing the pre-alter values
    rebuiltColDefs.push(deprecatedColDef);
    targetCols.push(this.quote(deprecatedName));
    selectExprs.push(this.quote(columnName));

    await this._rebuildTable({
      tableName,
      columnDefs: rebuiltColDefs,
      constraints: parsed.constraints,
      tableOptions: parsed.tableOptions,
      targetCols,
      selectExprs,
      indexes,
      triggers,
    });
  }

  /**
   * Reverse an `alterFieldWithDeprecation()` via SQLite table reconstruction
   * so data and original column constraints (`NOT NULL`, `UNIQUE`, `DEFAULT`,
   * etc.) are restored from `deprecatedName` → `columnName` while keeping
   * `deprecatedName` nullable and non-unique (never blocking inserts or cleanup).
   */
  async reverseAlterFieldWithDeprecation(
    tableName: string,
    columnName: string,
    deprecatedName: string,
  ): Promise<void> {
    if (this._dryRun) {
      await this.execute(
        `-- Rebuild table ${this.quote(tableName)} to restore ${
          this.quote(columnName)
        } from ${this.quote(deprecatedName)}`,
      );
      return;
    }

    const { parsed, existingCols, indexes, triggers } = await this
      ._inspectTableForRebuild(tableName);

    const currentColInfo = existingCols.find((c) => c.name === columnName);
    const depColInfo = existingCols.find((c) => c.name === deprecatedName);
    if (!currentColInfo || !depColInfo) {
      throw new Error(
        `Cannot reverse alterField on "${tableName}": missing "${columnName}" or "${deprecatedName}"`,
      );
    }

    const depColParsed = parsed.columns.find((c) => c.name === deprecatedName);
    const savedOrigColDef = depColParsed
      ? this._decodeOrigColumnMeta(depColParsed.sql, columnName)
      : null;

    const restoredType = depColInfo.type.trim();
    const restoredColDef = savedOrigColDef ??
      (restoredType.length > 0
        ? `${this.quote(columnName)} ${restoredType}`
        : this.quote(columnName));

    const parkedType = currentColInfo.type.trim();
    const parkedColDef = parkedType.length > 0
      ? `${this.quote(deprecatedName)} ${parkedType}`
      : this.quote(deprecatedName);

    const rebuiltColDefs: string[] = [];
    const targetCols: string[] = [];
    const selectExprs: string[] = [];

    for (const col of parsed.columns) {
      if (col.name === columnName) {
        rebuiltColDefs.push(restoredColDef);
        targetCols.push(this.quote(columnName));
        selectExprs.push(
          `COALESCE(${this.quote(deprecatedName)}, ${this.quote(columnName)})`,
        );
      } else if (col.name === deprecatedName) {
        rebuiltColDefs.push(parkedColDef);
        targetCols.push(this.quote(deprecatedName));
        selectExprs.push(this.quote(columnName));
      } else {
        rebuiltColDefs.push(col.sql);
        targetCols.push(this.quote(col.name));
        selectExprs.push(this.quote(col.name));
      }
    }

    await this._rebuildTable({
      tableName,
      columnDefs: rebuiltColDefs,
      constraints: parsed.constraints,
      tableOptions: parsed.tableOptions,
      targetCols,
      selectExprs,
      indexes,
      triggers,
    });
  }

  /**
   * Update table-level `UNIQUE (...)` (`uniqueTogether`) constraints via
   * SQLite table reconstruction, preserving all columns, data, inline
   * constraints, foreign keys, indexes, and triggers.
   */
  async alterUniqueTogether(
    tableName: string,
    _oldUniqueTogether: string[][],
    newUniqueTogether: string[][],
  ): Promise<void> {
    if (this._dryRun) {
      const clauses = newUniqueTogether
        .filter((t) => t.length > 0)
        .map((t) => `UNIQUE (${t.map((c) => this.quote(c)).join(", ")})`);
      await this.execute(
        `-- Rebuild table ${this.quote(tableName)} with uniqueTogether: ${
          clauses.join(", ") || "(none)"
        }`,
      );
      return;
    }

    const { parsed, indexes, triggers } = await this._inspectTableForRebuild(
      tableName,
    );

    // Keep all non-UNIQUE table constraints (PRIMARY KEY, FOREIGN KEY, CHECK)
    const preservedConstraints = parsed.constraints.filter(
      (c) => !this._isTableUniqueConstraint(c),
    );

    // Add deduplicated new uniqueTogether constraints
    const seen = new Set<string>();
    const newUniqueConstraints: string[] = [];
    for (const tuple of newUniqueTogether) {
      if (tuple.length === 0) continue;
      const key = [...tuple].sort().join("\0");
      if (seen.has(key)) continue;
      seen.add(key);
      const cols = tuple.map((c) => this.quote(c)).join(", ");
      newUniqueConstraints.push(`UNIQUE (${cols})`);
    }

    const colDefs = parsed.columns.map((c) => c.sql);
    const colNames = parsed.columns.map((c) => this.quote(c.name));

    await this._rebuildTable({
      tableName,
      columnDefs: colDefs,
      constraints: [...preservedConstraints, ...newUniqueConstraints],
      tableOptions: parsed.tableOptions,
      targetCols: colNames,
      selectExprs: colNames,
      indexes,
      triggers,
    });
  }

  private async _inspectTableForRebuild(tableName: string): Promise<{
    parsed: {
      columns: Array<{ name: string; sql: string }>;
      constraints: string[];
      tableOptions: string;
    };
    existingCols: Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    indexes: Array<{ name: string; sql: string }>;
    triggers: Array<{ name: string; sql: string }>;
  }> {
    const tableRows = await this.queryRows<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
      [tableName],
    );
    const tableSql = tableRows[0]?.sql;
    if (!tableSql) {
      throw new Error(`Table "${tableName}" does not exist`);
    }

    const existingCols = await this.queryRows<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>(`PRAGMA table_info(${this.quote(tableName)})`);

    const indexes = await this.queryRows<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
      [tableName],
    );

    const triggers = await this.queryRows<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL`,
      [tableName],
    );

    const parsed = this._parseCreateTableDDL(tableSql);
    return { parsed, existingCols, indexes, triggers };
  }

  private async _rebuildTable(params: {
    tableName: string;
    columnDefs: string[];
    constraints: string[];
    tableOptions: string;
    targetCols: string[];
    selectExprs: string[];
    indexes: Array<{ name: string; sql: string }>;
    triggers: Array<{ name: string; sql: string }>;
  }): Promise<void> {
    const {
      tableName,
      columnDefs,
      constraints,
      tableOptions,
      targetCols,
      selectExprs,
      indexes,
      triggers,
    } = params;

    const rebuildTable = `_alexi_rebuild_${tableName}`;
    const allParts = [...columnDefs, ...constraints];
    const suffix = tableOptions.length > 0 ? ` ${tableOptions}` : "";

    const createSql = `CREATE TABLE ${this.quote(rebuildTable)} (\n  ${
      allParts.join(",\n  ")
    }\n)${suffix}`;
    const insertSql = `INSERT INTO ${this.quote(rebuildTable)} (${
      targetCols.join(", ")
    }) SELECT ${selectExprs.join(", ")} FROM ${this.quote(tableName)}`;
    const dropSql = `DROP TABLE ${this.quote(tableName)}`;
    const renameSql = `ALTER TABLE ${this.quote(rebuildTable)} RENAME TO ${
      this.quote(tableName)
    }`;

    const statements: SQLStatement[] = [
      { sql: createSql, description: createSql.substring(0, 80) },
      { sql: insertSql, description: insertSql.substring(0, 80) },
      { sql: dropSql, description: dropSql.substring(0, 80) },
      { sql: renameSql, description: renameSql.substring(0, 80) },
      ...indexes.map((idx) => ({
        sql: idx.sql,
        description: idx.sql.substring(0, 80),
      })),
      ...triggers.map((trig) => ({
        sql: trig.sql,
        description: trig.sql.substring(0, 80),
      })),
    ];

    await this._withForeignKeysSuspended(tableName, async () => {
      try {
        await this.executeStatements(statements);
      } catch (err) {
        // Best-effort cleanup if a non-transactional direct call failed before
        // DROP TABLE ran, leaving the temporary rebuild table behind.
        try {
          const origExists = await this.tableExists(tableName);
          const tempExists = await this.tableExists(rebuildTable);
          if (origExists && tempExists) {
            await this.runDDL(
              `DROP TABLE IF EXISTS ${this.quote(rebuildTable)}`,
            );
          }
        } catch {
          // Ignore cleanup errors
        }
        throw err;
      }
    });
  }

  private async _withForeignKeysSuspended(
    tableName: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    if (this._dryRun) {
      await fn();
      return;
    }

    if (this._foreignKeysDisabledByMigration) {
      // Double-check PRAGMA foreign_keys is genuinely OFF right now so a
      // backend that resets PRAGMA state between calls can never silently
      // cascade-delete child rows.
      let stillDisabled = false;
      try {
        const check = await this.queryRows<{ foreign_keys?: number }>(
          "PRAGMA foreign_keys",
        );
        stillDisabled = Number(check[0]?.foreign_keys ?? 1) === 0;
      } catch {
        stillDisabled = false;
      }

      if (!stillDisabled) {
        await this._assertNoDestructiveReferencingForeignKeys(tableName);
      }
      await fn();
      await this._assertForeignKeysValid("after table rebuild");
      return;
    }

    // Direct call outside MigrationExecutor, or backend (like Cloudflare D1)
    // where PRAGMA foreign_keys cannot be disabled across DDL rebuilds.
    let disabledHere = false;
    let foreignKeysStillActive = true;

    if (this._canDisableForeignKeys()) {
      try {
        const rows = await this.queryRows<{ foreign_keys?: number }>(
          "PRAGMA foreign_keys",
        );
        const fkOn = Number(rows[0]?.foreign_keys ?? 1) === 1;
        if (!fkOn) {
          foreignKeysStillActive = false;
        } else {
          await this.runDDL("PRAGMA foreign_keys = OFF");
          const after = await this.queryRows<{ foreign_keys?: number }>(
            "PRAGMA foreign_keys",
          );
          if (Number(after[0]?.foreign_keys ?? 1) === 0) {
            disabledHere = true;
            foreignKeysStillActive = false;
          }
        }
      } catch {
        // Treat PRAGMA errors conservatively: assume foreign keys are active.
        foreignKeysStillActive = true;
      }
    }

    if (foreignKeysStillActive) {
      // Foreign key enforcement remains active during DROP TABLE (e.g.
      // Cloudflare D1 or an already-open SQLite transaction). Refuse to drop a
      // parent table that has referencing child tables with ON DELETE CASCADE,
      // SET NULL, or SET DEFAULT, because DROP TABLE would silently delete or
      // mutate child rows even with PRAGMA defer_foreign_keys = ON.
      await this._assertNoDestructiveReferencingForeignKeys(tableName);

      if (this._canDisableForeignKeys()) {
        try {
          await this.runDDL("PRAGMA defer_foreign_keys = ON");
        } catch {
          // Ignore PRAGMA errors on restricted SQLite engines
        }
      }
    }

    try {
      await fn();
      if (disabledHere) {
        await this._assertForeignKeysValid("after table rebuild");
      }
    } finally {
      if (disabledHere) {
        try {
          await this.runDDL("PRAGMA foreign_keys = ON");
        } catch {
          // Ignore restore errors
        }
      }
    }
  }

  private async _assertNoDestructiveReferencingForeignKeys(
    tableName: string,
  ): Promise<void> {
    const tables = await this.queryRows<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'`,
    );

    const targetLower = tableName.toLowerCase();
    const rebuildLower = `_alexi_rebuild_${tableName}`.toLowerCase();
    const destructiveRefs: string[] = [];

    for (const { name: childTable } of tables) {
      const childLower = childTable.toLowerCase();
      if (
        childLower.startsWith("sqlite_") ||
        childLower.startsWith("_cf_") ||
        childLower === rebuildLower
      ) {
        continue;
      }

      const fks = await this.queryRows<{
        table: string;
        from: string;
        on_delete: string;
      }>(`PRAGMA foreign_key_list(${this.quote(childTable)})`);

      for (const fk of fks) {
        if (String(fk.table ?? "").toLowerCase() !== targetLower) {
          continue;
        }
        const onDelete = String(fk.on_delete ?? "").trim().toUpperCase();
        if (
          BaseSQLiteSchemaEditor._DESTRUCTIVE_ON_DELETE_ACTIONS.has(onDelete)
        ) {
          destructiveRefs.push(
            `"${childTable}"."${fk.from}" (ON DELETE ${onDelete})`,
          );
        }
      }
    }

    if (destructiveRefs.length > 0) {
      throw new Error(
        `Cannot rebuild table "${tableName}" while SQLite foreign key enforcement ` +
          `cannot be disabled (e.g. Cloudflare D1 or inside an active transaction): ` +
          `DROP TABLE "${tableName}" would silently trigger destructive foreign key ` +
          `actions on referencing table(s): ${destructiveRefs.join(", ")}. ` +
          `Refusing to rebuild to prevent data loss.`,
      );
    }
  }

  private _stripOrigColumnMeta(colSql: string): string {
    return colSql.replace(BaseSQLiteSchemaEditor._ORIG_COL_META_REGEX, "")
      .trim();
  }

  private _encodeOrigColumnMeta(origColSql: string): string {
    const bytes = new TextEncoder().encode(origColSql);
    let hex = "";
    for (const b of bytes) {
      hex += b.toString(16).padStart(2, "0");
    }
    return `${BaseSQLiteSchemaEditor._ORIG_COL_META_PREFIX}${hex} */`;
  }

  private _decodeOrigColumnMeta(
    depColSql: string,
    expectedColumnName: string,
  ): string | null {
    const match = BaseSQLiteSchemaEditor._ORIG_COL_META_REGEX.exec(depColSql);
    if (!match) return null;
    const hex = match[1];
    if (hex.length === 0 || hex.length % 2 !== 0) return null;

    try {
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        .trim();
      const leading = this._readLeadingToken(decoded);
      if (!leading || leading.value !== expectedColumnName) {
        return null;
      }
      return decoded;
    } catch {
      return null;
    }
  }

  private async _assertForeignKeysValid(context?: string): Promise<void> {
    const violations = await this.queryRows<{
      table: string;
      rowid: number;
      parent: string;
    }>("PRAGMA foreign_key_check");
    if (violations.length > 0) {
      const first = violations[0];
      const suffix = context ? ` ${context}` : "";
      throw new Error(
        `FOREIGN KEY constraint failed${suffix} (table "${first.table}", rowid ${first.rowid}, parent "${first.parent}")`,
      );
    }
  }

  /**
   * Parse a SQLite `CREATE TABLE` DDL string into top-level column definitions,
   * table-level constraints, and trailing table options (`STRICT`, `WITHOUT ROWID`).
   */
  private _parseCreateTableDDL(tableSql: string): {
    columns: Array<{ name: string; sql: string }>;
    constraints: string[];
    tableOptions: string;
  } {
    const openIdx = this._findTopLevelChar(tableSql, "(", 0);
    if (openIdx === -1) {
      throw new Error(`Invalid SQLite CREATE TABLE DDL: ${tableSql}`);
    }

    const closeIdx = this._findMatchingParen(tableSql, openIdx);
    if (closeIdx === -1) {
      throw new Error(`Unmatched parenthesis in SQLite DDL: ${tableSql}`);
    }

    const body = tableSql.slice(openIdx + 1, closeIdx);
    const tableOptions = tableSql.slice(closeIdx + 1).trim();
    const items = this._splitTopLevelComma(body);

    const columns: Array<{ name: string; sql: string }> = [];
    const constraints: string[] = [];

    const tableConstraintKeywords = new Set([
      "CONSTRAINT",
      "PRIMARY",
      "UNIQUE",
      "CHECK",
      "FOREIGN",
    ]);

    for (const rawItem of items) {
      const item = rawItem.trim();
      if (item.length === 0) continue;

      const token = this._readLeadingToken(item);
      if (!token) {
        constraints.push(item);
        continue;
      }

      if (
        !token.quoted && tableConstraintKeywords.has(token.value.toUpperCase())
      ) {
        constraints.push(item);
      } else {
        columns.push({ name: token.value, sql: item });
      }
    }

    return { columns, constraints, tableOptions };
  }

  private _isTableUniqueConstraint(constraintSql: string): boolean {
    let rest = this._skipWhitespaceAndComments(constraintSql, 0);
    const first = this._readLeadingToken(constraintSql.slice(rest));
    if (!first) return false;

    if (!first.quoted && first.value.toUpperCase() === "CONSTRAINT") {
      rest += first.endIndex;
      rest = this._skipWhitespaceAndComments(constraintSql, rest);
      const nameTok = this._readLeadingToken(constraintSql.slice(rest));
      if (!nameTok) return false;
      rest += nameTok.endIndex;
      rest = this._skipWhitespaceAndComments(constraintSql, rest);
      const kwTok = this._readLeadingToken(constraintSql.slice(rest));
      if (!kwTok || kwTok.quoted) return false;
      return kwTok.value.toUpperCase() === "UNIQUE";
    }

    return !first.quoted && first.value.toUpperCase() === "UNIQUE";
  }

  private _skipWhitespaceAndComments(sql: string, start: number): number {
    let i = start;
    const len = sql.length;
    while (i < len) {
      if (/\s/.test(sql[i])) {
        i++;
      } else if (sql[i] === "-" && sql[i + 1] === "-") {
        i += 2;
        while (i < len && sql[i] !== "\n") i++;
      } else if (sql[i] === "/" && sql[i + 1] === "*") {
        i += 2;
        while (i < len - 1 && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
        i = Math.min(i + 2, len);
      } else {
        break;
      }
    }
    return i;
  }

  private _skipQuotedOrComment(sql: string, i: number): number {
    const ch = sql[i];
    const len = sql.length;
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          return j + 1;
        }
        j++;
      }
      return len;
    }
    if (ch === "[") {
      const close = sql.indexOf("]", i + 1);
      return close === -1 ? len : close + 1;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      return nl === -1 ? len : nl + 1;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      return end === -1 ? len : end + 2;
    }
    return i;
  }

  private _findTopLevelChar(
    sql: string,
    target: string,
    start: number,
  ): number {
    let i = start;
    const len = sql.length;
    while (i < len) {
      const next = this._skipQuotedOrComment(sql, i);
      if (next !== i) {
        i = next;
        continue;
      }
      if (sql[i] === target) return i;
      i++;
    }
    return -1;
  }

  private _findMatchingParen(sql: string, openIdx: number): number {
    let depth = 0;
    let i = openIdx;
    const len = sql.length;
    while (i < len) {
      const next = this._skipQuotedOrComment(sql, i);
      if (next !== i) {
        i = next;
        continue;
      }
      if (sql[i] === "(") depth++;
      else if (sql[i] === ")") {
        depth--;
        if (depth === 0) return i;
      }
      i++;
    }
    return -1;
  }

  private _splitTopLevelComma(body: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    let i = 0;
    const len = body.length;

    while (i < len) {
      const next = this._skipQuotedOrComment(body, i);
      if (next !== i) {
        i = next;
        continue;
      }
      const ch = body[i];
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      } else if (ch === "," && depth === 0) {
        parts.push(body.slice(start, i));
        start = i + 1;
      }
      i++;
    }
    parts.push(body.slice(start));
    return parts;
  }

  private _readLeadingToken(
    sql: string,
  ): { value: string; quoted: boolean; endIndex: number } | null {
    const start = this._skipWhitespaceAndComments(sql, 0);
    if (start >= sql.length) return null;

    const ch = sql[start];
    if (ch === '"' || ch === "`") {
      let j = start + 1;
      let val = "";
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            val += ch;
            j += 2;
            continue;
          }
          return { value: val, quoted: true, endIndex: j + 1 };
        }
        val += sql[j];
        j++;
      }
      return { value: val, quoted: true, endIndex: sql.length };
    }

    if (ch === "[") {
      const close = sql.indexOf("]", start + 1);
      if (close === -1) {
        return {
          value: sql.slice(start + 1),
          quoted: true,
          endIndex: sql.length,
        };
      }
      return {
        value: sql.slice(start + 1, close),
        quoted: true,
        endIndex: close + 1,
      };
    }

    const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(start));
    if (!match) return null;
    return {
      value: match[0],
      quoted: false,
      endIndex: start + match[0].length,
    };
  }

  // ==========================================================================
  // Raw SQL & Introspection
  // ==========================================================================

  /**
   * Execute a raw SQL statement.
   */
  async executeRaw(sql: string, params?: unknown[]): Promise<void> {
    await this.execute(sql, params);
  }

  /**
   * Return all SQL statements collected so far (useful in `dryRun` mode).
   */
  getGeneratedSQL(): SQLStatement[] {
    return [...this._statements];
  }

  /**
   * Get all table names in the database.
   */
  async getTables(): Promise<string[]> {
    const rows = await this.queryRows<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
    );
    return rows.map((r) => r.name);
  }

  /**
   * Get column information for a table.
   */
  async getColumns(tableName: string): Promise<SQLiteColumnInfo[]> {
    const rows = await this.queryRows<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>(`PRAGMA table_info(${this.quote(tableName)})`);

    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      nullable: r.notnull === 0,
      default: r.dflt_value,
    }));
  }
}
