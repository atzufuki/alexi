/**
 * SQLite Query Builder
 *
 * Translates Alexi ORM QueryState into parameterized SQL queries using
 * SQLite's `?` positional placeholder syntax.
 *
 * Pure TypeScript with zero FFI or runtime-specific dependencies — shared by
 * `@alexi/sqlite` (native FFI) and `@alexi/cloudflare/d1` (Cloudflare D1).
 *
 * @module
 */

import { compileExpressionToSQL, isFExpression } from "../../query/f.ts";
import { ForeignKey, ManyToManyField } from "../../fields/relations.ts";
import { type Model, ModelRegistry } from "../../models/model.ts";
import type {
  Aggregation,
  CompiledQuery,
  LookupType,
  ParsedFilter,
  QueryState,
  ResolvedQ,
} from "../../query/types.ts";

interface JoinClause {
  alias: string;
  sql: string;
  selectPath?: string;
  relatedModel?: new () => Model;
}

// ============================================================================
// Query Builder
// ============================================================================

/**
 * Builds parameterized SQL queries from a {@link QueryState} for SQLite
 * (including native SQLite and Cloudflare D1).
 *
 * Unlike the PostgreSQL builder which uses `$N` placeholders, this builder
 * uses SQLite's `?` positional placeholders throughout.
 *
 * @category Backends
 */
export class SQLiteQueryBuilder<T extends Model> {
  private state: QueryState<T>;
  private params: unknown[] = [];
  private tableName: string;
  private _joins: Map<string, JoinClause> = new Map();
  private _selectRelatedModels: Map<string, new () => Model> = new Map();
  private _annotationExprs: Map<string, string> = new Map();

  /** @param state - The QueryState to compile into SQL. */
  constructor(state: QueryState<T>) {
    this.state = state;
    this.tableName = this.getTableName(state.model);
  }

  /**
   * Return the map of `selectRelated` relation path -> related Model class
   * discovered during `buildSelect()` so the backend can convert joined column
   * values using the related model's field types.
   */
  getSelectRelatedModels(): Map<string, new () => Model> {
    return this._selectRelatedModels;
  }

  /**
   * Resolve a model field name to its SQLite column name (handles ForeignKey `field` -> `field_id`).
   */
  private resolveFieldColumn(fieldName: string): string {
    try {
      const inst = new this.state.model();
      const field = inst.getFields()[fieldName];
      if (field) {
        return field.getColumnName();
      }
    } catch {
      // ignore
    }
    return fieldName;
  }

  /**
   * Get the table name from model metadata, unified with `Model.getTableName()`.
   */
  private getTableName(model: new () => T): string {
    const modelClass = model as unknown as typeof Model;
    if (typeof modelClass.getTableName === "function") {
      return modelClass.getTableName();
    }
    return new model().getTableName();
  }

  /**
   * Get the primary key column names for the queried model.
   */
  private getPrimaryKeyColumns(): string[] {
    const instance = new this.state.model();
    const pkFields = instance.getPrimaryKeyFields();
    if (pkFields.length > 0) {
      return pkFields.map((f) => f.getColumnName());
    }
    return ["id"];
  }

  /**
   * Quote an identifier (column or table name) with double quotes.
   */
  private quote(name: string): string {
    return `"${name}"`;
  }

  /**
   * Add a parameter to the list and return its `?` placeholder.
   */
  private addParam(value: unknown): string {
    this.params.push(value);
    return "?";
  }

  /**
   * Build a full SELECT query.
   *
   * @returns A {@link CompiledQuery} with `sql` and `params`.
   */
  buildSelect(): CompiledQuery {
    this._joins.clear();
    this._selectRelatedModels.clear();
    this._annotationExprs.clear();

    // Prepare joins and annotation expressions up front so SELECT, FROM/JOIN,
    // WHERE, GROUP BY, HAVING, and ORDER BY share the same join aliases.
    this.prepareSelectRelatedJoins();
    this.prepareAnnotations();

    const parts: string[] = [];

    // SELECT clause
    parts.push("SELECT");

    // DISTINCT
    if (this.state.distinctFields.length > 0) {
      parts.push("DISTINCT");
    }

    // Columns (main table + selectRelated aliased columns + annotations)
    parts.push(this.buildSelectColumns());

    // FROM
    parts.push("FROM", this.quote(this.tableName));

    // JOINs (selectRelated + annotation relations)
    const joins = this.getCompiledJoins();
    if (joins) {
      parts.push(joins);
    }

    // WHERE (excludes filters targeting annotation aliases)
    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    // GROUP BY (required when annotations are present)
    if (Object.keys(this.state.annotations).length > 0) {
      const pkCols = this.getPrimaryKeyColumns();
      const groupCols = pkCols.map(
        (pkCol) => `${this.quote(this.tableName)}.${this.quote(pkCol)}`,
      );
      parts.push("GROUP BY", groupCols.join(", "));
    }

    // HAVING (filters targeting annotation aliases)
    const having = this.buildHaving();
    if (having) {
      parts.push("HAVING", having);
    }

    // ORDER BY
    const orderBy = this.buildOrderBy();
    if (orderBy) {
      parts.push("ORDER BY", orderBy);
    }

    // LIMIT
    if (this.state.limit !== null) {
      parts.push("LIMIT", this.addParam(this.state.limit));
    }

    // OFFSET
    if (this.state.offset !== null) {
      parts.push("OFFSET", this.addParam(this.state.offset));
    }

    return { sql: parts.join(" "), params: this.params };
  }

