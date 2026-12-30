/**
 * QuerySet class for Alexi ORM
 *
 * QuerySet represents a lazy database query that can be filtered, ordered,
 * and executed. QuerySets are immutable - each operation returns a new QuerySet.
 *
 * After calling fetch(), the QuerySet contains loaded data in memory.
 * Subsequent filter() calls will apply in-memory filtering instead of
 * building database queries.
 *
 * @module
 */

import { type Model, ModelRegistry } from "../models/model.ts";
import { Collector } from "../models/collector.ts";
import type { DatabaseBackend } from "../backends/backend.ts";
import { DoesNotExist, MultipleObjectsReturned } from "../models/manager.ts";
import { getBackend, getBackendByName, isInitialized } from "../setup.ts";
import {
  type TransactionOperationOptions,
  unwrapTransactionBackend,
} from "../transaction.ts";
import { Q, type ResolvedQ } from "./q.ts";
import { evaluateExpression, isFExpression } from "./f.ts";
import { postDelete, preDelete } from "../../signals/mod.ts";
import {
  type Aggregation,
  type Aggregations,
  type Annotations,
  cloneQueryState,
  type CompiledQuery,
  createQueryState,
  type FilterConditions,
  type LookupType,
  type OrderByField,
  type ParsedFilter,
  type ParsedOrdering,
  parseOrderingField,
  type QueryState,
} from "./types.ts";
import { Field } from "../fields/field.ts";
import { ForeignKey, ManyToManyField } from "../fields/relations.ts";
import { CompositePrimaryKey } from "../fields/composite_pk.ts";
import { FileField } from "../fields/types.ts";

export type { Model } from "../models/model.ts";
export type { DatabaseBackend } from "../backends/backend.ts";
export { Q } from "./q.ts";
export type { ResolvedQ } from "./q.ts";
export type {
  Aggregation,
  Aggregations,
  Annotations,
  CompiledQuery,
  FilterConditions,
  LookupType,
  OrderByField,
  ParsedFilter,
  ParsedOrdering,
  QueryOperation,
  QueryState,
} from "./types.ts";

// ============================================================================
// QuerySet Class
// ============================================================================

/**
 * QuerySet - Lazy database query builder
 *
 * QuerySets are lazy - they don't hit the database until evaluated.
 * Evaluation happens when:
 * - Iterating (for await...of)
 * - Calling terminal methods: fetch(), get(), first(), last(), count(), exists()
 * - Converting to array
 *
 * @example
 * ```ts
 * // Build a query (no database hit yet)
 * const qs = Article.objects
 *   .filter({ status: 'published' })
 *   .orderBy('-createdAt')
 *   .limit(10);
 *
 * // Execute the query
 * const articles = await qs.fetch();
 * ```
 */
export class QuerySet<T extends Model> implements AsyncIterable<T> {
  private _state: QueryState<T>;
  private _backend?: DatabaseBackend;
  private _cache: T[] | null = null;
  private _isFetched = false;
  private _isEmpty = false; // True for none() QuerySets - avoids all database queries

  /**
   * Create a queryset for a model class.
   *
   * @param model Model constructor queried by this queryset.
   * @param backend Optional backend override for query execution.
   */
  constructor(model: new () => T, backend?: DatabaseBackend) {
    this._state = createQueryState(model);
    this._backend = backend;
  }

  /**
   * Create a QuerySet from an existing state
   */
  private static _fromState<T extends Model>(
    state: QueryState<T>,
    backend?: DatabaseBackend,
    cache?: T[] | null,
    isFetched?: boolean,
    isEmpty?: boolean,
  ): QuerySet<T> {
    const qs = new QuerySet<T>(state.model, backend);
    qs._state = state;
    if (cache !== undefined) {
      qs._cache = cache;
    }
    if (isFetched !== undefined) {
      qs._isFetched = isFetched;
    }
    if (isEmpty !== undefined) {
      qs._isEmpty = isEmpty;
    }
    return qs;
  }

  /**
   * Clone this QuerySet with a modified state
   *
   * Clones intentionally do NOT inherit `_isFetched` or `_cache` from the
   * parent. Propagating those flags caused a subtle bug: clones created by
   * chaining methods (e.g. `limit()`, `selectRelated()`) would appear already
   * fetched, so a subsequent `fetch()` call would hit the early-return path
   * and never call `_loadRelatedObjects`, silently dropping `selectRelated`.
   *
   * The only place that deliberately preserves cache state is `filter()` when
   * applied to an already-fetched QuerySet — that path uses `_fromState`
   * directly with explicit cache/isFetched arguments.
   */
  private _clone(modifier?: (state: QueryState<T>) => void): QuerySet<T> {
    const newState = cloneQueryState(this._state);
    if (modifier) {
      modifier(newState);
    }
    // Do NOT propagate _isFetched / _cache — clones always start unfetched.
    // isEmpty is preserved because none() QuerySets must stay empty through
    // all chaining (no database query should ever run on them).
    return QuerySet._fromState(
      newState,
      this._backend,
      undefined,
      undefined,
      this._isEmpty,
    );
  }

  /**
   * Check if this QuerySet has been fetched (data loaded into memory)
   */
  isFetched(): boolean {
    return this._isFetched;
  }

  /**
   * Get the query state (for backend use)
   */
  get state(): QueryState<T> {
    return this._state;
  }

  /**
   * Get the model class
   */
  get model(): new () => T {
    return this._state.model;
  }

  /**
   * Get the backend
   */
  get backend(): DatabaseBackend | undefined {
    return this._backend;
  }

  // ============================================================================
  // Filter Methods
  // ============================================================================

  /**
   * Return an empty QuerySet that will never return any objects
   *
   * Useful for:
   * - Returning an empty result from a method that normally returns a QuerySet
   * - Providing a base case for union operations
   * - Avoiding database queries when you know the result will be empty
   *
   * @example
   * ```ts
   * // Return empty result for unauthenticated users
   * function getTasks(user: User | null): QuerySet<TaskModel> {
   *   if (!user) {
   *     return TaskModel.objects.none();
   *   }
   *   return TaskModel.objects.filter({ owner: user.id });
   * }
   *
   * // Empty QuerySet behavior
   * const empty = TaskModel.objects.none();
   * await empty.fetch();  // Returns QuerySet with empty array
   * await empty.count();  // Returns 0
   * await empty.first();  // Returns null
   * empty.length();       // Returns 0
   * ```
   */
  none(): QuerySet<T> {
    // Create a new QuerySet that is already "fetched" with an empty cache
    // This avoids any database queries
    return QuerySet._fromState(
      cloneQueryState(this._state),
      this._backend,
      [], // Empty cache
      true, // Mark as fetched
      true, // Mark as empty - prevents all database queries
    );
  }

  /**
   * Filter the QuerySet by the given conditions
   *
   * If the QuerySet has been fetched, filtering is done in-memory.
   * Otherwise, filters are added to the query state for database execution.
   *
   * @example
   * ```ts
   * // Database filtering (before fetch)
   * qs.filter({ name: 'John' })
   * qs.filter({ age__gte: 18 })
   *
   * // In-memory filtering (after fetch)
   * const fetched = await qs.fetch();
   * const filtered = fetched.filter({ status: 'active' }); // No DB call
   * ```
   */
  filter(conditions: FilterConditions<T> | Q<T>): QuerySet<T> {
    const { filters, qFilters } = this._resolveConditions(conditions);

    // If we have fetched data, apply in-memory filtering
    if (this._isFetched && this._cache !== null) {
      const filteredCache = this._applyInMemoryFilters(
        this._cache,
        filters,
        qFilters,
      );
      return QuerySet._fromState(
        cloneQueryState(this._state),
        this._backend,
        filteredCache,
        true,
        this._isEmpty,
      );
    }

    // Otherwise, add to query state for database execution
    return this._clone((state) => {
      state.filters.push(...filters);
      if (qFilters.length > 0) {
        state.qFilters = [...(state.qFilters ?? []), ...qFilters];
      }
    });
  }

  /**
   * Exclude objects matching the given conditions
   *
   * Multi-field plain objects follow Django / De Morgan semantics:
   * `exclude({ a: 1, b: 2 })` excludes rows where `a = 1 AND b = 2`,
   * which is equivalent to `NOT (a = 1 AND b = 2)`.
   *
   * @example
   * ```ts
   * qs.exclude({ status: 'draft' })
   * qs.exclude({ status: 'draft', views__lt: 10 })
   * qs.exclude(new Q({ status: 'draft' }).or(new Q({ status: 'archived' })))
   * ```
   */
  exclude(conditions: FilterConditions<T> | Q<T>): QuerySet<T> {
    const qObj = conditions instanceof Q
      ? conditions.not()
      : new Q<T>(conditions).not();
    return this.filter(qObj);
  }

