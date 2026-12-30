/**
 * PostgreSQL Query Builder
 *
 * Translates Alexi ORM QueryState into parameterized SQL queries.
 *
 * @module
 */

import {
  compileExpressionToSQL,
  ForeignKey,
  isFExpression,
  ManyToManyField,
  ModelRegistry,
} from "@alexi/core/db";
import type {
  Aggregation,
  CompiledQuery,
  LookupType,
  Model,
  ParsedFilter,
  ParsedOrdering,
  QueryState,
  ResolvedQ,
} from "@alexi/core/db";
import { LOOKUP_OPERATORS } from "./types.ts";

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
 * Build a parameterized SQL query from QueryState
 */
export class PostgresQueryBuilder<T extends Model> {
  private state: QueryState<T>;
  private params: unknown[] = [];
  private paramIndex = 1;
  private tableName: string;
  private schema: string;
  private _joins: Map<string, JoinClause> = new Map();
  private _selectRelatedModels: Map<string, new () => Model> = new Map();
  private _annotationExprs: Map<string, string> = new Map();

  constructor(state: QueryState<T>, schema = "public") {
    this.state = state;
    this.schema = schema;
    this.tableName = this.getTableName(state.model);
  }

  /**
   * Return the map of `selectRelated` relation path -> related Model class
   * discovered during `buildSelect()`.
   */
  getSelectRelatedModels(): Map<string, new () => Model> {
    return this._selectRelatedModels;
  }

  /**
   * Resolve a model field name to its database column name.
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
   * Get table name from model metadata, unified with `Model.getTableName()`.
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
   * Get fully qualified table name with schema
   */
  private qualifiedTable(): string {
    return `"${this.schema}"."${this.tableName}"`;
  }

  /**
   * Quote an identifier (column or table name)
   */
  private quote(name: string): string {
    return `"${name}"`;
  }

  /**
   * Add a parameter and return its placeholder
   */
  private addParam(value: unknown): string {
    this.params.push(value);
    return `$${this.paramIndex++}`;
  }

