/**
 * Unified SQLite Schema Editor
 *
 * Single schema editor implementation for SQLite, supporting both direct
 * `SchemaEditor` DDL operations and `IBackendSchemaEditor` migration
 * operations (including dry-run SQL collection, deprecation renames,
 * `OnDelete` foreign-key constraints, `ModelMeta.indexes`,
 * `ModelMeta.uniqueTogether`, and `ManyToManyField` through tables).
 *
 * @module
 */

import {
  type Field,
  type Model,
  type ModelMeta,
  ModelRegistry,
} from "@alexi/core/db";
import type { SchemaEditor } from "@alexi/core/db";
import type {
  CreateIndexOptions,
  IBackendSchemaEditor,
  SQLStatement,
} from "@alexi/core/db/migrations";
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
// SQLite DB handle contract
// ============================================================================

/**
 * Minimal synchronous DB interface used by {@link SQLiteSchemaEditor}.
 */
export interface SQLiteDB {
  /** Execute a SQL string with no result expectation. */
  exec(sql: string): void;
  /** Prepare a statement and return an object with an `all()` method. */
  prepare<T = Record<string, unknown>>(
    sql: string,
  ): { all(...params: unknown[]): T[] };
}

// ============================================================================
// Unified SQLiteSchemaEditor
// ============================================================================

/**
 * Unified schema editor for SQLite.
 *
 * Implements both {@link SchemaEditor} and {@link IBackendSchemaEditor}.
 * Pass `{ dryRun: true }` to collect generated SQL statements without
 * executing them against the database.
 *
 * @category Backends
 */
export class SQLiteSchemaEditor implements IBackendSchemaEditor, SchemaEditor {
  private _db: SQLiteDB;
  private _dryRun: boolean;
  private _statements: SQLStatement[] = [];

  /**
   * @param db - An open SQLite database handle.
   * @param options - Optional configuration (`dryRun`).
   */
  constructor(db: SQLiteDB, options?: { dryRun?: boolean }) {
    this._db = db;
    this._dryRun = options?.dryRun ?? false;
  }

  // ==========================================================================
  // Internal Utilities
  // ==========================================================================

  private quote(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
  }

  private execute(sql: string): void {
    this._statements.push({ sql, description: sql.substring(0, 80) });
    if (!this._dryRun) {
      this._db.exec(sql);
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
      try {
        const inst = new modelClass();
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
        const pkField = inst.getPrimaryKeyField();
        const pkType = getFieldType(pkField);
        return {
          column: pkField?.getColumnName() ?? "id",
          sqlType: pkType ? this.mapFkTargetSqlType(pkType) : "INTEGER",
        };
      } catch {
        // Fallback when related model cannot be instantiated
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
  ): string | null {
    if (fieldType === "ManyToManyField") {
      return null;
    }

    const options = getFieldOptions(field);
    let columnName = (options.dbColumn as string | undefined) ?? fieldName;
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
      columnName = (options.dbColumn as string | undefined) ??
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

    // PRIMARY KEY (for non-AutoField primary keys like UUIDField, CharField)
    if (options.primaryKey && !sqlType.includes("PRIMARY KEY")) {
      parts.push("PRIMARY KEY");
    }

    // NOT NULL
    if (options.null === false && !options.primaryKey) {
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

    for (const [fieldName, field] of Object.entries(instance)) {
      if (fieldName.startsWith("_") || fieldName === "pk") continue;
      const fieldType = getFieldType(field);
      if (!fieldType) continue;

      if (fieldType === "ManyToManyField") {
        m2mFields.push({ name: fieldName, field });
        continue;
      }

      const columnDef = this.buildColumnDefinition(fieldName, fieldType, field);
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

    const allParts = [...columns, ...constraints];
    const sql = `CREATE TABLE IF NOT EXISTS ${this.quote(tableName)} (\n  ${
      allParts.join(",\n  ")
    }\n)`;
    this.execute(sql);

    // Create field-level dbIndex indexes
    for (const col of dbIndexColumns) {
      await this.createIndex(tableName, [col]);
    }

    // Create ModelMeta.indexes
    if (meta.indexes && meta.indexes.length > 0) {
      for (const idx of meta.indexes) {
        if (!idx.fields || idx.fields.length === 0) continue;
        const cols = idx.fields.map((f) => this.resolveColumnName(instance, f));
        await this.createIndex(tableName, cols, {
          name: idx.name,
          unique: idx.unique,
        });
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
      this.execute(m2mSql);
    }

    await Promise.resolve();
  }

  /**
   * Drop a table by model class or table name.
   */
  async dropTable(modelOrTableName: typeof Model | string): Promise<void> {
    const tableName = typeof modelOrTableName === "string"
      ? modelOrTableName
      : modelOrTableName.getTableName();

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
              this.execute(
                `DROP TABLE IF EXISTS ${
                  this.quote(`${tableName}_${fieldName}`)
                }`,
              );
            }
          }
        }
      } catch {
        // Ignore instantiation errors during drop
      }
    }

    this.execute(`DROP TABLE IF EXISTS ${this.quote(tableName)}`);
    await Promise.resolve();
  }