  /**
   * Resolve filter conditions (plain object or Q tree) into flat AND filters
   * and/or compound ResolvedQ trees with ForeignKey column translation and
   * composite primary key expansion applied.
   */
  private _resolveConditions(
    conditions: FilterConditions<T> | Q<T>,
  ): { filters: ParsedFilter[]; qFilters: ResolvedQ[] } {
    if (conditions instanceof Q) {
      if (conditions.isEmpty) {
        return { filters: [], qFilters: [] };
      }

      const rawResolved = conditions.resolve();
      const resolved = this._expandResolvedQ(rawResolved);

      // Simple leaf node without children can be flattened into state.filters
      // unless it's a negated multi-condition group (which requires NOT (a AND b)).
      if (resolved.children.length === 0) {
        if (resolved.conditions.length === 0) {
          return { filters: [], qFilters: [] };
        }
        if (!resolved.negated) {
          return { filters: resolved.conditions, qFilters: [] };
        }
        if (resolved.conditions.length === 1) {
          return {
            filters: [{ ...resolved.conditions[0], negated: true }],
            qFilters: [],
          };
        }
        // Negated multi-condition group: keep as ResolvedQ so NOT (a AND b) is preserved
        return { filters: [], qFilters: [resolved] };
      }

      return { filters: [], qFilters: [resolved] };
    }

    const filters: ParsedFilter[] = [];
    const qFilters: ResolvedQ[] = [];

    for (const [key, value] of Object.entries(conditions)) {
      const parsed = this._parseRawConditionKey(key, value);
      const expanded = this._expandFilter(parsed);
      filters.push(...expanded.filters);
      if (expanded.qNode) {
        qFilters.push(expanded.qNode);
      }
    }

    return { filters, qFilters };
  }

  /**
   * Parse a condition key into raw field name and lookup (before column/PK translation)
   */
  private _parseRawConditionKey(key: string, value: unknown): ParsedFilter {
    const parts = key.split("__");
    let field: string;
    let lookup: LookupType = "exact";

    if (parts.length === 1) {
      field = parts[0];
    } else {
      const possibleLookup = parts[parts.length - 1] as LookupType;
      if (this._isValidLookup(possibleLookup)) {
        lookup = possibleLookup;
        field = parts.slice(0, -1).join("__");
      } else {
        field = key;
        lookup = "exact";
      }
    }

    return {
      field,
      lookup,
      value,
      negated: false,
    };
  }

  /**
   * Unwrap a Model instance to its referenced FK value when a ForeignKey
   * filter or composite PK tuple component is supplied as a Model instance.
   */
  private _unwrapFieldValue(field: unknown, value: unknown): unknown {
    if (
      field instanceof ForeignKey &&
      value !== null &&
      typeof value === "object" &&
      typeof (value as { getFields?: unknown }).getFields === "function"
    ) {
      const inst = value as Record<string, unknown>;
      const target = inst[field.toField];
      if (target && typeof (target as { get?: unknown }).get === "function") {
        return (target as { get: () => unknown }).get();
      }
      if ("pk" in inst) {
        return inst.pk;
      }
    }
    return value;
  }

  /**
   * Expand a single parsed filter, translating `pk` (including composite
   * primary keys) and ForeignKey field names to column filters / Q trees.
   */
  private _expandFilter(
    parsed: ParsedFilter,
  ): { filters: ParsedFilter[]; qNode?: ResolvedQ } {
    let sample: T | null = null;
    try {
      sample = new this._state.model();
    } catch {
      sample = null;
    }

    if (sample) {
      const pkField = sample.getPrimaryKeyField();
      const isCompositeTarget = pkField instanceof CompositePrimaryKey &&
        (parsed.field === "pk" || parsed.field === pkField.name);

      if (isCompositeTarget) {
        const pkFields = sample.getPrimaryKeyFields();
        const modelName = this._state.model.name;

        if (parsed.lookup === "exact") {
          if (
            !Array.isArray(parsed.value) ||
            parsed.value.length !== pkFields.length
          ) {
            throw new Error(
              `Composite primary key lookup on '${modelName}' requires an array of ${pkFields.length} values (${
                pkField.fields.join(", ")
              }).`,
            );
          }

          const componentFilters: ParsedFilter[] = pkFields.map((f, i) => ({
            field: f.getColumnName(),
            lookup: "exact" as const,
            value: this._unwrapFieldValue(
              f,
              (parsed.value as unknown[])[i],
            ),
            negated: false,
          }));

          if (parsed.negated) {
            return {
              filters: [],
              qNode: {
                conditions: componentFilters,
                connector: "AND",
                negated: true,
                children: [],
              },
            };
          }
          return { filters: componentFilters };
        }

        if (parsed.lookup === "in") {
          if (!Array.isArray(parsed.value)) {
            throw new Error(
              `Composite primary key 'in' lookup on '${modelName}' requires an array of ${pkFields.length}-element tuples.`,
            );
          }
          const tuples = parsed.value as unknown[];
          for (const tuple of tuples) {
            if (!Array.isArray(tuple) || tuple.length !== pkFields.length) {
              throw new Error(
                `Each tuple in '${modelName}' pk__in lookup must be an array of ${pkFields.length} values (${
                  pkField.fields.join(", ")
                }).`,
              );
            }
          }
          if (tuples.length === 0) {
            return {
              filters: [
                {
                  field: pkFields[0].getColumnName(),
                  lookup: "in",
                  value: [],
                  negated: parsed.negated,
                },
              ],
            };
          }

          return {
            filters: [],
            qNode: {
              conditions: [],
              connector: "OR",
              negated: parsed.negated,
              children: tuples.map((tuple) => ({
                conditions: pkFields.map((f, i) => ({
                  field: f.getColumnName(),
                  lookup: "exact" as const,
                  value: this._unwrapFieldValue(f, (tuple as unknown[])[i]),
                  negated: false,
                })),
                connector: "AND" as const,
                negated: false,
                children: [],
              })),
            },
          };
        }

        throw new Error(
          `Unsupported lookup '${parsed.lookup}' for CompositePrimaryKey on '${modelName}'. Supported lookups are 'exact' and 'in'.`,
        );
      }

      // Single-PK `pk` alias
      if (parsed.field === "pk" && pkField !== null) {
        return {
          filters: [
            {
              ...parsed,
              field: pkField.getColumnName(),
              value: parsed.lookup === "exact"
                ? this._unwrapFieldValue(pkField, parsed.value)
                : parsed.value,
            },
          ],
        };
      }

      // Regular field (including ForeignKey column name translation)
      const fields = sample.getFields();
      const targetField = fields[parsed.field];
      if (targetField instanceof ForeignKey) {
        return {
          filters: [
            {
              ...parsed,
              field: targetField.getColumnName(),
              value: parsed.lookup === "exact"
                ? this._unwrapFieldValue(targetField, parsed.value)
                : parsed.value,
            },
          ],
        };
      }
    }

    return {
      filters: [
        {
          ...parsed,
          field: this._getColumnNameForField(parsed.field),
        },
      ],
    };
  }

  /**
   * Recursively expand a ResolvedQ tree so composite `pk` lookups and
   * ForeignKey column translations apply at every node level.
   */
  private _expandResolvedQ(node: ResolvedQ): ResolvedQ {
    const newConditions: ParsedFilter[] = [];
    const extraAndChildren: ResolvedQ[] = [];

    for (const cond of node.conditions) {
      const expanded = this._expandFilter(cond);
      newConditions.push(...expanded.filters);
      if (expanded.qNode) {
        extraAndChildren.push(expanded.qNode);
      }
    }

    const expandedChildren = node.children.map((child) =>
      this._expandResolvedQ(child)
    );

    if (extraAndChildren.length === 0) {
      return {
        conditions: newConditions,
        connector: node.connector,
        negated: node.negated,
        children: expandedChildren,
      };
    }

    if (node.connector === "AND" || expandedChildren.length === 0) {
      return {
        conditions: newConditions,
        connector: "AND",
        negated: node.negated,
        children: [...extraAndChildren, ...expandedChildren],
      };
    }

    return {
      conditions: [],
      connector: node.connector,
      negated: node.negated,
      children: [
        {
          conditions: newConditions,
          connector: "AND",
          negated: false,
          children: extraAndChildren,
        },
        ...expandedChildren,
      ],
    };
  }