  /**
   * Build SELECT query
   */
  buildSelect(): CompiledQuery {
    this._joins.clear();
    this._selectRelatedModels.clear();
    this._annotationExprs.clear();

    this.prepareSelectRelatedJoins();
    this.prepareAnnotations();

    const parts: string[] = [];

    // SELECT clause
    parts.push("SELECT");

    // DISTINCT
    if (this.state.distinctFields.length > 0) {
      if (
        this.state.distinctFields.length === 1 &&
        this.state.distinctFields[0] === "*"
      ) {
        parts.push("DISTINCT");
      } else {
        const distinctCols = this.state.distinctFields.map((f) => this.quote(f))
          .join(", ");
        parts.push(`DISTINCT ON (${distinctCols})`);
      }
    }

    // Columns (main table + selectRelated aliased columns + annotations)
    const columns = this.buildSelectColumns();
    parts.push(columns);

    // FROM
    parts.push("FROM", this.qualifiedTable());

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
        (pkCol) => `${this.qualifiedTable()}.${this.quote(pkCol)}`,
      );
      for (const join of this._joins.values()) {
        if (join.selectPath && join.relatedModel) {
          const relInst = new join.relatedModel();
          const relPkFields = relInst.getPrimaryKeyFields();
          const relPkCols = relPkFields.length > 0
            ? relPkFields.map((f) => f.getColumnName())
            : ["id"];
          for (const relPk of relPkCols) {
            groupCols.push(`${this.quote(join.alias)}.${this.quote(relPk)}`);
          }
        }
      }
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

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }

  private addJoin(join: JoinClause): void {
    const existing = this._joins.get(join.alias);
    if (!existing) {
      this._joins.set(join.alias, join);
    } else if (join.selectPath && !existing.selectPath) {
      existing.selectPath = join.selectPath;
      existing.relatedModel = join.relatedModel;
    }
  }

  private prepareSelectRelatedJoins(): void {
    if (this.state.selectRelated.length === 0) return;
    const registry = ModelRegistry.instance;

    for (const relatedPath of this.state.selectRelated) {
      const parts = relatedPath.split("__");
      let currentModel: new () => Model = this.state.model;
      let currentAlias = this.tableName;
      let isRoot = true;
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
            const lhsRef = isRoot
              ? this.qualifiedTable()
              : this.quote(currentAlias);

            this.addJoin({
              alias: joinAlias,
              selectPath: pathKey,
              relatedModel,
              sql:
                `LEFT JOIN "${this.schema}"."${relatedTable}" AS "${joinAlias}" ` +
                `ON ${lhsRef}.${
                  this.quote(fkColumn)
                } = "${joinAlias}"."${relatedPkCol}"`,
            });
            this._selectRelatedModels.set(pathKey, relatedModel);

            currentModel = relatedModel;
            currentAlias = joinAlias;
            isRoot = false;
          }
        }
      }
    }
  }

  private prepareAnnotations(): void {
    for (const [alias, agg] of Object.entries(this.state.annotations)) {
      const expr = this.buildAnnotationAggregation(agg);
      this._annotationExprs.set(alias, expr);
    }
  }

  private buildAnnotationAggregation(agg: Aggregation): string {
    const distinct = agg.distinct ? "DISTINCT " : "";
    if (agg.field === "*") {
      return `${agg.func}(${distinct}*)`;
    }

    const parts = agg.field.split("__");
    const registry = ModelRegistry.instance;
    let currentModel: new () => Model = this.state.model;
    let currentAlias = this.tableName;
    let isRoot = true;
    let targetColRef: string | null = null;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      const instance = new currentModel();
      const fields = instance.getFields();
      const field = fields[part];
      const lhsRef = isRoot ? this.qualifiedTable() : this.quote(currentAlias);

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
            sql:
              `LEFT JOIN "${this.schema}"."${relatedTable}" AS "${joinAlias}" ` +
              `ON ${lhsRef}.${
                this.quote(field.getColumnName())
              } = "${joinAlias}"."${relatedPkCol}"`,
          });
          currentModel = relatedModel;
          currentAlias = joinAlias;
          isRoot = false;
          continue;
        }
        targetColRef = `${lhsRef}.${this.quote(field.getColumnName())}`;
        break;
      }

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
            sql:
              `LEFT JOIN "${this.schema}"."${throughInfo.tableName}" AS "${throughAlias}" ` +
              `ON "${throughAlias}"."${throughInfo.sourceColumn}" = ${lhsRef}.${
                this.quote(currentPkCol)
              }`,
          });
          this.addJoin({
            alias: targetAlias,
            sql:
              `LEFT JOIN "${this.schema}"."${targetTable}" AS "${targetAlias}" ` +
              `ON "${targetAlias}"."${targetPkCol}" = "${throughAlias}"."${throughInfo.targetColumn}"`,
          });
          currentModel = throughInfo.relatedModel;
          currentAlias = targetAlias;
          isRoot = false;
          if (isLast) {
            targetColRef = `"${targetAlias}"."${targetPkCol}"`;
          }
          continue;
        }
      }

      if (field) {
        targetColRef = `${lhsRef}.${this.quote(field.getColumnName())}`;
        break;
      }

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
            sql:
              `LEFT JOIN "${this.schema}"."${childTable}" AS "${joinAlias}" ` +
              `ON "${joinAlias}"."${fkCol}" = ${lhsRef}.${
                this.quote(parentPkCol)
              }`,
          });
          currentModel = childModel;
          currentAlias = joinAlias;
          isRoot = false;
          if (isLast) {
            targetColRef = `"${joinAlias}"."${childPkCol}"`;
          }
          continue;
        }
      }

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
                sql:
                  `LEFT JOIN "${this.schema}"."${throughInfo.tableName}" AS "${throughAlias}" ` +
                  `ON "${throughAlias}"."${throughInfo.targetColumn}" = ${lhsRef}.${
                    this.quote(currentPkCol)
                  }`,
              });
              this.addJoin({
                alias: targetAlias,
                sql:
                  `LEFT JOIN "${this.schema}"."${sourceTable}" AS "${targetAlias}" ` +
                  `ON "${targetAlias}"."${sourcePkCol}" = "${throughAlias}"."${throughInfo.sourceColumn}"`,
              });
              currentModel = sourceModel;
              currentAlias = targetAlias;
              isRoot = false;
              if (isLast) {
                targetColRef = `"${targetAlias}"."${sourcePkCol}"`;
              }
              continue;
            }
          }
        }
      }

      targetColRef = `${lhsRef}.${this.quote(part)}`;
      break;
    }

    const col = targetColRef ??
      `${this.qualifiedTable()}.${this.quote(agg.field)}`;
    return `${agg.func}(${distinct}${col})`;
  }

  private getCompiledJoins(): string | null {
    if (this._joins.size === 0) return null;
    return Array.from(this._joins.values()).map((j) => j.sql).join(" ");
  }

  /**
   * Build column selection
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

    // Handle annotations
    const annotationCols: string[] = [];
    for (const [alias, agg] of Object.entries(this.state.annotations)) {
      const expr = this._annotationExprs.get(alias) ??
        this.buildAggregation(agg);
      annotationCols.push(`${expr} AS ${this.quote(alias)}`);
    }

    // If only selecting specific fields
    if (this.state.selectFields.length > 0) {
      const fieldCols = this.state.selectFields
        .filter((f) => !this.state.deferFields.includes(f))
        .map((f) => `${this.qualifiedTable()}.${this.quote(f)}`);
      return [...fieldCols, ...selectRelatedCols, ...annotationCols].join(
        ", ",
      ) || "*";
    }

    // Default: select all from main table
    const base = `${this.qualifiedTable()}.*`;
    const extra = [...selectRelatedCols, ...annotationCols];
    return extra.length > 0 ? `${base}, ${extra.join(", ")}` : base;
  }

  /**
   * Build aggregation expression
   */
  private buildAggregation(agg: Aggregation): string {
    const field = agg.field === "*" ? "*" : this.quote(agg.field);
    const distinct = agg.distinct ? "DISTINCT " : "";
    return `${agg.func}(${distinct}${field})`;
  }

  /**
   * Build JOIN clauses for selectRelated
   */
  private buildJoins(): string | null {
    if (this.state.selectRelated.length === 0) {
      return null;
    }

    const joins: string[] = [];
    const registry = ModelRegistry.instance;

    for (const relatedPath of this.state.selectRelated) {
      // Handle nested relations (e.g., "author__company")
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
              `LEFT JOIN "${this.schema}"."${relatedTable}" AS "${joinAlias}" ` +
                `ON "${currentAlias}"."${fkColumn}" = "${joinAlias}"."${relatedPkCol}"`,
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
   * Get table name from a model class, unified with `Model.getTableName()`.
   */
  private getRelatedTableName(model: new () => Model): string {
    const modelClass = model as unknown as typeof Model;
    if (typeof modelClass.getTableName === "function") {
      return modelClass.getTableName();
    }
    return new model().getTableName();
  }

  /**
   * Build WHERE clause from filters (excluding annotation alias filters) and
   * compound Q trees.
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
   * Build HAVING clause for filters referencing annotation aliases.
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
   * Build a single filter condition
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
   * Build column reference (handles related fields)
   */
  private buildColumnRef(field: string): string {
    if (field.includes("__")) {
      // Related field lookup - would need join alias mapping
      // For now, convert to simple column reference
      const parts = field.split("__");
      const column = parts.pop()!;
      const path = parts.join("_");
      return `"${this.tableName}_${path}"."${column}"`;
    }
    return `${this.qualifiedTable()}.${this.quote(field)}`;
  }

  /**
   * Build lookup expression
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
        return `${column} ILIKE ${this.addParam(`%${value}%`)}`;

      case "startswith":
        return `${column} LIKE ${this.addParam(`${value}%`)}`;

      case "istartswith":
        return `${column} ILIKE ${this.addParam(`${value}%`)}`;

      case "endswith":
        return `${column} LIKE ${this.addParam(`%${value}`)}`;

      case "iendswith":
        return `${column} ILIKE ${this.addParam(`%${value}`)}`;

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
          return "FALSE"; // Empty IN clause
        }
        return `${column} = ANY(${this.addParam(value)})`;

      case "range": {
        const [min, max] = value as [unknown, unknown];
        return `${column} BETWEEN ${this.addParam(min)} AND ${
          this.addParam(max)
        }`;
      }

      case "isnull":
        return value ? `${column} IS NULL` : `${column} IS NOT NULL`;

      case "regex":
        return `${column} ~ ${this.addParam(value)}`;

      case "iregex":
        return `${column} ~* ${this.addParam(value)}`;

      case "date":
        return `DATE(${column}) = ${this.addParam(value)}`;

      case "year":
        return `EXTRACT(YEAR FROM ${column}) = ${this.addParam(value)}`;

      case "month":
        return `EXTRACT(MONTH FROM ${column}) = ${this.addParam(value)}`;

      case "day":
        return `EXTRACT(DAY FROM ${column}) = ${this.addParam(value)}`;

      case "week":
        return `EXTRACT(WEEK FROM ${column}) = ${this.addParam(value)}`;

      case "weekday":
        // PostgreSQL: 0 = Sunday, 6 = Saturday (same as Django)
        return `EXTRACT(DOW FROM ${column}) = ${this.addParam(value)}`;

      default:
        // Fallback to exact match
        return `${column} = ${this.addParam(value)}`;
    }
  }

  /**
   * Build ORDER BY clause
   */
  private buildOrderBy(): string | null {
    let ordering = this.state.ordering;
    const hasJoins = this._joins.size > 0;

    if (ordering.length === 0) {
      if (this.state.reversed) {
        return this.getPrimaryKeyColumns()
          .map((pk) => {
            const col = hasJoins
              ? `${this.qualifiedTable()}.${this.quote(pk)}`
              : this.quote(pk);
            return `${col} DESC`;
          })
          .join(", ");
      }
      return null;
    }

    // Handle reversed
    if (this.state.reversed) {
      ordering = ordering.map((o) => ({
        field: o.field,
        direction: o.direction === "ASC" ? "DESC" : "ASC",
      }));
    }

    return ordering.map((o) => {
      if (o.field in this.state.annotations) {
        return `${this.quote(o.field)} ${o.direction}`;
      }
      const col = hasJoins
        ? `${this.qualifiedTable()}.${
          this.quote(this.resolveFieldColumn(o.field))
        }`
        : this.quote(o.field);
      return `${col} ${o.direction}`;
    }).join(", ");
  }

  /**
   * Build COUNT query
   */
  buildCount(): CompiledQuery {
    const parts: string[] = ["SELECT COUNT(*)"];

    // Handle distinct
    if (
      this.state.distinctFields.length > 0 &&
      this.state.distinctFields[0] !== "*"
    ) {
      const distinctCols = this.state.distinctFields.map((f) => this.quote(f))
        .join(", ");
      parts[0] = `SELECT COUNT(DISTINCT (${distinctCols}))`;
    }

    parts.push("FROM", this.qualifiedTable());

    // JOINs
    const joins = this.buildJoins();
    if (joins) {
      parts.push(joins);
    }

    // WHERE
    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }

  /**
   * Build aggregate query
   */
  buildAggregate(aggregations: Record<string, Aggregation>): CompiledQuery {
    const aggCols = Object.entries(aggregations).map(
      ([alias, agg]) => `${this.buildAggregation(agg)} AS ${this.quote(alias)}`,
    );

    const parts: string[] = ["SELECT", aggCols.join(", ")];
    parts.push("FROM", this.qualifiedTable());

    // JOINs
    const joins = this.buildJoins();
    if (joins) {
      parts.push(joins);
    }

    // WHERE
    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }

  /**
   * Build INSERT query
   */
  static buildInsert(
    tableName: string,
    data: Record<string, unknown>,
    schema = "public",
  ): CompiledQuery {
    const columns = Object.keys(data);
    const params = Object.values(data);
    const placeholders = columns.map((_, i) => `$${i + 1}`);

    const sql = `INSERT INTO "${schema}"."${tableName}" ` +
      `(${columns.map((c) => `"${c}"`).join(", ")}) ` +
      `VALUES (${placeholders.join(", ")}) ` +
      `RETURNING *`;

    return { sql, params };
  }

  /**
   * Build UPDATE query for a single record (supports single or composite PK)
   */
  static buildUpdate(
    tableName: string,
    id: unknown,
    data: Record<string, unknown>,
    schema = "public",
    idColumn: string | string[] = "id",
  ): CompiledQuery {
    const columns = Object.keys(data);
    const params = Object.values(data);
    let paramIndex = 1;

    const setClauses = columns.map((col) => `"${col}" = $${paramIndex++}`);

    if (Array.isArray(idColumn)) {
      if (!Array.isArray(id) || id.length !== idColumn.length) {
        throw new Error(
          `Composite primary key update on '${tableName}' requires ${idColumn.length} values (${
            idColumn.join(", ")
          }).`,
        );
      }
      const whereClauses = idColumn.map((col) => `"${col}" = $${paramIndex++}`)
        .join(" AND ");
      params.push(...id);

      const sql = `UPDATE "${schema}"."${tableName}" ` +
        `SET ${setClauses.join(", ")} ` +
        `WHERE ${whereClauses} ` +
        `RETURNING *`;
      return { sql, params };
    }

    params.push(id);

    const sql = `UPDATE "${schema}"."${tableName}" ` +
      `SET ${setClauses.join(", ")} ` +
      `WHERE "${idColumn}" = $${paramIndex} ` +
      `RETURNING *`;

    return { sql, params };
  }

  /**
   * Build DELETE query for a single record (supports single or composite PK)
   */
  static buildDelete(
    tableName: string,
    id: unknown,
    schema = "public",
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
      const whereClauses = idColumn.map((col, i) => `"${col}" = $${i + 1}`)
        .join(" AND ");
      return {
        sql: `DELETE FROM "${schema}"."${tableName}" WHERE ${whereClauses}`,
        params: [...id],
      };
    }

    return {
      sql: `DELETE FROM "${schema}"."${tableName}" WHERE "${idColumn}" = $1`,
      params: [id],
    };
  }

  /**
   * Build bulk DELETE query from QueryState filters
   */
  buildDeleteMany(): CompiledQuery {
    const parts: string[] = [`DELETE FROM ${this.qualifiedTable()}`];

    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }

  /**
   * Build bulk UPDATE query from QueryState filters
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
      const placeholder = this.addParam(val);
      return `${this.quote(targetCol)} = ${placeholder}`;
    });

    const parts: string[] = [
      `UPDATE ${this.qualifiedTable()}`,
      "SET",
      setClauses.join(", "),
    ];

    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }

  /**
   * Build EXISTS query
   */
  buildExists(): CompiledQuery {
    const parts: string[] = [
      "SELECT EXISTS(SELECT 1 FROM",
      this.qualifiedTable(),
    ];

    const where = this.buildWhere();
    if (where) {
      parts.push("WHERE", where);
    }

    parts.push(")");

    return {
      sql: parts.join(" "),
      params: this.params,
    };
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Escape a LIKE pattern (escape %, _, and \)
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

/**
 * Convert JavaScript value to PostgreSQL representation
 */
export function toPostgresValue(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (isFExpression(value)) {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * Convert PostgreSQL value to JavaScript representation
 */
export function fromPostgresValue(
  value: unknown,
  fieldType?: string,
): unknown {
  if (value === null || value === undefined) {
    return null;
  }

  // Handle date/datetime strings
  if (fieldType === "DateTimeField" || fieldType === "DateField") {
    if (typeof value === "string" || value instanceof Date) {
      return new Date(value);
    }
  }

  // Handle JSON fields (already parsed by pg driver)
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