  /**
   * Register a LEFT JOIN clause once by alias.
   */
  private addJoin(join: JoinClause): void {
    const existing = this._joins.get(join.alias);
    if (!existing) {
      this._joins.set(join.alias, join);
    } else if (join.selectPath && !existing.selectPath) {
      existing.selectPath = join.selectPath;
      existing.relatedModel = join.relatedModel;
    }
  }

  /**
   * Prepare LEFT JOIN clauses for `selectRelated` paths.
   */
  private prepareSelectRelatedJoins(): void {
    if (this.state.selectRelated.length === 0) return;

    const registry = ModelRegistry.instance;

    for (const relatedPath of this.state.selectRelated) {
      const parts = relatedPath.split("__");
      let currentModel: new () => Model = this.state.model;
      let currentAlias = this.tableName;
      const accumulatedPath: string[] = [];

      for (const part of parts) {
        accumulatedPath.push(part);
        const pathKey = accumulatedPath.join("__");

        const instance = new currentModel();
        const field = instance.getFields()[part];

        if (field instanceof ForeignKey) {
          const relatedModel = field.getRelatedModel() ??
            (typeof field.relatedModel === "string"
              ? registry.get(field.relatedModel)
              : undefined);

          if (relatedModel) {
            const relatedTable = this.getRelatedTableName(relatedModel);
            const joinAlias = `${currentAlias}_${part}`;
            const fkColumn = field.getColumnName();
            const relatedPkCol = new relatedModel()
              .getPrimaryKeyField()
              ?.getColumnName() ?? "id";

            this.addJoin({
              alias: joinAlias,
              selectPath: pathKey,
              relatedModel,
              sql: `LEFT JOIN ${this.quote(relatedTable)} AS ${
                this.quote(joinAlias)
              } ON ${this.quote(currentAlias)}.${this.quote(fkColumn)} = ${
                this.quote(joinAlias)
              }.${this.quote(relatedPkCol)}`,
            });
            this._selectRelatedModels.set(pathKey, relatedModel);

            currentModel = relatedModel;
            currentAlias = joinAlias;
          }
        }
      }
    }
  }

  /**
   * Prepare joins & SQL aggregation expressions for `state.annotations`.
   */
  private prepareAnnotations(): void {
    for (const [alias, agg] of Object.entries(this.state.annotations)) {
      const expr = this.buildAnnotationAggregation(agg);
      this._annotationExprs.set(alias, expr);
    }
  }