  /**
   * Get the column name for a field (handles ForeignKey and custom `dbColumn`
   * translation for all concrete column-backed fields).
   */
  private _getColumnNameForField(fieldName: string): string {
    try {
      const instance = new this._state.model();
      const fields = instance.getFields();
      const field = fields[fieldName];

      if (field && field.contributesToColumns()) {
        return field.getColumnName();
      }

      return fieldName;
    } catch {
      // If we can't instantiate the model, just return the field name
      return fieldName;
    }
  }

  /**
   * Apply filters (flat AND filters + compound Q trees) to an in-memory array
   * of model instances
   */
  private _applyInMemoryFilters(
    items: T[],
    filters: ParsedFilter[],
    qFilters: ResolvedQ[] = [],
  ): T[] {
    return items.filter((item) => {
      for (const filter of filters) {
        const matches = this._matchesFilter(item, filter);
        if (filter.negated ? matches : !matches) {
          return false;
        }
      }
      for (const qNode of qFilters) {
        if (!this._matchesResolvedQ(item, qNode)) {
          return false;
        }
      }
      return true;
    });
  }

  /**
   * Recursively evaluate a ResolvedQ expression tree against an in-memory instance
   */
  private _matchesResolvedQ(item: T, node: ResolvedQ): boolean {
    const results: boolean[] = [];

    if (node.conditions.length > 0) {
      let ownMatches = true;
      for (const filter of node.conditions) {
        const matches = this._matchesFilter(item, filter);
        if (filter.negated ? matches : !matches) {
          ownMatches = false;
          break;
        }
      }
      results.push(ownMatches);
    }

    for (const child of node.children) {
      if (child.conditions.length === 0 && child.children.length === 0) {
        continue;
      }
      results.push(this._matchesResolvedQ(item, child));
    }

    if (results.length === 0) {
      return true;
    }

    const matched = node.connector === "OR"
      ? results.some(Boolean)
      : results.every(Boolean);

    return node.negated ? !matched : matched;
  }

  /**
   * Check if a model instance matches a single filter
   */
  private _matchesFilter(item: T, filter: ParsedFilter): boolean {
    const fieldValue = this._getFieldValue(item, filter.field);
    const filterValue = isFExpression(filter.value)
      ? evaluateExpression(
        filter.value,
        (fName) => this._getFieldValue(item, fName),
      )
      : filter.value;

    switch (filter.lookup) {
      case "exact":
        return fieldValue === filterValue;
      case "iexact":
        return String(fieldValue).toLowerCase() ===
          String(filterValue).toLowerCase();
      case "contains":
        return String(fieldValue).includes(String(filterValue));
      case "icontains":
        return String(fieldValue).toLowerCase().includes(
          String(filterValue).toLowerCase(),
        );
      case "startswith":
        return String(fieldValue).startsWith(String(filterValue));
      case "istartswith":
        return String(fieldValue).toLowerCase().startsWith(
          String(filterValue).toLowerCase(),
        );
      case "endswith":
        return String(fieldValue).endsWith(String(filterValue));
      case "iendswith":
        return String(fieldValue).toLowerCase().endsWith(
          String(filterValue).toLowerCase(),
        );
      case "gt":
        return fieldValue !== null && fieldValue !== undefined &&
          filterValue !== null && filterValue !== undefined &&
          (fieldValue as number) > (filterValue as number);
      case "gte":
        return fieldValue !== null && fieldValue !== undefined &&
          filterValue !== null && filterValue !== undefined &&
          (fieldValue as number) >= (filterValue as number);
      case "lt":
        return fieldValue !== null && fieldValue !== undefined &&
          filterValue !== null && filterValue !== undefined &&
          (fieldValue as number) < (filterValue as number);
      case "lte":
        return fieldValue !== null && fieldValue !== undefined &&
          filterValue !== null && filterValue !== undefined &&
          (fieldValue as number) <= (filterValue as number);
      case "in":
        return Array.isArray(filterValue) && filterValue.includes(fieldValue);
      case "isnull":
        return filterValue ? fieldValue === null : fieldValue !== null;
      case "regex":
        return new RegExp(String(filterValue)).test(String(fieldValue));
      case "iregex":
        return new RegExp(String(filterValue), "i").test(String(fieldValue));
      case "range":
        if (Array.isArray(filterValue) && filterValue.length === 2) {
          return fieldValue !== null && fieldValue !== undefined &&
            (fieldValue as number) >= filterValue[0] &&
            (fieldValue as number) <= filterValue[1];
        }
        return false;
      default:
        // Unknown lookup - default to exact match
        return fieldValue === filterValue;
    }
  }

  /**
   * Get the value of a field from a model instance
   * Supports nested field access (e.g., "author__name")
   *
   * Handles both the field name form ("author", "periodKey") and the column
   * name form ("author_id", "period_key") so that in-memory filtering after
   * `.fetch()` works correctly for ForeignKey fields and regular fields with
   * custom `dbColumn` names regardless of which form was stored in the filter.
   */
  private _getFieldValue(item: T, fieldPath: string): unknown {
    const parts = fieldPath.split("__");
    // deno-lint-ignore no-explicit-any
    let current: any = item;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return null;
      }

