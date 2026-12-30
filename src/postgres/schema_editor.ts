/**
 * Unified PostgreSQL Schema Editor
 *
 * Single schema editor implementation for PostgreSQL, supporting both direct
 * `SchemaEditor` DDL operations and `IBackendSchemaEditor` migration
 * operations (including dry-run SQL collection, deprecation renames,
 * `OnDelete` foreign-key constraints, `ModelMeta.indexes`,
 * `ModelMeta.uniqueTogether`, and `ManyToManyField` through tables).
 *
 * @module
 */

import {
  CompositePrimaryKey,
  type Field,
  type Model,
  type ModelMeta,
  ModelRegistry,
} from "@alexi/core/db";
import type { SchemaEditor } from "@alexi/core/db";
import {
  type CreateIndexOptions,
  defaultIndexName,
  type IBackendSchemaEditor,
  parseIndexField,
  type SQLStatement,
} from "@alexi/core/db/migrations";
import { FIELD_TYPE_MAP } from "./types.ts";

// deno-lint-ignore no-explicit-any
type AnyField = Field<any>;

/**
 * Minimal queryable contract satisfied by `pg.Pool`, `pg.PoolClient`, and
 * transaction-routing wrappers from {@link PostgresBackend}.
 */
export interface PostgresQueryable {
  // deno-lint-ignore no-explicit-any
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

// ============================================================================
// Field Type Detection
// ============================================================================

function getFieldType(field: unknown): string | null {
  if (!field || typeof field !== "object") {
    return null;
  }

  const fieldObj = field as Record<string, unknown>;
  if (typeof fieldObj._type === "string") {
    return fieldObj._type;
  }

  const constructor =
    (field as { constructor?: { name?: string } }).constructor;
  if (constructor?.name) {
    return constructor.name;
  }

  return null;
}

function getFieldOptions(field: unknown): Record<string, unknown> {
  if (!field || typeof field !== "object") {
    return {};
  }
  const fieldObj = field as Record<string, unknown>;
  const opts =
    (fieldObj.options && typeof fieldObj.options === "object"
      ? fieldObj.options
      : {}) as Record<string, unknown>;
  return {
    maxLength: fieldObj.maxLength ?? opts.maxLength ?? fieldObj._maxLength,
    primaryKey: opts.primaryKey ?? fieldObj._primaryKey ?? fieldObj.primaryKey,
    null: opts.null ?? fieldObj._null ?? fieldObj.null,
    blank: opts.blank ?? fieldObj._blank ?? fieldObj.blank,
    default: opts.default ?? fieldObj._default ?? fieldObj.default,
    unique: opts.unique ?? fieldObj._unique ?? fieldObj.unique,
    dbIndex: opts.dbIndex ?? fieldObj._dbIndex ?? fieldObj.dbIndex,
    dbColumn: opts.dbColumn ?? fieldObj._dbColumn ?? fieldObj.dbColumn,
    precision: fieldObj.maxDigits ?? opts.maxDigits ?? fieldObj._precision ??
      fieldObj.precision,
    scale: fieldObj.decimalPlaces ?? opts.decimalPlaces ?? fieldObj._scale ??
      fieldObj.scale,
    relatedModel: fieldObj.relatedModel ?? opts.relatedModel ??
      fieldObj._relatedModel,
    onDelete: fieldObj.onDelete ?? opts.onDelete ?? fieldObj._onDelete,
    toField: fieldObj.toField ?? opts.toField ?? fieldObj._toField,
    through: fieldObj.through ?? opts.through,
    autoCreated: fieldObj.autoCreated ?? opts.autoCreated,
  };
}

// ============================================================================
// Unified PostgreSQL Schema Editor
// ============================================================================

/**
 * Unified schema editor for PostgreSQL.
 *
 * Implements both {@link SchemaEditor} and {@link IBackendSchemaEditor}.
 * Accepts either a schema name string or `{ schema?, dryRun? }` options as the
 * second constructor argument.
 */
export class PostgresSchemaEditor
  implements IBackendSchemaEditor, SchemaEditor {
  private _pool: PostgresQueryable;
  private _schema: string;
  private _dryRun: boolean;
  private _statements: SQLStatement[] = [];

  constructor(
    pool: PostgresQueryable,
    schemaOrOptions?: string | { schema?: string; dryRun?: boolean },
  ) {
    this._pool = pool;
    if (typeof schemaOrOptions === "string") {
      this._schema = schemaOrOptions;
      this._dryRun = false;
    } else {
      this._schema = schemaOrOptions?.schema ?? "public";
      this._dryRun = schemaOrOptions?.dryRun ?? false;
    }
  }

  // ==========================================================================
  // Internal Utilities
  // ==========================================================================

  private quote(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
  }

  private qualifiedTable(tableName: string): string {
    return `${this.quote(this._schema)}.${this.quote(tableName)}`;
  }

  private async execute(sql: string, params?: unknown[]): Promise<void> {
    this._statements.push({
      sql,
      params,
      description: sql.substring(0, 80),
    });

    if (!this._dryRun) {
      await this._pool.query(sql, params);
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
              ? this.mapFkTargetSqlType(targetType, getFieldOptions(target))
              : "INTEGER",
          };
        }
        if (toField && toField !== "id") {
          const target = inst.getFields()[toField];
          const targetType = getFieldType(target);
          return {
            column: target?.getColumnName() ?? toField,
            sqlType: targetType
              ? this.mapFkTargetSqlType(targetType, getFieldOptions(target))
              : "INTEGER",
          };
        }
        const pkType = getFieldType(pkField);
        return {
          column: pkField?.getColumnName() ?? "id",
          sqlType: pkType
            ? this.mapFkTargetSqlType(pkType, getFieldOptions(pkField))
            : "INTEGER",
        };
      }
    }
    return { column: toField ?? "id", sqlType: "INTEGER" };
  }

  private mapFkTargetSqlType(
    fieldType: string,
    opts: Record<string, unknown>,
  ): string {
    switch (fieldType) {
      case "UUIDField":
        return "UUID";
      case "CharField":
        return opts.maxLength ? `VARCHAR(${opts.maxLength})` : "VARCHAR(255)";
      case "TextField":
        return "TEXT";
      case "BigAutoField":
      case "BigIntegerField":
        return "BIGINT";
      case "SmallAutoField":
      case "SmallIntegerField":
        return "SMALLINT";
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
    if (value === undefined || value === null) {
      return null;
    }

    if (typeof value === "function") {
      if (fieldType === "DateTimeField") return "CURRENT_TIMESTAMP";
      if (fieldType === "DateField") return "CURRENT_DATE";
      if (fieldType === "TimeField") return "CURRENT_TIME";
      if (fieldType === "UUIDField") return "gen_random_uuid()";
      return null;
    }

    if (typeof value === "string") {
      return `'${value.replace(/'/g, "''")}'`;
    }
    if (typeof value === "number") return String(value);
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    if (value instanceof Date) return `'${value.toISOString()}'`;
    if (typeof value === "object") {
      return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
    }

    return null;
  }

  private buildColumnDefinition(
    fieldName: string,
    fieldType: string,
    field: unknown,
    explicitColumnName?: string,
    stagingRelaxed = false,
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
      return null;
    }

    // Handle ForeignKey / OneToOneField column naming & PK type matching
    if (fieldType === "ForeignKey" || fieldType === "OneToOneField") {
      columnName = explicitColumnName ??
        (options.dbColumn as string | undefined) ??
        `${fieldName}_id`;
      const pkInfo = this.getRelatedPkInfo(
        options.relatedModel,
        options.toField as string | undefined,
      );
      sqlType = fieldType === "OneToOneField" && !stagingRelaxed
        ? `${pkInfo.sqlType} UNIQUE`
        : pkInfo.sqlType;
    }

    // Handle VARCHAR with maxLength
    if (fieldType === "CharField" && options.maxLength) {
      sqlType = `VARCHAR(${options.maxLength})`;
    }

    // Handle NUMERIC with precision/scale
    if (fieldType === "DecimalField") {
      const precision = options.precision ?? 10;
      const scale = options.scale ?? 2;
      sqlType = `NUMERIC(${precision}, ${scale})`;
    }

    // Handle check constraints in type (like PositiveIntegerField)
    if (sqlType.includes("{column}")) {
      sqlType = sqlType.replace(/{column}/g, this.quote(columnName));
    }

    const parts: string[] = [this.quote(columnName), sqlType];

    // PRIMARY KEY (for non-AutoField single primary keys like UUIDField, CharField)
    if (
      !stagingRelaxed && !inCompositePk && options.primaryKey &&
      !sqlType.includes("PRIMARY KEY")
    ) {
      parts.push("PRIMARY KEY");
    }

    // NOT NULL (constituent columns of a composite primary key are always NOT NULL)
    if (
      !stagingRelaxed &&
      (inCompositePk || (options.null === false && !options.primaryKey))
    ) {
      parts.push("NOT NULL");
    }

    // UNIQUE
    if (
      !stagingRelaxed &&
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

    return parts.join(" ");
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
      if (fieldName.startsWith("_") || fieldName === "pk") {
        continue;
      }

      const fieldType = getFieldType(field);
      if (!fieldType) {
        continue;
      }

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
        false,
        inCompositePk,
      );
      if (columnDef) {
        columns.push(columnDef);
        const opts = getFieldOptions(field);
        if (opts.dbIndex && !opts.primaryKey && !opts.unique) {
          dbIndexColumns.push(this.resolveColumnName(instance, fieldName));
        }
      }

      // Foreign key constraints with ON DELETE enforcement
      if (fieldType === "ForeignKey" || fieldType === "OneToOneField") {
        const options = getFieldOptions(field);
        if (options.relatedModel) {
          const relatedTable = this.getRelatedTableName(options.relatedModel);
          const pkInfo = this.getRelatedPkInfo(
            options.relatedModel,
            options.toField as string | undefined,
          );
          const fkColumn = (options.dbColumn as string | undefined) ??
            `${fieldName}_id`;
          const onDelete = this.mapOnDelete(options.onDelete as string);
          constraints.push(
            `CONSTRAINT ${this.quote(`fk_${tableName}_${fieldName}`)} ` +
              `FOREIGN KEY (${this.quote(fkColumn)}) REFERENCES ${
                this.qualifiedTable(relatedTable)
              }(${this.quote(pkInfo.column)}) ` +
              `ON DELETE ${onDelete}`,
          );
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
      constraints.unshift(`PRIMARY KEY (${pkCols.join(", ")})`);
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
    const sql = `CREATE TABLE IF NOT EXISTS ${
      this.qualifiedTable(tableName)
    } (\n  ${allParts.join(",\n  ")}\n)`;

    await this.execute(sql);

    // Create field-level dbIndex indexes
    for (const col of dbIndexColumns) {
      await this.createIndex(tableName, [col]);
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
        `CREATE TABLE IF NOT EXISTS ${this.qualifiedTable(throughTable)} (\n` +
        `  "id" SERIAL PRIMARY KEY,\n` +
        `  ${
          this.quote(sourceCol)
        } ${sourcePkInfo.sqlType} NOT NULL REFERENCES ${
          this.qualifiedTable(tableName)
        }(${this.quote(sourcePkInfo.column)}) ON DELETE CASCADE,\n` +
        `  ${
          this.quote(targetCol)
        } ${targetPkInfo.sqlType} NOT NULL REFERENCES ${
          this.qualifiedTable(targetTable)
        }(${this.quote(targetPkInfo.column)}) ON DELETE CASCADE,\n` +
        `  UNIQUE (${this.quote(sourceCol)}, ${this.quote(targetCol)})\n` +
        `)`;
      await this.execute(m2mSql);
    }
  }

  /**
   * Drop a table by model class or table name.
   */
  async dropTable(modelOrTableName: typeof Model | string): Promise<void> {
    const tableName = typeof modelOrTableName === "string"
      ? modelOrTableName
      : modelOrTableName.getTableName();

    if (typeof modelOrTableName !== "string") {
      try {
        // deno-lint-ignore no-explicit-any
        const instance = new (modelOrTableName as any)();
        for (const [fieldName, field] of Object.entries(instance)) {
          if (fieldName.startsWith("_") || fieldName === "pk") continue;
          if (getFieldType(field) === "ManyToManyField") {
            const opts = getFieldOptions(field);
            if (!opts.through && opts.autoCreated !== false) {
              await this.execute(
                `DROP TABLE IF EXISTS ${
                  this.qualifiedTable(`${tableName}_${fieldName}`)
                } CASCADE`,
              );
            }
          }
        }
      } catch {
        // Ignore instantiation errors during drop
      }
    }

    await this.execute(
      `DROP TABLE IF EXISTS ${this.qualifiedTable(tableName)} CASCADE`,
    );
  }

  /**
   * Rename a table.
   */
  async renameTable(oldName: string, newName: string): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(oldName)} RENAME TO ${
        this.quote(newName)
      }`,
    );
  }

  /**
   * Check whether a table exists in the configured schema.
   */
  async tableExists(tableName: string): Promise<boolean> {
    if (this._dryRun) {
      return false;
    }

    const result = await this._pool.query(
      `SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = $1 AND table_name = $2
      )`,
      [this._schema, tableName],
    );
    return result.rows[0]?.exists === true;
  }

  /**
   * Check whether a column exists on a table in the configured schema.
   */
  async columnExists(
    tableName: string,
    columnName: string,
  ): Promise<boolean> {
    if (this._dryRun) return false;

    const result = await this._pool.query(
      `SELECT EXISTS (
        SELECT FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
      )`,
      [this._schema, tableName, columnName],
    );
    return result.rows[0]?.exists === true;
  }

  // ==========================================================================
  // Field & Column Operations
  // ==========================================================================

  /**
   * Add a field from a model to an existing table.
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
   * Remove a field from a model's table (dropping its FK constraint first if any).
   */
  async removeField(model: typeof Model, fieldName: string): Promise<void> {
    const tableName = model.getTableName();

    await this.dropConstraint(tableName, `fk_${tableName}_${fieldName}`);

    // deno-lint-ignore no-explicit-any
    const instance = new (model as any)();
    if (typeof instance.getFields === "function") {
      instance.getFields();
    }
    const columnName = this.resolveColumnName(instance, fieldName);
    await this.dropColumn(tableName, columnName);
  }

  /**
   * Add a column to an existing table, including FK constraint when applicable.
   */
  async addColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void> {
    const fieldType = getFieldType(field);
    if (!fieldType) {
      throw new Error(`Cannot determine type for field ${columnName}`);
    }

    const columnDef = this.buildColumnDefinition(columnName, fieldType, field);
    if (!columnDef) {
      throw new Error(`Cannot build column definition for field ${columnName}`);
    }

    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ADD COLUMN ${columnDef}`,
    );

    // Add foreign key constraint if applicable
    if (fieldType === "ForeignKey" || fieldType === "OneToOneField") {
      const options = getFieldOptions(field);
      if (options.relatedModel) {
        const relatedTable = this.getRelatedTableName(options.relatedModel);
        const pkInfo = this.getRelatedPkInfo(
          options.relatedModel,
          options.toField as string | undefined,
        );
        const fkColumn = (options.dbColumn as string | undefined) ??
          `${columnName}_id`;
        const onDelete = this.mapOnDelete(options.onDelete as string);
        await this.addForeignKey(
          tableName,
          fkColumn,
          relatedTable,
          pkInfo.column,
          onDelete,
        );
      }
    }
  }

  /**
   * Drop a column from a table.
   */
  async dropColumn(tableName: string, columnName: string): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} DROP COLUMN IF EXISTS ${
        this.quote(columnName)
      }`,
    );
  }

  /**
   * Rename a column.
   */
  async renameColumn(
    tableName: string,
    oldName: string,
    newName: string,
  ): Promise<void> {
    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} RENAME COLUMN ${
        this.quote(oldName)
      } TO ${this.quote(newName)}`,
    );
  }

  /**
   * Alter a column's type and nullability.
   */
  async alterColumn(
    tableName: string,
    columnName: string,
    field: AnyField,
  ): Promise<void> {
    const fieldType = getFieldType(field);
    if (!fieldType) {
      throw new Error(`Cannot determine type for field ${columnName}`);
    }

    const options = getFieldOptions(field);
    let sqlType = FIELD_TYPE_MAP[fieldType];

    if (!sqlType) {
      throw new Error(`Unknown field type: ${fieldType}`);
    }

    if (fieldType === "CharField" && options.maxLength) {
      sqlType = `VARCHAR(${options.maxLength})`;
    }

    if (fieldType === "DecimalField") {
      const precision = options.precision ?? 10;
      const scale = options.scale ?? 2;
      sqlType = `NUMERIC(${precision}, ${scale})`;
    }

    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
        this.quote(columnName)
      } TYPE ${sqlType}`,
    );

    if (options.null === false) {
      await this.execute(
        `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
          this.quote(columnName)
        } SET NOT NULL`,
      );
    } else if (options.null === true) {
      await this.execute(
        `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
          this.quote(columnName)
        } DROP NOT NULL`,
      );
    }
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
    const indexName = options?.name ?? defaultIndexName(tableName, columns);
    const unique = options?.unique ? "UNIQUE " : "";
    const columnList = columns
      .map((c) => {
        const { name, descending } = parseIndexField(c);
        return descending ? `${this.quote(name)} DESC` : this.quote(name);
      })
      .join(", ");

    let sql = `CREATE ${unique}INDEX IF NOT EXISTS ${
      this.quote(indexName)
    } ON ${this.qualifiedTable(tableName)} (${columnList})`;

    if (options?.where) {
      sql += ` WHERE ${options.where}`;
    }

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
    await this.execute(
      `DROP INDEX IF EXISTS ${this.quote(this._schema)}.${
        this.quote(resolved)
      }`,
    );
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
      `UPDATE ${this.qualifiedTable(tableName)} SET ${
        this.quote(targetColumn)
      } = ${source}`,
    );
  }

  // ==========================================================================
  // Constraint Operations
  // ==========================================================================

  /**
   * Add a foreign key constraint to an existing table.
   */
  async addForeignKey(
    tableName: string,
    columnName: string,
    referencedTable: string,
    referencedColumn: string,
    onDelete = "CASCADE",
  ): Promise<void> {
    const constraintName = `fk_${tableName}_${columnName}`;
    const mappedOnDelete = this.mapOnDelete(onDelete);

    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ` +
        `ADD CONSTRAINT ${this.quote(constraintName)} ` +
        `FOREIGN KEY (${this.quote(columnName)}) ` +
        `REFERENCES ${this.qualifiedTable(referencedTable)}(${
          this.quote(referencedColumn)
        }) ` +
        `ON DELETE ${mappedOnDelete}`,
    );
  }

  /**
   * Drop a named constraint.
   */
  async dropConstraint(
    tableName: string,
    constraintName: string,
  ): Promise<void> {
    await this.execute(
      `ALTER TABLE ${
        this.qualifiedTable(tableName)
      } DROP CONSTRAINT IF EXISTS ${this.quote(constraintName)}`,
    );
  }

  private static readonly _ALTER_ROLLBACK_COMMENT_PREFIX =
    "alexi:alter_rollback=";

  /**
   * Alter a column using the safe deprecation staging pattern while:
   * 1. Recording the original column's `NOT NULL` and single-column `UNIQUE`
   *    constraints in `COMMENT ON COLUMN` on the deprecated slot so
   *    {@link reverseAlterFieldWithDeprecation} can accurately restore them.
   * 2. Relaxing `NOT NULL` and single-column `UNIQUE` constraints on the
   *    deprecated column so subsequent inserts are never blocked.
   * 3. Restoring `NOT NULL` and `UNIQUE` constraints on the replacement column
   *    after copying data.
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

    const options = getFieldOptions(newField);
    const wantsNotNull = options.null === false && !options.primaryKey;
    const wantsUnique = (Boolean(options.unique) ||
      fieldType === "OneToOneField") &&
      !options.primaryKey &&
      !fieldType.includes("AutoField");
    const tempName = `_temp_${columnName}`;

    // Step 1: Add nullable, non-unique staging column
    const tempColDef = this.buildColumnDefinition(
      columnName,
      fieldType,
      newField,
      tempName,
      true,
    );
    if (!tempColDef) {
      throw new Error(`Cannot build column definition for field ${columnName}`);
    }
    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ADD COLUMN ${tempColDef}`,
    );

    // Step 2: Copy data into staging column
    const defaultSql = wantsNotNull &&
        options.default !== undefined &&
        options.default !== null
      ? this.formatDefault(options.default, fieldType)
      : null;
    const copyExpr = transform ??
      (defaultSql !== null
        ? `COALESCE(${this.quote(columnName)}, ${defaultSql})`
        : undefined);
    await this.copyColumnData(tableName, columnName, tempName, copyExpr);

    // Step 3: Deprecate old column, capture its original NOT NULL / UNIQUE
    // constraints for rollback, and drop blocking constraints on the
    // deprecated slot.
    if (await this.columnExists(tableName, deprecatedName)) {
      await this.dropColumn(tableName, deprecatedName);
    }
    await this.renameColumn(tableName, columnName, deprecatedName);

    let origNotNull = false;
    let origComment: string | null = null;
    if (!this._dryRun) {
      const state = await this._inspectColumnRollbackState(
        tableName,
        deprecatedName,
      );
      origNotNull = state.notNull;
      const existingMeta = this._parseAlterRollbackComment(state.comment);
      origComment = existingMeta
        ? (existingMeta.origComment ?? null)
        : state.comment;
    }

    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
        this.quote(deprecatedName)
      } DROP NOT NULL`,
    );
    const droppedUniqueConstraints = await this
      ._dropSingleColumnUniqueConstraints(
        tableName,
        deprecatedName,
        columnName,
      );

    if (
      !this._dryRun &&
      (origNotNull || droppedUniqueConstraints.length > 0)
    ) {
      const rollbackMeta: {
        notNull: boolean;
        unique: string[];
        origComment?: string;
      } = {
        notNull: origNotNull,
        unique: droppedUniqueConstraints,
        ...(origComment !== null ? { origComment } : {}),
      };
      await this._setColumnComment(
        tableName,
        deprecatedName,
        `${PostgresSchemaEditor._ALTER_ROLLBACK_COMMENT_PREFIX}${
          JSON.stringify(rollbackMeta)
        }`,
      );
    }

    // Step 4: Rename staging column to original name
    await this.renameColumn(tableName, tempName, columnName);

    // Step 5: Restore requested NOT NULL and UNIQUE constraints
    if (wantsNotNull) {
      await this.execute(
        `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
          this.quote(columnName)
        } SET NOT NULL`,
      );
    }

    if (wantsUnique) {
      const constraintName = `uniq_${tableName}_${columnName}`;
      await this.dropConstraint(tableName, constraintName);
      await this.execute(
        `ALTER TABLE ${this.qualifiedTable(tableName)} ADD CONSTRAINT ${
          this.quote(constraintName)
        } UNIQUE (${this.quote(columnName)})`,
      );
    }
  }

  /**
   * Reverse {@link alterFieldWithDeprecation} by swapping the altered column
   * back with its deprecated slot, relaxing constraints on the parked
   * deprecated column so inserts and cleanup remain unblocked, and restoring
   * the original `NOT NULL` and `UNIQUE` constraints on the restored column.
   */
  async reverseAlterFieldWithDeprecation(
    tableName: string,
    columnName: string,
    deprecatedName: string,
  ): Promise<void> {
    const bwdTempName = `_bwd_${columnName}`;
    let rollbackMeta: {
      notNull: boolean;
      unique: string[];
      origComment?: string | null;
    } | null = null;

    // Preserve values for rows inserted after the forward migration ran
    // (their deprecated slot is NULL while columnName holds a non-NULL value).
    // Guard against parse/bind-time type mismatch errors (e.g. INTEGER -> VARCHAR)
    // by checking whether any rows actually need backfilling first, and casting
    // explicitly when the two column types differ.
    if (!this._dryRun) {
      const depState = await this._inspectColumnRollbackState(
        tableName,
        deprecatedName,
      );
      rollbackMeta = this._parseAlterRollbackComment(depState.comment);

      const checkResult = await this._pool.query(
        `SELECT EXISTS (
          SELECT 1 FROM ${this.qualifiedTable(tableName)}
          WHERE ${this.quote(deprecatedName)} IS NULL
            AND ${this.quote(columnName)} IS NOT NULL
        ) AS needs_backfill`,
      );
      const needsBackfill = Boolean(checkResult.rows[0]?.needs_backfill);

      if (needsBackfill) {
        const typeResult = await this._pool.query(
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS formatted_type
           FROM pg_attribute a
           JOIN pg_class t ON t.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
           WHERE n.nspname = $1
             AND t.relname = $2
             AND a.attname IN ($3, $4)
             AND a.attnum > 0
             AND NOT a.attisdropped`,
          [this._schema, tableName, deprecatedName, columnName],
        );

        const typesByName = new Map<string, string>();
        for (
          const row of typeResult.rows as Array<{
            name?: string;
            formatted_type?: string;
          }>
        ) {
          if (row.name && row.formatted_type) {
            typesByName.set(row.name, row.formatted_type);
          }
        }

        const depType = typesByName.get(deprecatedName);
        const colType = typesByName.get(columnName);
        const valueExpr = depType && colType && depType !== colType
          ? `CAST(${this.quote(columnName)} AS ${depType})`
          : this.quote(columnName);

        try {
          await this.execute(
            `UPDATE ${this.qualifiedTable(tableName)} SET ${
              this.quote(deprecatedName)
            } = ${valueExpr} WHERE ${this.quote(deprecatedName)} IS NULL AND ${
              this.quote(columnName)
            } IS NOT NULL`,
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Cannot rollback alterField on "${tableName}"."${columnName}": ` +
              `failed to backfill post-migration rows from ${
                colType ?? "current column"
              } into ${
                depType ?? "deprecated column"
              } ("${deprecatedName}"): ${detail}`,
          );
        }
      }
    }

    await this.renameColumn(tableName, columnName, bwdTempName);
    await this.execute(
      `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
        this.quote(bwdTempName)
      } DROP NOT NULL`,
    );
    await this._dropSingleColumnUniqueConstraints(
      tableName,
      bwdTempName,
      columnName,
    );
    await this.renameColumn(tableName, deprecatedName, columnName);
    await this.renameColumn(tableName, bwdTempName, deprecatedName);

    // Reinstate original NOT NULL and single-column UNIQUE constraints that
    // were relaxed on the deprecated column during alterFieldWithDeprecation().
    if (rollbackMeta) {
      if (rollbackMeta.notNull) {
        await this.execute(
          `ALTER TABLE ${this.qualifiedTable(tableName)} ALTER COLUMN ${
            this.quote(columnName)
          } SET NOT NULL`,
        );
      }
      const seenConstraints = new Set<string>();
      for (const constraintName of rollbackMeta.unique) {
        if (seenConstraints.has(constraintName)) continue;
        seenConstraints.add(constraintName);
        await this.dropConstraint(tableName, constraintName);
        await this.execute(
          `ALTER TABLE ${this.qualifiedTable(tableName)} ADD CONSTRAINT ${
            this.quote(constraintName)
          } UNIQUE (${this.quote(columnName)})`,
        );
      }
      await this._setColumnComment(
        tableName,
        columnName,
        rollbackMeta.origComment ?? null,
      );
    }
  }

  /**
   * Update multi-column `UNIQUE` (`uniqueTogether`) constraints on a table.
   */
  async alterUniqueTogether(
    tableName: string,
    oldUniqueTogether: string[][],
    newUniqueTogether: string[][],
  ): Promise<void> {
    const keyOf = (cols: string[]): string => [...cols].sort().join("\0");
    const oldMap = new Map(
      oldUniqueTogether
        .filter((t) => t.length > 0)
        .map((cols) => [keyOf(cols), cols]),
    );
    const newMap = new Map(
      newUniqueTogether
        .filter((t) => t.length > 0)
        .map((cols) => [keyOf(cols), cols]),
    );

    // Drop removed uniqueTogether constraints
    for (const [key, cols] of oldMap) {
      if (!newMap.has(key)) {
        await this._dropUniqueConstraintForColumns(tableName, cols);
      }
    }

    // Add newly introduced uniqueTogether constraints
    for (const [key, cols] of newMap) {
      if (!oldMap.has(key)) {
        const constraintName = `uniq_${tableName}_${cols.join("_")}`;
        const quotedCols = cols.map((c) => this.quote(c)).join(", ");
        await this.execute(
          `ALTER TABLE ${this.qualifiedTable(tableName)} ADD CONSTRAINT ${
            this.quote(constraintName)
          } UNIQUE (${quotedCols})`,
        );
      }
    }
  }

  private async _inspectColumnRollbackState(
    tableName: string,
    columnName: string,
  ): Promise<{ notNull: boolean; comment: string | null }> {
    const result = await this._pool.query(
      `SELECT a.attnotnull AS not_null, col_description(t.oid, a.attnum) AS col_comment
       FROM pg_attribute a
       JOIN pg_class t ON t.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = $1
         AND t.relname = $2
         AND a.attname = $3
         AND a.attnum > 0
         AND NOT a.attisdropped`,
      [this._schema, tableName, columnName],
    );
    const row = result.rows[0] as
      | { not_null?: boolean; col_comment?: string | null }
      | undefined;
    return {
      notNull: Boolean(row?.not_null),
      comment: typeof row?.col_comment === "string" ? row.col_comment : null,
    };
  }

  private _parseAlterRollbackComment(
    comment: string | null,
  ): {
    notNull: boolean;
    unique: string[];
    origComment?: string | null;
  } | null {
    const prefix = PostgresSchemaEditor._ALTER_ROLLBACK_COMMENT_PREFIX;
    if (!comment || !comment.startsWith(prefix)) {
      return null;
    }
    try {
      const parsed = JSON.parse(comment.slice(prefix.length)) as {
        notNull?: unknown;
        unique?: unknown;
        origComment?: unknown;
      };
      const unique = Array.isArray(parsed.unique)
        ? parsed.unique.filter(
          (name): name is string => typeof name === "string" && name.length > 0,
        )
        : [];
      return {
        notNull: Boolean(parsed.notNull),
        unique,
        ...(typeof parsed.origComment === "string" ||
            parsed.origComment === null
          ? { origComment: parsed.origComment }
          : {}),
      };
    } catch {
      return null;
    }
  }

  private async _setColumnComment(
    tableName: string,
    columnName: string,
    comment: string | null,
  ): Promise<void> {
    const literal = comment === null
      ? "NULL"
      : `'${comment.replaceAll("'", "''")}'`;
    await this.execute(
      `COMMENT ON COLUMN ${this.qualifiedTable(tableName)}.${
        this.quote(columnName)
      } IS ${literal}`,
    );
  }

  private async _dropSingleColumnUniqueConstraints(
    tableName: string,
    currentColumnName: string,
    originalColumnName: string,
  ): Promise<string[]> {
    if (this._dryRun) {
      await this.dropConstraint(
        tableName,
        `${tableName}_${originalColumnName}_key`,
      );
      await this.dropConstraint(
        tableName,
        `uniq_${tableName}_${originalColumnName}`,
      );
      return [];
    }

    const result = await this._pool.query(
      `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
       WHERE n.nspname = $1
         AND t.relname = $2
         AND c.contype = 'u'
         AND array_length(c.conkey, 1) = 1
         AND a.attname = $3`,
      [this._schema, tableName, currentColumnName],
    );

    const dropped: string[] = [];
    for (const row of result.rows as Array<{ conname: string }>) {
      if (typeof row.conname === "string" && row.conname.length > 0) {
        await this.dropConstraint(tableName, row.conname);
        dropped.push(row.conname);
      }
    }
    return dropped;
  }

  private async _dropUniqueConstraintForColumns(
    tableName: string,
    columns: string[],
  ): Promise<void> {
    if (this._dryRun) {
      await this.dropConstraint(
        tableName,
        `uniq_${tableName}_${columns.join("_")}`,
      );
      await this.dropConstraint(
        tableName,
        `${tableName}_${columns.join("_")}_key`,
      );
      return;
    }

    const targetKey = [...columns].sort().join("\0");
    const result = await this._pool.query(
      `SELECT c.conname, array_agg(a.attname::text ORDER BY a.attnum) AS cols
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
       WHERE n.nspname = $1
         AND t.relname = $2
         AND c.contype = 'u'
       GROUP BY c.conname`,
      [this._schema, tableName],
    );

    for (
      const row of result.rows as Array<{ conname: string; cols: string[] }>
    ) {
      const rowCols = Array.isArray(row.cols) ? row.cols : [];
      if ([...rowCols].sort().join("\0") === targetKey) {
        await this.dropConstraint(tableName, row.conname);
      }
    }
  }

  // ==========================================================================
  // Raw SQL & Introspection
  // ==========================================================================

  async executeRaw(sql: string, params?: unknown[]): Promise<void> {
    await this.execute(sql, params);
  }

  getGeneratedSQL(): SQLStatement[] {
    return [...this._statements];
  }

  async getTables(): Promise<string[]> {
    const result = await this._pool.query(
      `SELECT table_name FROM information_schema.tables 
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [this._schema],
    );
    return result.rows.map((row: { table_name: string }) => row.table_name);
  }

  async getColumns(tableName: string): Promise<
    Array<{
      name: string;
      type: string;
      nullable: boolean;
      default: string | null;
    }>
  > {
    const result = await this._pool.query(
      `SELECT 
        column_name as name,
        data_type as type,
        is_nullable = 'YES' as nullable,
        column_default as default
       FROM information_schema.columns 
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [this._schema, tableName],
    );
    return result.rows;
  }
}