  /**
   * Resolve a relation/field path inside an annotation (supporting reverse FK,
   * forward FK, ManyToMany, nested paths, and direct columns) and return its
   * SQL aggregation expression.
   */
  private buildAnnotationAggregation(agg: Aggregation): string {
    const distinct = agg.distinct ? "DISTINCT " : "";
    if (agg.field === "*") {
      return `${agg.func}(${distinct}*)`;
    }

    const parts = agg.field.split("__");
    const registry = ModelRegistry.instance;
    let currentModel: new () => Model = this.state.model;
    let currentAlias = this.tableName;
    let targetColRef: string | null = null;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const instance = new currentModel();
      const fields = instance.getFields();
      const field = fields[part];

      // 1. Forward ForeignKey / OneToOneField
      if (field instanceof ForeignKey) {
        const relatedModel = field.getRelatedModel() ??
          (typeof field.relatedModel === "string"
            ? registry.get(field.relatedModel)
            : undefined);
        if (relatedModel && !isLast) {
          const relatedTable = this.getRelatedTableName(relatedModel);
          const joinAlias = `${currentAlias}_${part}`;
          const relatedInst = new relatedModel();
          const relatedPkCol = (typeof field.options.toField === "string"
            ? relatedInst.getFields()[field.options.toField]?.getColumnName()
            : undefined) ??
            relatedInst.getPrimaryKeyFields()[0]?.getColumnName() ??
            "id";
          this.addJoin({
            alias: joinAlias,
            sql: `LEFT JOIN ${this.quote(relatedTable)} AS ${
              this.quote(joinAlias)
            } ON ${this.quote(currentAlias)}.${
              this.quote(field.getColumnName())
            } = ${this.quote(joinAlias)}.${this.quote(relatedPkCol)}`,
          });
          currentModel = relatedModel;
          currentAlias = joinAlias;
          continue;
        }
        targetColRef = `${this.quote(currentAlias)}.${
          this.quote(field.getColumnName())
        }`;
        break;
      }

      // 2. Forward ManyToManyField
      if (field instanceof ManyToManyField) {
        const throughInfo = field.getThroughInfo(
          currentModel as unknown as typeof Model,
          part,
        );
        if (throughInfo) {
          const currentPkCol = instance.getPrimaryKeyField()?.getColumnName() ??
            "id";
          const throughAlias = `${currentAlias}_${part}_m2m`;
          const targetTable = this.getRelatedTableName(
            throughInfo.relatedModel,
          );
          const targetPkCol = new throughInfo.relatedModel()
            .getPrimaryKeyField()
            ?.getColumnName() ?? "id";
          const targetAlias = `${currentAlias}_${part}`;

          this.addJoin({
            alias: throughAlias,
            sql: `LEFT JOIN ${this.quote(throughInfo.tableName)} AS ${
              this.quote(throughAlias)
            } ON ${this.quote(throughAlias)}.${
              this.quote(throughInfo.sourceColumn)
            } = ${this.quote(currentAlias)}.${this.quote(currentPkCol)}`,
          });
          this.addJoin({
            alias: targetAlias,
            sql: `LEFT JOIN ${this.quote(targetTable)} AS ${
              this.quote(targetAlias)
            } ON ${this.quote(targetAlias)}.${this.quote(targetPkCol)} = ${
              this.quote(throughAlias)
            }.${this.quote(throughInfo.targetColumn)}`,
          });
          currentModel = throughInfo.relatedModel;
          currentAlias = targetAlias;
          if (isLast) {
            targetColRef = `${this.quote(targetAlias)}.${
              this.quote(targetPkCol)
            }`;
          }
          continue;
        }
      }

      // 3. Regular column field on current model
      if (field) {
        targetColRef = `${this.quote(currentAlias)}.${
          this.quote(field.getColumnName())
        }`;
        break;
      }

      // 4. Reverse ForeignKey relation (relatedName)
      const reverseFk = registry
        .getReverseRelations(currentModel.name)
        .find((r) => r.relatedName === part);
      if (reverseFk) {
        const childModel = registry.get(reverseFk.relatedModelName);
        if (childModel) {
          const childInst = new childModel();
          const childTable = this.getRelatedTableName(childModel);
          const fkField = childInst.getFields()[reverseFk.fieldName];
          const fkCol = fkField?.getColumnName() ?? `${reverseFk.fieldName}_id`;
          const parentPkCol = (fkField instanceof ForeignKey &&
              typeof fkField.options.toField === "string"
            ? instance.getFields()[fkField.options.toField]?.getColumnName()
            : undefined) ??
            instance.getPrimaryKeyFields()[0]?.getColumnName() ??
            "id";
          const childPkCol = childInst.getPrimaryKeyFields()[0]
            ?.getColumnName() ?? "id";
          const joinAlias = `${currentAlias}_${part}`;

          this.addJoin({
            alias: joinAlias,
            sql: `LEFT JOIN ${this.quote(childTable)} AS ${
              this.quote(joinAlias)
            } ON ${this.quote(joinAlias)}.${this.quote(fkCol)} = ${
              this.quote(currentAlias)
            }.${this.quote(parentPkCol)}`,
          });
          currentModel = childModel;
          currentAlias = joinAlias;
          if (isLast) {
            targetColRef = `${this.quote(joinAlias)}.${this.quote(childPkCol)}`;
          }
          continue;
        }
      }

      // 5. Reverse ManyToMany relation (relatedName)
      const reverseM2m = registry
        .getReverseManyToMany(currentModel.name)
        .find((r) => r.relatedName === part);
      if (reverseM2m) {
        const sourceModel = registry.get(reverseM2m.sourceModelName);
        if (sourceModel) {
          const sourceInst = new sourceModel();
          const m2mField = sourceInst.getFields()[reverseM2m.fieldName];
          if (m2mField instanceof ManyToManyField) {
            const throughInfo = m2mField.getThroughInfo(
              sourceModel,
              reverseM2m.fieldName,
            );
            if (throughInfo) {
              const currentPkCol = instance.getPrimaryKeyField()
                ?.getColumnName() ?? "id";
              const sourceTable = this.getRelatedTableName(sourceModel);
              const sourcePkCol = sourceInst.getPrimaryKeyField()
                ?.getColumnName() ?? "id";
              const throughAlias = `${currentAlias}_${part}_m2m`;
              const targetAlias = `${currentAlias}_${part}`;

              this.addJoin({
                alias: throughAlias,
                sql: `LEFT JOIN ${this.quote(throughInfo.tableName)} AS ${
                  this.quote(throughAlias)
                } ON ${this.quote(throughAlias)}.${
                  this.quote(throughInfo.targetColumn)
                } = ${this.quote(currentAlias)}.${this.quote(currentPkCol)}`,
              });
              this.addJoin({
                alias: targetAlias,
                sql: `LEFT JOIN ${this.quote(sourceTable)} AS ${
                  this.quote(targetAlias)
                } ON ${this.quote(targetAlias)}.${this.quote(sourcePkCol)} = ${
                  this.quote(throughAlias)
                }.${this.quote(throughInfo.sourceColumn)}`,
              });
              currentModel = sourceModel;
              currentAlias = targetAlias;
              if (isLast) {
                targetColRef = `${this.quote(targetAlias)}.${
                  this.quote(sourcePkCol)
                }`;
              }
              continue;
            }
          }
        }
      }

      // Fallback: raw column name on current alias
      targetColRef = `${this.quote(currentAlias)}.${this.quote(part)}`;
      break;
    }