      // Check if it's a Field instance by its property name
      if (current[part] && typeof current[part].get === "function") {
        current = current[part].get();
      } else if (current[part] !== undefined) {
        current = current[part];
      } else {
        // `part` was not found directly — it may be the column name of a FK
        // (e.g. "author_id") or a regular Field with a custom `dbColumn`
        // (e.g. "period_key"). Walk the object's fields looking for a concrete
        // column field whose getColumnName() matches `part`.
        let resolved = false;
        if (typeof current === "object") {
          const fieldValues = typeof current.getFields === "function"
            ? Object.values(current.getFields() as Record<string, unknown>)
            : Object.values(current as Record<string, unknown>);
          for (const fieldObj of fieldValues) {
            if (
              fieldObj instanceof ForeignKey &&
              fieldObj.getColumnName() === part
            ) {
              current = fieldObj.id;
              resolved = true;
              break;
            }
            if (
              fieldObj instanceof Field &&
              fieldObj.contributesToColumns() &&
              fieldObj.getColumnName() === part
            ) {
              current = fieldObj.get();
              resolved = true;
              break;
            }
          }
        }
        if (!resolved) {
          current = undefined;
        }
      }
    }

    return current;
  }

  /**
   * Check if a string is a valid lookup type
   */
  private _isValidLookup(lookup: string): lookup is LookupType {
    const validLookups: LookupType[] = [
      "exact",
      "iexact",
      "contains",
      "icontains",
      "startswith",
      "istartswith",
      "endswith",
      "iendswith",
      "in",
      "gt",
      "gte",
      "lt",
      "lte",
      "range",
      "isnull",
      "regex",
      "iregex",
      "date",
      "year",
      "month",
      "day",
      "week",
      "weekday",
    ];
    return validLookups.includes(lookup as LookupType);
  }

  // ============================================================================
  // Ordering Methods
  // ============================================================================

  /**
   * Order the QuerySet by the given fields
   *
   * @example
   * ```ts
   * qs.orderBy('name')           // ascending
   * qs.orderBy('-createdAt')     // descending
   * qs.orderBy('-createdAt', 'name')  // multiple fields
   * ```
   */
  orderBy(...fields: OrderByField<T>[]): QuerySet<T> {
    return this._clone((state) => {
      state.ordering = fields.flatMap((field) => this._parseOrdering(field));
      state.reversed = false;
    });
  }

  /**
   * Parse an ordering field string (expands `pk` / `-pk` and virtual composite
   * PK field names, and translates concrete fields to their configured column
   * names).
   */
  private _parseOrdering(field: string): ParsedOrdering[] {
    return parseOrderingField(this._state.model, field);
  }

  /**
   * Reverse the ordering of the QuerySet
   */
  reverse(): QuerySet<T> {
    if (this._isFetched && this._cache !== null) {
      const newState = cloneQueryState(this._state);
      newState.reversed = !newState.reversed;
      return QuerySet._fromState(
        newState,
        this._backend,
        [...this._cache].reverse(),
        true,
        this._isEmpty,
      );
    }

    return this._clone((state) => {
      // Only toggle `reversed`; query builders / backends apply the flip once.
      state.reversed = !state.reversed;
    });
  }

  // ============================================================================
  // Limiting Methods
  // ============================================================================

  /**
   * Limit the number of results
   */
  limit(count: number): QuerySet<T> {
    if (this._isFetched && this._cache !== null) {
      const newState = cloneQueryState(this._state);
      newState.limit = count;
      return QuerySet._fromState(
        newState,
        this._backend,
        this._cache.slice(0, count),
        true,
        this._isEmpty,
      );
    }

    return this._clone((state) => {
      state.limit = count;
    });
  }

  /**
   * Skip the first N results
   */
  offset(count: number): QuerySet<T> {
    if (this._isFetched && this._cache !== null) {
      const newState = cloneQueryState(this._state);
      newState.offset = count;
      return QuerySet._fromState(
        newState,
        this._backend,
        this._cache.slice(count),
        true,
        this._isEmpty,
      );
    }

    return this._clone((state) => {
      state.offset = count;
    });
  }

  /**
   * Python-style slicing
   *
   * @example
   * ```ts
   * qs.slice(10, 20)  // skip 10, take 10
   * qs.slice(5)       // skip 5, take all remaining
   * ```
   */
  slice(start: number, end?: number): QuerySet<T> {
    if (this._isFetched && this._cache !== null) {
      const newState = cloneQueryState(this._state);
      newState.offset = start;
      if (end !== undefined) {
        newState.limit = end - start;
      }
      return QuerySet._fromState(
        newState,
        this._backend,
        this._cache.slice(start, end),
        true,
        this._isEmpty,
      );
    }

    return this._clone((state) => {
      state.offset = start;
      if (end !== undefined) {
        state.limit = end - start;
      }
    });
  }

  // ============================================================================
  // Field Selection Methods
  // ============================================================================

  /**
   * Only load the specified fields
   */
  only(...fields: (keyof T | string)[]): QuerySet<T> {
    return this._clone((state) => {
      state.selectFields = fields as string[];
    });
  }

  /**
   * Defer loading of the specified fields
   */
  defer(...fields: (keyof T | string)[]): QuerySet<T> {
    return this._clone((state) => {
      state.deferFields = fields as string[];
    });
  }

  /**
   * Return only distinct results
   *
   * @example
   * ```ts
   * qs.distinct()              // all fields
   * qs.distinct('category')    // distinct on specific field
   * ```
   */
  distinct(...fields: (keyof T | string)[]): QuerySet<T> {
    return this._clone((state) => {
      state.distinctFields = fields.length > 0 ? (fields as string[]) : ["*"];
    });
  }

  // ============================================================================
  // Related Object Methods
  // ============================================================================

  /**
   * Eagerly load related objects (JOIN)
   *
   * Use for ForeignKey relationships where you want to load
   * the related object in the same query.
   *
   * @example
   * ```ts
   * Article.objects.selectRelated('author', 'category')
   * ```
   */
  selectRelated(...relations: string[]): QuerySet<T> {
    return this._clone((state) => {
      state.selectRelated.push(...relations);
    });
  }

  /**
   * Prefetch related objects (separate queries)
   *
   * Use for ManyToMany or reverse ForeignKey relationships.
   *
   * @example
   * ```ts
   * Article.objects.prefetchRelated('tags', 'comments')
   * ```
   */
  prefetchRelated(...relations: string[]): QuerySet<T> {
    return this._clone((state) => {
      state.prefetchRelated.push(...relations);
    });
  }

  // ============================================================================
  // Aggregation Methods
  // ============================================================================

  /**
   * Add computed annotations to each result
   *
   * @example
   * ```ts
   * Article.objects.annotate({
   *   commentCount: Count('comments'),
   *   avgRating: Avg('ratings__value'),
   * })
   * ```
   */
  annotate(annotations: Annotations): QuerySet<T> {
    return this._clone((state) => {
      state.annotations = { ...state.annotations, ...annotations };
    });
  }

  /**
   * Return aggregate values
   *
   * @example
   * ```ts
   * const stats = await Article.objects.aggregate({
   *   total: Count('*'),
   *   avgViews: Avg('views'),
   * });
   * // { total: 100, avgViews: 1500 }
   * ```
   */
  async aggregate(aggregations: Aggregations): Promise<Record<string, number>> {
    const backend = this._getBackend();
    return backend.aggregate(this._state, aggregations);
  }

  /**
   * Return the count of objects from the database
   *
   * Always executes a count query against the database to get the current count.
   * Use length() for the in-memory count of already fetched objects.
   *
   * For none() QuerySets, returns 0 without hitting the database.
   */
  async count(): Promise<number> {
    // Empty QuerySet (from none()) - no database query needed
    if (this._isEmpty) {
      return 0;
    }
    const backend = this._getBackend();
    return backend.count(this._state);
  }

  // ============================================================================
  // Values Methods
  // ============================================================================

  /**
   * Return plain objects instead of model instances
   *
   * @example
   * ```ts
   * const values = await Article.objects.values('id', 'title').fetch();
   * // [{ id: 1, title: 'Hello' }, { id: 2, title: 'World' }]
   * ```
   */
  values<K extends keyof T>(...fields: K[]): ValuesQuerySet<Pick<T, K>> {
    return new ValuesQuerySet<Pick<T, K>>(
      this._state as unknown as QueryState<Model>,
      this._backend,
      fields as string[],
    );
  }

  /**
   * Return arrays of values instead of model instances
   *
   * @example
   * ```ts
   * const values = await Article.objects.valuesList('id', 'title').fetch();
   * // [[1, 'Hello'], [2, 'World']]
   * ```
   */
  valuesList<K extends keyof T>(...fields: K[]): ValuesListQuerySet<T[K]> {
    return new ValuesListQuerySet<T[K]>(
      this._state as unknown as QueryState<Model>,
      this._backend,
      fields as string[],
    );
  }

  // ============================================================================
  // Terminal Methods (execute the query)
  // ============================================================================

  /**
   * Execute the query and return this QuerySet with loaded data
   *
   * After fetch(), the QuerySet contains data in memory. Subsequent
   * filter() calls will apply in-memory filtering instead of hitting
   * the database.
   *
   * @example
   * ```ts
   * // Fetch from database
   * const projects = await Project.objects
   *   .filter({ organisation: myOrg })
   *   .fetch();
   *
   * // Further filtering is done in-memory (no DB call)
   * const published = projects.filter({ isPublished: true });
   *
   * // Get the array when needed
   * const arr = published.array();
   * ```
   */
  async fetch(): Promise<this> {
    // none() QuerySets must always return empty — never hit the database.
    if (this._isEmpty) {
      this._cache = [];
      this._isFetched = true;
      return this;
    }

    if (this._isFetched && this._cache !== null) {
      // Even in the cache fast-path, selectRelated & prefetchRelated must be ensured.
      if (this._state.selectRelated.length > 0) {
        await this._loadRelatedObjects(this._cache);
      }
      if (this._state.prefetchRelated.length > 0) {
        await this._prefetchRelatedObjects(this._cache);
      }
      return this;
    }

    const backend = this._getBackend();
    const results = await backend.execute<T>(this._state);

    // Hydrate results into model instances (including SQL JOIN selectRelated
    // rows and annotation aliases when provided by the backend)
    const instances = results.map((data) => {
      return this._hydrate(data);
    });

    // Handle selectRelated (no-op for FKs already hydrated from SQL JOINs;
    // falls back to batched IN queries on NoSQL / REST backends)
    if (this._state.selectRelated.length > 0) {
      await this._loadRelatedObjects(instances);
    }

    // Handle prefetchRelated (batched separate queries for reverse FK, M2M, FK)
    if (this._state.prefetchRelated.length > 0) {
      await this._prefetchRelatedObjects(instances);
    }

    this._cache = instances;
    this._isFetched = true;
    return this;
  }

  /**
   * Load related objects for selectRelated fields
   *
   * Supports nested relations using Django's double-underscore syntax:
   * - `selectRelated("organisation")` - loads the organisation FK
   * - `selectRelated("projectRole__project")` - loads projectRole, then project on each projectRole
   * - `selectRelated("a__b__c")` - loads a, then b on each a, then c on each b
   */
  private async _loadRelatedObjects(instances: T[]): Promise<void> {
    const backend = this._getBackend();

    for (const relation of this._state.selectRelated) {
      // Parse nested relations (e.g., "projectRole__project" -> ["projectRole", "project"])
      const parts = relation.split("__");
      await this._loadRelatedObjectsRecursive(instances, parts, backend);
    }
  }

  /**
   * Recursively load related objects for nested relations.
   *
   * Skips database fetches for any ForeignKey fields already hydrated via SQL
   * JOINs in `_hydrate()`, while still traversing into nested relation parts.
   */
  private async _loadRelatedObjectsRecursive(
    instances: Model[],
    relationParts: string[],
    backend: DatabaseBackend,
  ): Promise<void> {
    if (relationParts.length === 0 || instances.length === 0) {
      return;
    }

    const [currentRelation, ...remainingParts] = relationParts;

    // Collect already-loaded instances (from SQL JOIN) and unloaded FK IDs
    const ids = new Set<unknown>();
    const unloadedFields = new Map<Model, ForeignKey<Model>>();
    const allRelatedInstances: Model[] = [];

    for (const instance of instances) {
      // deno-lint-ignore no-explicit-any
      const field = (instance as any)[currentRelation];
      if (field instanceof ForeignKey) {
        if (field.isLoaded()) {
          const loaded = field.get();
          if (loaded) allRelatedInstances.push(loaded);
          continue;
        }
        const fkId = field.id;
        if (fkId !== null && fkId !== undefined) {
          ids.add(fkId);
          unloadedFields.set(instance, field);
        }
      }
    }

    if (ids.size > 0) {
      const firstField = unloadedFields.values().next().value;
      const relatedModelClass = firstField?.getRelatedModel();

      if (firstField && relatedModelClass) {
        const target = firstField.resolveTargetField(relatedModelClass);

        const relatedData = await backend.execute({
          model: relatedModelClass,
          filters: [
            {
              field: target.columnName,
              lookup: "in",
              value: Array.from(ids),
              negated: false,
            },
          ],
          qFilters: [],
          ordering: [],
          limit: null,
          offset: null,
          distinctFields: [],
          selectRelated: [],
          prefetchRelated: [],
          annotations: {},
          selectFields: [],
          deferFields: [],
          reversed: false,
        });

        const relatedMap = new Map<string, Model>();
        const unwrappedBackend = unwrapTransactionBackend(backend);
        for (const data of relatedData) {
          const relatedInstance = new relatedModelClass();
          // deno-lint-ignore no-explicit-any
          (relatedInstance as any)._backend = unwrappedBackend;
          // deno-lint-ignore no-explicit-any
          (relatedInstance as any).fromDB(data);
          const targetField = relatedInstance.getFields()[target.fieldName];
          const keyVal = targetField instanceof ForeignKey
            ? targetField.id
            : (targetField?.get() ?? relatedInstance.pk);
          if (keyVal !== null && keyVal !== undefined) {
            relatedMap.set(String(keyVal), relatedInstance);
            allRelatedInstances.push(relatedInstance);
          }
        }

        for (const [_instance, field] of unloadedFields) {
          const fkId = field.id;
          if (fkId !== null && fkId !== undefined) {
            const relatedInstance = relatedMap.get(String(fkId));
            if (relatedInstance) {
              // deno-lint-ignore no-explicit-any
              field.setRelatedInstance(relatedInstance as any);
            }
          }
        }
      }
    }

    if (remainingParts.length > 0 && allRelatedInstances.length > 0) {
      await this._loadRelatedObjectsRecursive(
        allRelatedInstances,
        remainingParts,
        backend,
      );
    }
  }

  /**
   * Prefetch related objects in batched separate queries for `prefetchRelated()`.
   *
   * Supports:
   * - Reverse `ForeignKey` relations (`relatedName`)
   * - Forward and reverse `ManyToManyField` relations
   * - Forward `ForeignKey` / `OneToOneField` relations
   * - Nested relation paths (`"posts__comments"`, `"author__books"`)
   */
  private async _prefetchRelatedObjects(instances: T[]): Promise<void> {
    if (instances.length === 0) return;
    const backend = this._getBackend();

    for (const relation of this._state.prefetchRelated) {
      const parts = relation.split("__");
      await this._prefetchRelatedRecursive(instances, parts, backend);
    }
  }

  private async _prefetchRelatedRecursive(
    instances: Model[],
    relationParts: string[],
    backend: DatabaseBackend,
  ): Promise<void> {
    if (relationParts.length === 0 || instances.length === 0) return;

    const [currentRelation, ...remainingParts] = relationParts;
    const sample = instances[0];
    const sourceModelClass = sample.constructor as typeof Model;
    const sourceFields = sample.getFields();
    const field = sourceFields[currentRelation];

    // 1. Forward ForeignKey / OneToOneField
    if (field instanceof ForeignKey) {
      await this._loadRelatedObjectsRecursive(
        instances,
        relationParts,
        backend,
      );
      return;
    }

    // 2. Forward ManyToManyField
    if (field instanceof ManyToManyField) {
      const throughInfo = field.getThroughInfo(
        sourceModelClass,
        currentRelation,
      );
      if (!throughInfo) return;

      const sourcePks = instances
        .map((i) => i.pk)
        .filter((pk) => pk !== null && pk !== undefined);
      if (sourcePks.length === 0) return;

      // Batch 1: query junction table for all source PKs
      const junctionRows = await backend.execute({
        model: throughInfo.throughModel,
        filters: [
          {
            field: throughInfo.sourceColumn,
            lookup: "in",
            value: sourcePks,
            negated: false,
          },
        ],
        qFilters: [],
        ordering: [],
        selectFields: [],
        deferFields: [],
        selectRelated: [],
        prefetchRelated: [],
        annotations: {},
        distinctFields: [],
        limit: null,
        offset: null,
        reversed: false,
      });

      const targetIdsSet = new Set<unknown>();
      const sourceToTargetIds = new Map<string, string[]>();
      for (const row of junctionRows) {
        const sId = row[throughInfo.sourceColumn] ??
          row[throughInfo.sourceFieldName];
        const tId = row[throughInfo.targetColumn] ??
          row[throughInfo.targetFieldName];
        if (
          sId !== null && sId !== undefined && tId !== null && tId !== undefined
        ) {
          targetIdsSet.add(tId);
          const key = String(sId);
          let list = sourceToTargetIds.get(key);
          if (!list) {
            list = [];
            sourceToTargetIds.set(key, list);
          }
          list.push(String(tId));
        }
      }

      const targetMap = new Map<string, Model>();
      const allTargetInstances: Model[] = [];

      if (targetIdsSet.size > 0) {
        const targetSample = new throughInfo.relatedModel();
        const targetPkCol = targetSample.getPrimaryKeyField()
          ?.getColumnName() ?? "id";

        // Batch 2: query target table for all referenced target PKs
        const targetRows = await backend.execute({
          model: throughInfo.relatedModel,
          filters: [
            {
              field: targetPkCol,
              lookup: "in",
              value: Array.from(targetIdsSet),
              negated: false,
            },
          ],
          qFilters: [],
          ordering: [],
          selectFields: [],
          deferFields: [],
          selectRelated: [],
          prefetchRelated: [],
          annotations: {},
          distinctFields: [],
          limit: null,
          offset: null,
          reversed: false,
        });

        const unwrappedBackend = unwrapTransactionBackend(backend);
        for (const row of targetRows) {
          const tInst = new throughInfo.relatedModel();
          // deno-lint-ignore no-explicit-any
          (tInst as any)._backend = unwrappedBackend;
          tInst.fromDB(row);
          if (tInst.pk !== null && tInst.pk !== undefined) {
            targetMap.set(String(tInst.pk), tInst);
            allTargetInstances.push(tInst);
          }
        }
      }

      for (const inst of instances) {
        const instField = inst.getFields()[currentRelation];
        if (instField instanceof ManyToManyField) {
          const mgr = instField.getManager();
          if (mgr) {
            const ids = sourceToTargetIds.get(String(inst.pk)) ?? [];
            const items = ids
              .map((id) => targetMap.get(id))
              .filter((x): x is Model => x !== undefined);
            mgr.setCachedItems(items);
          }
        }
      }

      if (remainingParts.length > 0 && allTargetInstances.length > 0) {
        await this._prefetchRelatedRecursive(
          allTargetInstances,
          remainingParts,
          backend,
        );
      }
      return;
    }

    // 3. Reverse ForeignKey relation (relatedName)
    const reverseFk = ModelRegistry.instance
      .getReverseRelations(sourceModelClass.name)
      .find((r) => r.relatedName === currentRelation);

    if (reverseFk) {
      const childModelClass = ModelRegistry.instance.get(
        reverseFk.relatedModelName,
      );
      if (!childModelClass) return;

      const childSample = new childModelClass();
      const fkField = childSample.getFields()[reverseFk.fieldName];
      const fkCol = fkField?.getColumnName() ?? `${reverseFk.fieldName}_id`;
      const target = fkField instanceof ForeignKey
        ? fkField.resolveTargetField(
          sourceModelClass as unknown as new () => Model,
        )
        : null;

      const getParentKey = (inst: Model): unknown => {
        if (target) {
          const targetField = inst.getFields()[target.fieldName];
          if (targetField instanceof ForeignKey) {
            return targetField.id;
          }
          if (targetField) {
            return targetField.get();
          }
          // deno-lint-ignore no-explicit-any
          const raw = (inst as any)[target.fieldName];
          if (raw instanceof ForeignKey) {
            return raw.id;
          }
          if (raw && typeof raw.get === "function") {
            return raw.get();
          }
          return raw;
        }
        return inst.pk;
      };

      const parentKeys = instances
        .map((i) => getParentKey(i))
        .filter((k) => k !== null && k !== undefined);
      if (parentKeys.length === 0) return;

      // Single batched query for all children belonging to all parent instances
      const childRows = await backend.execute({
        model: childModelClass,
        filters: [
          {
            field: fkCol,
            lookup: "in",
            value: parentKeys,
            negated: false,
          },
        ],
        qFilters: [],
        ordering: createQueryState(childModelClass).ordering,
        selectFields: [],
        deferFields: [],
        selectRelated: [],
        prefetchRelated: [],
        annotations: {},
        distinctFields: [],
        limit: null,
        offset: null,
        reversed: false,
      });

      const grouped = new Map<string, Model[]>();
      const allChildren: Model[] = [];

      const unwrappedBackend = unwrapTransactionBackend(backend);
      for (const row of childRows) {
        const childInst = new childModelClass();
        // deno-lint-ignore no-explicit-any
        (childInst as any)._backend = unwrappedBackend;
        childInst.fromDB(row);
        allChildren.push(childInst);

        const parentKey = row[fkCol] ?? row[reverseFk.fieldName];
        if (parentKey !== null && parentKey !== undefined) {
          const k = String(parentKey);
          let list = grouped.get(k);
          if (!list) {
            list = [];
            grouped.set(k, list);
          }
          list.push(childInst);
        }
      }

      for (const inst of instances) {
        const manager = inst.getRelatedManager(currentRelation);
        if (manager) {
          const key = getParentKey(inst);
          manager.setPrefetchedItems(
            key !== null && key !== undefined
              ? (grouped.get(String(key)) ?? [])
              : [],
          );
        }
      }

      if (remainingParts.length > 0 && allChildren.length > 0) {
        await this._prefetchRelatedRecursive(
          allChildren,
          remainingParts,
          backend,
        );
      }
      return;
    }

    // 4. Reverse ManyToMany relation (relatedName)
    const reverseM2m = ModelRegistry.instance
      .getReverseManyToMany(sourceModelClass.name)
      .find((r) => r.relatedName === currentRelation);

    if (reverseM2m) {
      const owningModelClass = ModelRegistry.instance.get(
        reverseM2m.sourceModelName,
      );
      if (!owningModelClass) return;

      const owningSample = new owningModelClass();
      const m2mField = owningSample.getFields()[reverseM2m.fieldName];
      if (!(m2mField instanceof ManyToManyField)) return;

      const throughInfo = m2mField.getThroughInfo(
        owningModelClass,
        reverseM2m.fieldName,
      );
      if (!throughInfo) return;

      const targetPks = instances
        .map((i) => i.pk)
        .filter((pk) => pk !== null && pk !== undefined);
      if (targetPks.length === 0) return;

      const junctionRows = await backend.execute({
        model: throughInfo.throughModel,
        filters: [
          {
            field: throughInfo.targetColumn,
            lookup: "in",
            value: targetPks,
            negated: false,
          },
        ],
        qFilters: [],
        ordering: [],
        selectFields: [],
        deferFields: [],
        selectRelated: [],
        prefetchRelated: [],
        annotations: {},
        distinctFields: [],
        limit: null,
        offset: null,
        reversed: false,
      });

      const owningIdsSet = new Set<unknown>();
      const targetToOwningIds = new Map<string, string[]>();
      for (const row of junctionRows) {
        const sId = row[throughInfo.sourceColumn] ??
          row[throughInfo.sourceFieldName];
        const tId = row[throughInfo.targetColumn] ??
          row[throughInfo.targetFieldName];
        if (
          sId !== null && sId !== undefined && tId !== null && tId !== undefined
        ) {
          owningIdsSet.add(sId);
          const key = String(tId);
          let list = targetToOwningIds.get(key);
          if (!list) {
            list = [];
            targetToOwningIds.set(key, list);
          }
          list.push(String(sId));
        }
      }

      const owningMap = new Map<string, Model>();
      const allOwning: Model[] = [];

      if (owningIdsSet.size > 0) {
        const owningPkCol = owningSample.getPrimaryKeyField()
          ?.getColumnName() ?? "id";
        const owningRows = await backend.execute({
          model: owningModelClass,
          filters: [
            {
              field: owningPkCol,
              lookup: "in",
              value: Array.from(owningIdsSet),
              negated: false,
            },
          ],
          qFilters: [],
          ordering: [],
          selectFields: [],
          deferFields: [],
          selectRelated: [],
          prefetchRelated: [],
          annotations: {},
          distinctFields: [],
          limit: null,
          offset: null,
          reversed: false,
        });

        const unwrappedBackend = unwrapTransactionBackend(backend);
        for (const row of owningRows) {
          const oInst = new owningModelClass();
          // deno-lint-ignore no-explicit-any
          (oInst as any)._backend = unwrappedBackend;
          oInst.fromDB(row);
          if (oInst.pk !== null && oInst.pk !== undefined) {
            owningMap.set(String(oInst.pk), oInst);
            allOwning.push(oInst);
          }
        }
      }

      for (const inst of instances) {
        const mgr = inst.getReverseManyToManyManager(currentRelation);
        if (mgr) {
          const ids = targetToOwningIds.get(String(inst.pk)) ?? [];
          const items = ids
            .map((id) => owningMap.get(id))
            .filter((x): x is Model => x !== undefined);
          mgr.setCachedItems(items);
        }
      }

      if (remainingParts.length > 0 && allOwning.length > 0) {
        await this._prefetchRelatedRecursive(
          allOwning,
          remainingParts,
          backend,
        );
      }
    }
  }

  /**
   * Get the loaded data as an array
   *
   * If the QuerySet has not been fetched yet, returns an empty array.
   * This allows synchronous access to cached data in render methods
   * and RelatedManager access patterns.
   *
   * @example
   * ```ts
   * const projects = await Project.objects.filter({ active: true }).fetch();
   * const arr = projects.array(); // T[]
   *
   * // Also safe to call before fetch (returns empty array)
   * const unfetched = Project.objects.filter({ active: true });
   * unfetched.array(); // [] (no error)
   * ```
   */
  array(): T[] {
    return this._cache ?? [];
  }

  /**
   * Get a single object matching the conditions
   *
   * @throws DoesNotExist if no object matches
   * @throws MultipleObjectsReturned if more than one object matches
   */
  async get(conditions?: FilterConditions<T> | Q<T>): Promise<T> {
    let qs: QuerySet<T> = this;

    if (conditions) {
      qs = qs.filter(conditions);
    }

    // If already fetched, use in-memory data
    if (qs._isFetched && qs._cache !== null) {
      const results = qs._cache;
      if (results.length === 0) {
        throw new DoesNotExist(
          `${this._state.model.name} matching query does not exist.`,
        );
      }
      if (results.length > 1) {
        throw new MultipleObjectsReturned(
          `get() returned more than one ${this._state.model.name}.`,
        );
      }
      const instance = results[0];
      if (this._state.selectRelated.length > 0) {
        await this._loadRelatedObjects([instance]);
      }
      return instance;
    }

    const limitedQs = await qs.limit(2).fetch();
    const results = limitedQs.array();

    if (results.length === 0) {
      throw new DoesNotExist(
        `${this._state.model.name} matching query does not exist.`,
      );
    }

    if (results.length > 1) {
      throw new MultipleObjectsReturned(
        `get() returned more than one ${this._state.model.name}.`,
      );
    }

    return results[0];
  }

  /**
   * Get the first object, or null if empty
   */
  async first(): Promise<T | null> {
    // If already fetched, use in-memory data
    if (this._isFetched && this._cache !== null) {
      const instance = this._cache[0] ?? null;
      if (instance !== null && this._state.selectRelated.length > 0) {
        await this._loadRelatedObjects([instance]);
      }
      return instance;
    }

    const qs = this.limit(1);
    await qs.fetch();
    return qs.array()[0] ?? null;
  }

  /**
   * Get the last object, or null if empty
   */
  async last(): Promise<T | null> {
    // If already fetched, use in-memory data
    if (this._isFetched && this._cache !== null) {
      const instance = this._cache[this._cache.length - 1] ?? null;
      if (instance !== null && this._state.selectRelated.length > 0) {
        await this._loadRelatedObjects([instance]);
      }
      return instance;
    }

    const qs = this.reverse().limit(1);
    await qs.fetch();
    return qs.array()[0] ?? null;
  }

  /**
   * Check if any objects exist
   */
  async exists(): Promise<boolean> {
    // If already fetched, use in-memory data
    if (this._isFetched && this._cache !== null) {
      return this._cache.length > 0;
    }

    const count = await this.limit(1).count();
    return count > 0;
  }

  /**
   * Get the count of objects currently loaded in memory
   *
   * This is a synchronous method that returns the number of objects
   * in the QuerySet's cache. Returns 0 if the QuerySet has not been fetched.
   *
   * For database count, use count() instead.
   *
   * @example
   * ```ts
   * const qs = await Article.objects.all().fetch();
   * const loaded = qs.length();  // Synchronous, in-memory count
   *
   * const total = await Article.objects.count();  // Async, database count
   * ```
   */
  length(): number {
    if (this._isFetched && this._cache !== null) {
      return this._cache.length;
    }
    return 0;
  }

  // ============================================================================
  // Modification Methods
  // ============================================================================

  /**
   * Update all objects matching the query
   *
   * @returns Number of objects updated
   *
   * @example
   * ```ts
   * const count = await Article.objects
   *   .filter({ status: 'draft' })
   *   .update({ status: 'published' });
   * ```
   */
  async update(values: Partial<Record<string, unknown>>): Promise<number> {
    const backend = this._getBackend();
    const hasPendingBlobs = Object.values(values).some((v) =>
      v instanceof Blob
    );
    if (!hasPendingBlobs) {
      return backend.updateMany(this._state, values);
    }

    const resolvedValues: Partial<Record<string, unknown>> = { ...values };
    const sample = new this._state.model();
    const fields = sample.getFields();

    // Validate all FileField values first so invalid files never leave orphans
    for (const [key, val] of Object.entries(resolvedValues)) {
      const field = fields[key];
      if (field instanceof FileField && val instanceof Blob) {
        field.validate(val);
      }
    }

    // Upload validated File/Blob values and replace with stored paths
    for (const [key, val] of Object.entries(resolvedValues)) {
      const field = fields[key];
      if (field instanceof FileField && val instanceof Blob) {
        field.set(val);
        resolvedValues[key] = await field.uploadPendingFile(sample);
      }
    }

    return backend.updateMany(this._state, resolvedValues);
  }

  /**
   * Delete all objects matching the query
   *
   * @returns Number of objects deleted
   *
   * @example
   * ```ts
   * const count = await Article.objects
   *   .filter({ status: 'trash' })
   *   .delete();
   * ```
   */
  async delete(): Promise<number> {
    if (this._isEmpty) {
      return 0;
    }

    const backend = this._getBackend();
    if (backend.config.engine === "rest") {
      return backend.deleteMany(this._state);
    }

    // Route through Collector when incoming FKs, delete signals, or auto M2M
    // tables exist so OnDelete policies and preDelete/postDelete signals run.
    const modelName = this._state.model.name;
    const hasIncoming =
      ModelRegistry.instance.getIncomingForeignKeys(modelName).length > 0;
    const hasSignals = preDelete.hasListeners(this._state.model) ||
      postDelete.hasListeners(this._state.model);
    let hasAutoM2m = false;
    try {
      const sample = new this._state.model();
      for (const f of Object.values(sample.getFields())) {
        if (f instanceof ManyToManyField && f.autoCreated) {
          hasAutoM2m = true;
          break;
        }
      }
    } catch {
      // ignore
    }

    if (hasIncoming || hasSignals || hasAutoM2m) {
      const rows = await backend.execute<T>(this._state);
      if (rows.length === 0) return 0;
      const instances = rows.map((row) => this._hydrate(row));
      const collector = new Collector(backend);
      await collector.collect(instances);
      const result = await collector.delete();
      return result.totalDeleted;
    }

    return backend.deleteMany(this._state);
  }

  // ============================================================================
  // Bulk Persistence
  // ============================================================================

  /**
   * Result of a save() operation
   */
  // Note: SaveResult interface is defined below the class

  /**
   * Save all loaded model instances to the backend
   *
   * For each object in the QuerySet:
   * - If object exists in target backend (by PK) → update
   * - If object doesn't exist → insert
   *
   * This enables a "unit of work" pattern and cross-backend sync:
   *
   * @example Basic usage - save modified objects
   * ```ts
   * const projects = await ProjectModel.objects
   *   .filter({ status: 'draft' })
   *   .fetch();
   *
   * // Modify multiple objects
   * for (const project of projects.array()) {
   *   project.status.set('published');
   * }
   *
   * // Save all changes
   * const result = await projects.save();
   * console.log(`Updated: ${result.updated}, Inserted: ${result.inserted}`);
   * ```
   *
   * @example Cross-backend sync
   * ```ts
   * // Fetch from REST API
   * const orgs = await OrganisationModel.objects
   *   .using('rest')
   *   .filter({ current: true })
   *   .fetch();
   *
   * // Save to IndexedDB (cache remote data locally)
   * await orgs.using('indexeddb').save();
   * ```
   *
   * @param options.force - Save all objects even if not modified (default: false)
   * @returns SaveResult with counts of inserted, updated, and failed objects
   */
  async save(options?: { force?: boolean }): Promise<SaveResult> {
    if (!this._isFetched || this._cache === null) {
      throw new Error(
        "QuerySet not fetched. Call fetch() before save(). " +
          "Example: const qs = await Model.objects.filter({...}).fetch(); await qs.save();",
      );
    }

    const backend = this._getBackend();
    const instances = this._cache;

    const result: SaveResult = {
      inserted: 0,
      updated: 0,
      failed: 0,
      total: instances.length,
      errors: [],
    };

    for (const instance of instances) {
      try {
        await instance.prepareFileFields();
        const pk = instance.pk;

        if (pk !== null && pk !== undefined) {
          // Check if exists in target backend
          const exists = await backend.existsById(
            this._state.model,
            pk,
          );

          if (exists) {
            // Update existing record
            await backend.update(instance);
            result.updated++;
          } else {
            // Insert new record (preserving PK)
            await backend.insert(instance);
            result.inserted++;
          }
        } else {
          // No PK - insert as new record
          await backend.insert(instance);
          result.inserted++;
        }
      } catch (error) {
        result.failed++;
        result.errors.push({
          instance,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    }

    return result;
  }

  // ============================================================================
  // Async Iterator
  // ============================================================================

  /**
   * Async iterator for streaming results
   *
   * @example
   * ```ts
   * for await (const article of Article.objects.all()) {
   *   console.log(article.title);
   * }
   * ```
   */
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    await this.fetch();
    const results = this.array();
    for (const item of results) {
      yield item;
    }
  }

  // ============================================================================
  // Private Helpers
  // ============================================================================

  /**
   * Get the backend, throwing if not configured
   *
   * Falls back to the global backend from setup() if no local backend is configured.
   */
  private _getBackend(): DatabaseBackend {
    if (this._backend) {
      return this._backend;
    }

    // Try to use global backend from setup()
    if (isInitialized()) {
      return getBackend();
    }

    throw new Error(
      `No database backend configured for ${this._state.model.name}. ` +
        `Use .using(backend) or call setup() to configure a default backend.`,
    );
  }

  /**
   * Hydrate database data into a model instance, attaching any SQL JOIN
   * `selectRelated` instances and `annotate()` values directly onto the model.
   */
  private _hydrate(data: Record<string, unknown>): T {
    const instance = new this._state.model();
    const backend = this._backend ??
      (isInitialized() ? getBackend() : undefined);
    const unwrappedBackend = backend
      ? unwrapTransactionBackend(backend)
      : undefined;
    // Assign _backend BEFORE fromDB() so ForeignKey fields receive the backend
    // reference for lazy .fetch() calls. Unwrap any transaction proxy so
    // long-lived model instances never retain transient transaction handles.
    (instance as unknown as { _backend?: DatabaseBackend })._backend =
      unwrappedBackend;
    instance.fromDB(data);

    // Attach computed annotation values directly onto the model instance
    for (const alias of Object.keys(this._state.annotations)) {
      if (alias in data) {
        (instance as Record<string, unknown>)[alias] = data[alias];
      }
    }

    // Hydrate SQL JOIN selectRelated rows directly (zero extra queries!)
    const joinedMap = data.__selectRelated as
      | Record<string, Record<string, unknown>>
      | undefined;
    if (joinedMap) {
      // Sort paths by depth so parent relations (e.g. "post") hydrate before
      // nested child relations (e.g. "post__author").
      const sortedPaths = Object.keys(joinedMap).sort(
        (a, b) => a.split("__").length - b.split("__").length,
      );

      for (const path of sortedPaths) {
        const relData = joinedMap[path];
        if (!relData) continue;

        const parts = path.split("__");
        const leafFieldName = parts[parts.length - 1];

        // Walk to the owner instance along parent segments
        let owner: Model | null = instance;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!owner) break;
          const parentFk: unknown = (owner as Record<string, unknown>)[
            parts[i]
          ];
          if (parentFk instanceof ForeignKey && parentFk.isLoaded()) {
            owner = parentFk.get() as Model;
          } else {
            owner = null;
            break;
          }
        }
        if (!owner) continue;

        // deno-lint-ignore no-explicit-any
        const fkField = (owner as any)[leafFieldName];
        if (!(fkField instanceof ForeignKey)) continue;

        const relatedModelClass = fkField.getRelatedModel();
        if (!relatedModelClass) continue;

        // If the joined row's target column is null (LEFT JOIN miss / NULL FK), skip hydration
        const target = fkField.resolveTargetField(relatedModelClass);
        const relTargetVal = relData[target.columnName] ??
          relData[target.fieldName];
        if (relTargetVal === null || relTargetVal === undefined) {
          continue;
        }

        const relInst = new relatedModelClass();
        // deno-lint-ignore no-explicit-any
        (relInst as any)._backend = unwrappedBackend;
        // deno-lint-ignore no-explicit-any
        (relInst as any).fromDB(relData);
        // deno-lint-ignore no-explicit-any
        fkField.setRelatedInstance(relInst as any);
      }
    }

    return instance;
  }

  // ============================================================================
  // Utility Methods
  // ============================================================================

  /**
   * Create a copy of this QuerySet using a different backend
   *
   * Accepts either a backend instance or a string name (if registered via setup()).
   *
   * @example
   * ```ts
   * // With backend instance
   * const articles = await Article.objects.all().using(backend).fetch();
   *
   * // With named backend (requires setup() with databases config)
   * const cached = await Article.objects.all().using('indexeddb').fetch();
   * const fresh = await Article.objects.all().using('sync').fetch();
   * ```
   */
  using(
    backend: DatabaseBackend | string,
    options?: TransactionOperationOptions,
  ): QuerySet<T> {
    // _clone() deliberately does not propagate _isFetched/_cache (to prevent
    // the selectRelated bug), but using() is the one place where we DO want
    // to carry the cache across — the primary use-case is cross-backend sync:
    //   const qs = await Model.objects.fetch();
    //   await qs.using(otherBackend).save();
    // Without cache propagation, save() would throw "QuerySet not fetched".
    const qs = this._clone();
    // deno-lint-ignore no-explicit-any
    (qs as any)._cache = this._cache;
    // deno-lint-ignore no-explicit-any
    (qs as any)._isFetched = this._isFetched;

    let targetBackend: DatabaseBackend;
    if (typeof backend === "string") {
      const namedBackend = getBackendByName(backend);
      if (!namedBackend) {
        throw new Error(
          `Unknown database backend: '${backend}'. ` +
            `Make sure it's registered in setup({ databases: { ... } }).`,
        );
      }
      targetBackend = namedBackend;
    } else {
      targetBackend = backend;
    }

    // deno-lint-ignore no-explicit-any
    (qs as any)._backend = options?.transaction !== undefined
      ? targetBackend.withTransaction(options.transaction)
      : targetBackend;

    return qs;
  }

  /**
   * Clear the result cache and reset fetched state
   */
  clearCache(): void {
    this._cache = null;
    this._isFetched = false;
  }

  /**
   * String representation for debugging
   */
  toString(): string {
    const parts: string[] = [`QuerySet<${this._state.model.name}>`];

    if (this._state.filters.length > 0) {
      parts.push(`filters: ${this._state.filters.length}`);
    }

    if (this._state.ordering.length > 0) {
      parts.push(
        `ordering: ${
          this._state.ordering.map((o) =>
            (o.direction === "DESC" ? "-" : "") + o.field
          ).join(", ")
        }`,
      );
    }

    if (this._state.limit !== null) {
      parts.push(`limit: ${this._state.limit}`);
    }

    if (this._state.offset !== null) {
      parts.push(`offset: ${this._state.offset}`);
    }

    return parts.join(" | ");
  }
}