  /**
   * Rename a table (requires SQLite ≥ 3.25.0).
   */
  async renameTable(oldName: string, newName: string): Promise<void> {
    this.execute(
      `ALTER TABLE ${this.quote(oldName)} RENAME TO ${this.quote(newName)}`,
    );
    await Promise.resolve();
  }

  /**
   * Check whether a table exists in the database.
   */
  async tableExists(tableName: string): Promise<boolean> {
    if (this._dryRun) return false;
    const rows = this._db.prepare<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type='table' AND name=?`,
    ).all(tableName);
    await Promise.resolve();
    return (rows[0]?.cnt ?? 0) > 0;
  }

  /**
   * Check whether a column exists in the given table.
   */
  async columnExists(
    tableName: string,
    columnName: string,
  ): Promise<boolean> {
    if (this._dryRun) return false;
    const rows = this._db.prepare<{ name: string }>(
      `PRAGMA table_info(${this.quote(tableName)})`,
    ).all();
    await Promise.resolve();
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

    this.execute(
      `ALTER TABLE ${this.quote(tableName)} ADD COLUMN ${columnDef}`,
    );
    await Promise.resolve();
  }

  /**
   * Drop a column from a table (requires SQLite ≥ 3.35.0).
   */
  async dropColumn(tableName: string, columnName: string): Promise<void> {
    this.execute(
      `ALTER TABLE ${this.quote(tableName)} DROP COLUMN ${
        this.quote(columnName)
      }`,
    );
    await Promise.resolve();
  }

  /**
   * Rename a column (requires SQLite ≥ 3.25.0).
   */
  async renameColumn(
    tableName: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    this.execute(
      `ALTER TABLE ${this.quote(tableName)} RENAME COLUMN ${
        this.quote(oldName)
      } TO ${this.quote(newName)}`,
    );
    await Promise.resolve();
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
    const indexName = options?.name ?? `idx_${tableName}_${columns.join("_")}`;
    const unique = options?.unique ? "UNIQUE " : "";
    const columnList = columns.map((c) => this.quote(c)).join(", ");

    let sql = `CREATE ${unique}INDEX IF NOT EXISTS ${this.quote(indexName)} ` +
      `ON ${this.quote(tableName)} (${columnList})`;
    if (options?.where) {
      sql += ` WHERE ${options.where}`;
    }

    this.execute(sql);
    await Promise.resolve();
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
    this.execute(`DROP INDEX IF EXISTS ${this.quote(resolved)}`);
    await Promise.resolve();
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
    this.execute(
      `UPDATE ${this.quote(tableName)} SET ${
        this.quote(targetColumn)
      } = ${source}`,
    );
    await Promise.resolve();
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
  // Raw SQL & Introspection
  // ==========================================================================

  /**
   * Execute a raw SQL statement.
   */
  async executeRaw(sql: string, _params?: unknown[]): Promise<void> {
    this.execute(sql);
    await Promise.resolve();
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
    const rows = this._db.prepare<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
    ).all();
    await Promise.resolve();
    return rows.map((r) => r.name);
  }

  /**
   * Get column information for a table.
   */
  async getColumns(tableName: string): Promise<
    Array<{
      name: string;
      type: string;
      nullable: boolean;
      default: string | null;
    }>
  > {
    const rows = this._db.prepare<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>(`PRAGMA table_info(${this.quote(tableName)})`).all();

    await Promise.resolve();

    return rows.map((r) => ({
      name: r.name,
      type: r.type,
      nullable: r.notnull === 0,
      default: r.dflt_value,
    }));
  }
}