    const col = targetColRef ??
      `${this.quote(this.tableName)}.${this.quote(agg.field)}`;
    return `${agg.func}(${distinct}${col})`;
  }

  private getCompiledJoins(): string | null {
    if (this._joins.size === 0) return null;
    return Array.from(this._joins.values()).map((j) => j.sql).join(" ");
  }

  /**
   * Build the column list for SELECT.
   */
  private buildSelectColumns(): string {
    const selectRelatedCols: string[] = [];
    for (const join of this._joins.values()) {
      if (!join.selectPath || !join.relatedModel) continue;
      const relatedInst = new join.relatedModel();
      const colFields = relatedInst.getColumnFields();
      for (const field of Object.values(colFields)) {
        const colName = field.getColumnName();
        const colAlias = `___sr___${join.selectPath}___col___${colName}`;
        selectRelatedCols.push(
          `${this.quote(join.alias)}.${this.quote(colName)} AS ${
            this.quote(colAlias)
          }`,
        );
      }
    }

    const annotationCols: string[] = [];
    for (const [alias, agg] of Object.entries(this.state.annotations)) {
      const expr = this._annotationExprs.get(alias) ??
        this.buildAggregation(agg);
      annotationCols.push(`${expr} AS ${this.quote(alias)}`);
    }

    if (this.state.selectFields.length > 0) {
      const fieldCols = this.state.selectFields
        .filter((f) => !this.state.deferFields.includes(f))
        .map((f) => `${this.quote(this.tableName)}.${this.quote(f)}`);
      return [...fieldCols, ...selectRelatedCols, ...annotationCols].join(
        ", ",
      ) || "*";
    }

    const base = `${this.quote(this.tableName)}.*`;
    const extra = [...selectRelatedCols, ...annotationCols];
    return extra.length > 0 ? `${base}, ${extra.join(", ")}` : base;
  }

  /**
   * Build a single aggregation expression (e.g. `COUNT("id")`).
   */
  private buildAggregation(agg: Aggregation): string {
    const field = agg.field === "*" ? "*" : this.quote(agg.field);
    const distinct = agg.distinct ? "DISTINCT " : "";
    return `${agg.func}(${distinct}${field})`;
  }

  /**
   * Build LEFT JOIN clauses for `selectRelated` paths.
   */
  private buildJoins(): string | null {
    if (this.state.selectRelated.length === 0) {
      return null;
    }

    const joins: string[] = [];
    const registry = ModelRegistry.instance;

    for (const relatedPath of this.state.selectRelated) {
      const parts = relatedPath.split("__");
      let currentModel = this.state.model;
      let currentAlias = this.tableName;

      for (const part of parts) {
        const instance = new currentModel();
        const field = (instance as Record<string, unknown>)[part];

        if (field && typeof field === "object" && "relatedModel" in field) {
          const relatedRef =
            (field as { relatedModel: string | (new () => Model) })
              .relatedModel;
          const relatedModel = typeof relatedRef === "string"
            ? registry.get(relatedRef)
            : relatedRef;

          if (relatedModel) {
            const relatedTable = this.getRelatedTableName(relatedModel);
            const joinAlias = `${currentAlias}_${part}`;
            const colFn = (field as unknown as {
              getColumnName?: () => string;
            }).getColumnName;
            const fkColumn = typeof colFn === "function"
              ? colFn.call(field)
              : `${part}_id`;
            const relatedPkCol = new relatedModel()
              .getPrimaryKeyField()
              ?.getColumnName() ?? "id";

            joins.push(
              `LEFT JOIN ${this.quote(relatedTable)} AS ${
                this.quote(joinAlias)
              } ` +
                `ON ${this.quote(currentAlias)}.${this.quote(fkColumn)} = ${
                  this.quote(joinAlias)
                }.${this.quote(relatedPkCol)}`,
            );

            currentModel = relatedModel as new () => T;
            currentAlias = joinAlias;
          }
        }
      }
    }

    return joins.length > 0 ? joins.join(" ") : null;
  }

  /**
   * Get the table name from a related model class, unified with `Model.getTableName()`.
   */
  private getRelatedTableName(model: new () => Model): string {
    const modelClass = model as unknown as typeof Model;
    if (typeof modelClass.getTableName === "function") {
      return modelClass.getTableName();
    }
    return new model().getTableName();
  }

  /**
   * Build the WHERE clause from all active filters (excluding annotation
   * alias filters, which belong in HAVING) and compound Q trees.
   */
  private buildWhere(): string | null {
    const parts: string[] = [];

    for (const filter of this.state.filters) {
      if (filter.field in this.state.annotations) continue;
      parts.push(this.buildCondition(filter));
    }

    if (this.state.qFilters && this.state.qFilters.length > 0) {
      for (const qNode of this.state.qFilters) {
        const sql = this.buildResolvedQ(qNode);
        if (sql) {
          parts.push(sql);
        }
      }
    }

    return parts.length > 0 ? parts.join(" AND ") : null;
  }

  /**
   * Build the HAVING clause for filters referencing annotation aliases.
   */
  private buildHaving(): string | null {
    if (Object.keys(this.state.annotations).length === 0) return null;
    const parts: string[] = [];

    for (const filter of this.state.filters) {
      if (!(filter.field in this.state.annotations)) continue;
      const expr = this._annotationExprs.get(filter.field) ??
        this.quote(filter.field);
      const condition = this.buildLookup(expr, filter.lookup, filter.value);
      parts.push(filter.negated ? `NOT (${condition})` : condition);
    }

    return parts.length > 0 ? parts.join(" AND ") : null;
  }

  /**
   * Recursively compile a ResolvedQ expression tree into SQL.
   */
  private buildResolvedQ(node: ResolvedQ): string | null {
    if (node.children.length === 0) {
      if (node.conditions.length === 0) {
        return null;
      }
      const conds = node.conditions.map((f) => this.buildCondition(f));
      if (conds.length === 1) {
        return node.negated ? `NOT (${conds[0]})` : conds[0];
      }
      const joined = conds.join(" AND ");
      return node.negated ? `NOT (${joined})` : `(${joined})`;
    }

    const parts: string[] = [];

    if (node.conditions.length > 0) {
      const conds = node.conditions.map((f) => this.buildCondition(f));
      parts.push(conds.length === 1 ? conds[0] : `(${conds.join(" AND ")})`);
    }

    for (const child of node.children) {
      const childSql = this.buildResolvedQ(child);
      if (childSql) {
        parts.push(childSql);
      }
    }

    if (parts.length === 0) {
      return null;
    }

    if (parts.length === 1) {
      return node.negated ? `NOT (${parts[0]})` : parts[0];
    }

    const joined = parts.join(` ${node.connector} `);
    return node.negated ? `NOT (${joined})` : `(${joined})`;
  }

  /**
   * Build a single filter condition, optionally negated.
   */
  private buildCondition(filter: ParsedFilter): string {
    const column = this.buildColumnRef(filter.field);
    const condition = this.buildLookup(column, filter.lookup, filter.value);

    if (filter.negated) {
      return `NOT (${condition})`;
    }
    return condition;
  }

  /**
   * Build a qualified column reference, handling related field paths.
   */
  private buildColumnRef(field: string): string {
    if (field.includes("__")) {
      const parts = field.split("__");
      const column = parts.pop()!;
      const path = parts.join("_");
      return `${this.quote(`${this.tableName}_${path}`)}.${this.quote(column)}`;
    }
    return `${this.quote(this.tableName)}.${this.quote(field)}`;
  }

  /**
   * Build a SQL lookup expression for the given column, lookup type, and value.
   */
  private buildLookup(
    column: string,
    lookup: LookupType,
    value: unknown,
  ): string {
    const rhsValue = (val: unknown): string => {
      if (isFExpression(val)) {
        return compileExpressionToSQL(
          val,
          (f) => this.buildColumnRef(this.resolveFieldColumn(f)),
          (v) => this.addParam(v),
        );
      }
      return this.addParam(val);
    };

    switch (lookup) {
      case "exact":
        if (value === null) {
          return `${column} IS NULL`;
        }
        return `${column} = ${rhsValue(value)}`;

      case "iexact":
        return `LOWER(${column}) = LOWER(${rhsValue(value)})`;

      case "contains":
        return `${column} LIKE ${this.addParam(`%${value}%`)}`;

      case "icontains":
        return `${column} LIKE ${this.addParam(`%${value}%`)} COLLATE NOCASE`;

      case "startswith":
        return `${column} LIKE ${this.addParam(`${value}%`)}`;

      case "istartswith":
        return `${column} LIKE ${this.addParam(`${value}%`)} COLLATE NOCASE`;

      case "endswith":
        return `${column} LIKE ${this.addParam(`%${value}`)}`;

      case "iendswith":
        return `${column} LIKE ${this.addParam(`%${value}`)} COLLATE NOCASE`;

      case "gt":
        return `${column} > ${rhsValue(value)}`;

      case "gte":
        return `${column} >= ${rhsValue(value)}`;

      case "lt":
        return `${column} < ${rhsValue(value)}`;

      case "lte":
        return `${column} <= ${rhsValue(value)}`;

      case "in":
        if (Array.isArray(value) && value.length === 0) {
          return "FALSE";
        }
        if (Array.isArray(value)) {
          const placeholders = value.map((v) => this.addParam(v)).join(", ");
          return `${column} IN (${placeholders})`;
        }
        return `${column} IN (${this.addParam(value)})`;

      case "range": {
        const [min, max] = value as [unknown, unknown];
        return `${column} BETWEEN ${this.addParam(min)} AND ${
          this.addParam(max)
        }`;
      }

      case "isnull":
        return value ? `${column} IS NULL` : `${column} IS NOT NULL`;

      case "regex":
        // Requires a custom REGEXP function registered at connection time.
        return `${column} REGEXP ${this.addParam(value)}`;

      case "iregex":
        return `${column} REGEXP ${this.addParam(value)}`;

      case "date":
        return `DATE(${column}) = ${this.addParam(value)}`;

      case "year":
        return `CAST(strftime('%Y', ${column}) AS INTEGER) = ${
          this.addParam(value)
        }`;

      case "month":
        return `CAST(strftime('%m', ${column}) AS INTEGER) = ${
          this.addParam(value)
        }`;

      case "day":
        return `CAST(strftime('%d', ${column}) AS INTEGER) = ${
          this.addParam(value)
        }`;

      case "week":
        return `CAST(strftime('%W', ${column}) AS INTEGER) = ${
          this.addParam(value)
        }`;

      case "weekday":
        // strftime('%w') returns 0=Sunday … 6=Saturday (same as Django).
        return `CAST(strftime('%w', ${column}) AS INTEGER) = ${
          this.addParam(value)
        }`;

      default:
        return `${column} = ${this.addParam(value)}`;
    }
  }

  /**
   * Build the ORDER BY clause from the state's ordering list.
   */
  private buildOrderBy(): string | null {
    const ordering = this.state.ordering;
    const hasJoins = this._joins.size > 0;

    if (ordering.length === 0) {
      if (this.state.reversed) {
        return this.getPrimaryKeyColumns()
          .map((pk) => {
            const col = hasJoins
              ? `${this.quote(this.tableName)}.${this.quote(pk)}`
              : this.quote(pk);
            return `${col} DESC`;
          })
          .join(", ");
      }
      return null;
    }

    return ordering
      .map((o) => {
        // ParsedOrdering uses `direction: "ASC" | "DESC"`; reversed flips the direction once.
        const isDesc = o.direction === "DESC";
        const descending = this.state.reversed ? !isDesc : isDesc;
        const dir = descending ? "DESC" : "ASC";
        if (o.field in this.state.annotations) {
          return `${this.quote(o.field)} ${dir}`;
        }
        const col = hasJoins
          ? `${this.quote(this.tableName)}.${
            this.quote(this.resolveFieldColumn(o.field))
          }`
          : this.quote(o.field);
        return `${col} ${dir}`;
      })
      .join(", ");
  }

  /**
   * Build a `SELECT COUNT(*)` query.
   */
  buildCount(): CompiledQuery {
    const parts: string[] = ["SELECT COUNT(*)"];
    parts.push("FROM", this.quote(this.tableName));

    const joins = this.buildJoins();
    if (joins) parts.push(joins);

    const where = this.buildWhere();
    if (where) parts.push("WHERE", where);

    return { sql: parts.join(" "), params: this.params };
  }

  /**
   * Build an aggregate query (e.g. `SUM`, `AVG`).
   */
  buildAggregate(
    aggregations: Record<string, Aggregation>,
  ): CompiledQuery {
    const aggCols = Object.entries(aggregations).map(
      ([alias, agg]) => `${this.buildAggregation(agg)} AS ${this.quote(alias)}`,
    );

    const parts: string[] = ["SELECT", aggCols.join(", ")];
    parts.push("FROM", this.quote(this.tableName));

    const joins = this.buildJoins();
    if (joins) parts.push(joins);

    const where = this.buildWhere();
    if (where) parts.push("WHERE", where);

    return { sql: parts.join(" "), params: this.params };
  }

  /**
   * Build an `INSERT INTO … VALUES (…)` query.
   *
   * @param tableName - The target table.
   * @param data - Column → value map.
   */
  static buildInsert(
    tableName: string,
    data: Record<string, unknown>,
  ): CompiledQuery {
    const columns = Object.keys(data);
    if (columns.length === 0) {
      return {
        sql: `INSERT INTO "${tableName}" DEFAULT VALUES`,
        params: [],
      };
    }

    const params = Object.values(data);
    const placeholders = columns.map(() => "?");

    const sql =
      `INSERT INTO "${tableName}" (${
        columns.map((c) => `"${c}"`).join(", ")
      }) ` +
      `VALUES (${placeholders.join(", ")})`;

    return { sql, params };
  }

  /**
   * Build an `UPDATE … SET … WHERE …` query for single or composite primary keys.
   *
   * @param tableName - The target table.
   * @param id - Primary key value (scalar for single PK, tuple array for composite PK).
   * @param data - Column → value map (must not include PK columns).
   * @param idColumn - Name(s) of the primary key column(s). Defaults to `"id"`.
   */
  static buildUpdate(
    tableName: string,
    id: unknown,
    data: Record<string, unknown>,
    idColumn: string | string[] = "id",
  ): CompiledQuery {
    const columns = Object.keys(data);
    const setClauses = columns.map((col) => `"${col}" = ?`);

    if (Array.isArray(idColumn)) {
      if (!Array.isArray(id) || id.length !== idColumn.length) {
        throw new Error(
          `Composite primary key update on '${tableName}' requires ${idColumn.length} values (${
            idColumn.join(", ")
          }).`,
        );
      }
      const whereClauses = idColumn.map((col) => `"${col}" = ?`).join(" AND ");
      const params = [...Object.values(data), ...id];
      const sql = `UPDATE "${tableName}" SET ${
        setClauses.join(", ")
      } WHERE ${whereClauses}`;
      return { sql, params };
    }

    const params = [...Object.values(data), id];
    const sql = `UPDATE "${tableName}" SET ${
      setClauses.join(", ")
    } WHERE "${idColumn}" = ?`;

    return { sql, params };
  }

  /**
   * Build a `DELETE FROM … WHERE …` query for single or composite primary keys.
   *
   * @param tableName - The target table.
   * @param id - Primary key value (scalar for single PK, tuple array for composite PK).
   * @param idColumn - Name(s) of the primary key column(s). Defaults to `"id"`.
   */
  static buildDelete(
    tableName: string,
    id: unknown,
    idColumn: string | string[] = "id",
  ): CompiledQuery {
    if (Array.isArray(idColumn)) {
      if (!Array.isArray(id) || id.length !== idColumn.length) {
        throw new Error(
          `Composite primary key delete on '${tableName}' requires ${idColumn.length} values (${
            idColumn.join(", ")
          }).`,
        );
      }
      const whereClauses = idColumn.map((col) => `"${col}" = ?`).join(" AND ");
      return {
        sql: `DELETE FROM "${tableName}" WHERE ${whereClauses}`,
        params: [...id],
      };
    }

    return {
      sql: `DELETE FROM "${tableName}" WHERE "${idColumn}" = ?`,
      params: [id],
    };
  }

  /**
   * Build a `DELETE FROM …` query filtered by the current QueryState.
   */
  buildDeleteMany(): CompiledQuery {
    const parts: string[] = [`DELETE FROM ${this.quote(this.tableName)}`];

    const where = this.buildWhere();
    if (where) parts.push("WHERE", where);

    return { sql: parts.join(" "), params: this.params };
  }

  /**
   * Build an `UPDATE … SET … WHERE …` query filtered by the current QueryState.
   *
   * @param data - Column → value map of fields to update.
   */
  buildUpdateMany(data: Record<string, unknown>): CompiledQuery {
    const setClauses = Object.entries(data).map(([col, val]) => {
      const targetCol = this.resolveFieldColumn(col);
      if (isFExpression(val)) {
        const exprSql = compileExpressionToSQL(
          val,
          (f) => this.quote(this.resolveFieldColumn(f)),
          (v) => this.addParam(v),
        );
        return `${this.quote(targetCol)} = ${exprSql}`;
      }
      return `${this.quote(targetCol)} = ${this.addParam(val)}`;
    });

    const parts: string[] = [
      `UPDATE ${this.quote(this.tableName)}`,
      "SET",
      setClauses.join(", "),
    ];

    const where = this.buildWhere();
    if (where) parts.push("WHERE", where);

    return { sql: parts.join(" "), params: this.params };
  }
}