// ============================================================================
// SaveResult Type
// ============================================================================

/**
 * Result of a QuerySet save() operation
 */
export interface SaveResult {
  /** Number of records inserted (new records) */
  inserted: number;
  /** Number of records updated (existing records) */
  updated: number;
  /** Number of records that failed to save */
  failed: number;
  /** Total number of records processed */
  total: number;
  /** Details of any errors that occurred */
  errors: Array<{
    /** Model instance that failed to persist. */
    instance: Model;
    /** Error raised while saving the instance. */
    error: Error;
  }>;
}

// ============================================================================
// ValuesQuerySet
// ============================================================================

/**
 * QuerySet that returns plain objects instead of model instances
 */
export class ValuesQuerySet<T> implements AsyncIterable<T> {
  private _state: QueryState<Model>;
  private _backend?: DatabaseBackend;
  private _fields: string[];

  /**
   * Create a values queryset.
   *
   * @param state Source query state.
   * @param backend Backend used for execution.
   * @param fields Selected field names.
   */
  constructor(
    state: QueryState<Model>,
    backend: DatabaseBackend | undefined,
    fields: string[],
  ) {
    this._state = cloneQueryState(state);
    this._state.selectFields = fields;
    this._backend = backend;
    this._fields = fields;
  }

  /**
   * Execute the query and return results
   */
  async fetch(): Promise<T[]> {
    if (!this._backend) {
      throw new Error("No database backend configured.");
    }

    // deno-lint-ignore no-explicit-any
    const results = await this._backend.execute<any>(
      this._state,
    );

    // Return only requested fields
    return results.map((row) => {
      const obj: Record<string, unknown> = {};
      for (const field of this._fields) {
        obj[field] = row[field];
      }
      return obj as T;
    });
  }

  /** Iterate over fetched plain-object rows. */
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    const results = await this.fetch();
    for (const item of results) {
      yield item;
    }
  }
}

// ============================================================================
// ValuesListQuerySet
// ============================================================================

/**
 * QuerySet that returns arrays of values instead of model instances
 */
export class ValuesListQuerySet<T> implements AsyncIterable<T[]> {
  private _state: QueryState<Model>;
  private _backend?: DatabaseBackend;
  private _fields: string[];

  /**
   * Create a values-list queryset.
   *
   * @param state Source query state.
   * @param backend Backend used for execution.
   * @param fields Selected field names.
   */
  constructor(
    state: QueryState<Model>,
    backend: DatabaseBackend | undefined,
    fields: string[],
  ) {
    this._state = cloneQueryState(state);
    this._state.selectFields = fields;
    this._backend = backend;
    this._fields = fields;
  }

  /**
   * Execute the query and return results
   */
  async fetch(): Promise<T[][]> {
    if (!this._backend) {
      throw new Error("No database backend configured.");
    }

    // deno-lint-ignore no-explicit-any
    const results = await this._backend.execute<any>(
      this._state,
    );

    // Return arrays of values in field order
    return results.map((row) => {
      return this._fields.map((field) => row[field] as T);
    });
  }

  /**
   * If only one field, return flat array
   */
  async flat(): Promise<T[]> {
    if (this._fields.length !== 1) {
      throw new Error("flat() can only be used with a single field");
    }

    const results = await this.fetch();
    return results.map((row) => row[0]);
  }

  /** Iterate over fetched row arrays. */
  async *[Symbol.asyncIterator](): AsyncIterator<T[]> {
    const results = await this.fetch();
    for (const item of results) {
      yield item;
    }
  }
}