// ============================================================================
// Value Conversion & Row Processing Helpers
// ============================================================================

/**
 * Convert a JavaScript value to its SQLite storage representation.
 *
 * - `Date` → ISO 8601 string
 * - `boolean` → `1` or `0`
 * - `F` / `CombinedExpression` → passed through untouched for SQL compilation
 * - Plain objects → JSON string
 * - `undefined` → `null`
 *
 * @param value - The JavaScript value to convert.
 * @returns The SQLite-compatible representation.
 */
export function toSQLiteValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (isFExpression(value)) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * Convert a SQLite storage value back to a JavaScript representation.
 *
 * - `DateTimeField` / `DateField` strings → `Date` objects
 * - `BooleanField` integers → `boolean`
 * - `JSONField` strings → parsed objects
 *
 * @param value - The raw SQLite value.
 * @param fieldType - Optional Alexi field type name for type-aware coercion.
 * @returns The JavaScript-native representation.
 */
export function fromSQLiteValue(value: unknown, fieldType?: string): unknown {
  if (value === null || value === undefined) return null;

  if (fieldType === "DateTimeField" || fieldType === "DateField") {
    if (typeof value === "string") return new Date(value);
  }

  if (fieldType === "BooleanField") {
    return value === 1 || value === true;
  }

  if (fieldType === "JSONField") {
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
  }

  return value;
}

/**
 * Prepare a record's values for SQLite storage via {@link toSQLiteValue}.
 *
 * @param data - Column → JS value map.
 * @returns Column → SQLite-compatible value map.
 */
export function prepareSQLiteData(
  data: Record<string, unknown>,
): Record<string, unknown> {
  const prepared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    prepared[key] = toSQLiteValue(value);
  }
  return prepared;
}

/**
 * Process a raw SQLite row into JavaScript types matching a model's fields,
 * including unpacking `___sr___` joined `selectRelated` columns.
 *
 * @param row - Raw row returned by SQLite or Cloudflare D1.
 * @param model - Model constructor for field-type lookup.
 * @param selectRelatedModels - Optional map of joined relation paths to models.
 * @returns Converted row record ready for `Model.fromDB()`.
 */
export function processSQLiteRow<T extends Model>(
  row: Record<string, unknown>,
  model: new () => T,
  selectRelatedModels?: Map<string, new () => Model>,
): Record<string, unknown> {
  const instance = new model();
  const fields = instance.getFields();
  const colToFieldType = new Map<string, string>();
  for (const [key, field] of Object.entries(fields)) {
    const fType = field?.constructor?.name;
    if (fType) {
      colToFieldType.set(key, fType);
      colToFieldType.set(field.getColumnName(), fType);
    }
  }

  const processed: Record<string, unknown> = {};
  const relatedData: Record<string, Record<string, unknown>> = {};
  const relatedFieldTypes = new Map<string, Map<string, string>>();

  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith("___sr___")) {
      const rest = key.slice("___sr___".length);
      const sepIdx = rest.indexOf("___col___");
      if (sepIdx !== -1) {
        const path = rest.slice(0, sepIdx);
        const col = rest.slice(sepIdx + "___col___".length);
        let typeMap = relatedFieldTypes.get(path);
        if (!typeMap) {
          typeMap = new Map();
          const relModel = selectRelatedModels?.get(path);
          if (relModel) {
            const relInst = new relModel();
            for (const [rk, rf] of Object.entries(relInst.getFields())) {
              const rt = rf?.constructor?.name;
              if (rt) {
                typeMap.set(rk, rt);
                typeMap.set(rf.getColumnName(), rt);
              }
            }
          }
          relatedFieldTypes.set(path, typeMap);
        }
        if (!relatedData[path]) relatedData[path] = {};
        relatedData[path][col] = fromSQLiteValue(value, typeMap.get(col));
        continue;
      }
    }

    processed[key] = fromSQLiteValue(value, colToFieldType.get(key));
  }

  if (Object.keys(relatedData).length > 0) {
    processed.__selectRelated = relatedData;
  }

  return processed;
}
