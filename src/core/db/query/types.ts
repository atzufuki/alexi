/**
 * Query types and interfaces for Alexi ORM
 * @module
 */

import type { Model } from "../models/model.ts";

export type { Model } from "../models/model.ts";

// ============================================================================
// Lookup Types
// ============================================================================

/**
 * Available lookup types for filtering
 */
export type LookupType =
  | "exact" // Exact match (default)
  | "iexact" // Case-insensitive exact match
  | "contains" // Contains substring
  | "icontains" // Case-insensitive contains
  | "startswith" // Starts with
  | "istartswith" // Case-insensitive starts with
  | "endswith" // Ends with
  | "iendswith" // Case-insensitive ends with
  | "in" // Value is in list
  | "gt" // Greater than
  | "gte" // Greater than or equal
  | "lt" // Less than
  | "lte" // Less than or equal
  | "range" // Between two values [min, max]
  | "isnull" // Is null (boolean)
  | "regex" // Regular expression match
  | "iregex" // Case-insensitive regex
  | "date" // Date part of datetime
  | "year" // Year of date
  | "month" // Month of date
  | "day" // Day of date
  | "week" // Week of year
  | "weekday"; // Day of week

// ============================================================================
// Filter Conditions
// ============================================================================

/**
 * Helper type to extract field names from a model
 */
export type FieldNames<T extends Model> = {
  [K in keyof T]: T[K] extends { get: () => unknown } ? K : never;
}[keyof T];

/**
 * Filter condition key format: fieldName or fieldName__lookup
 */
export type FilterKey<T extends Model> =
  | FieldNames<T>
  | `${FieldNames<T> & string}__${LookupType}`
  | `${string}__${string}`; // For related field lookups like "author__name"

/**
 * Filter conditions object
 *
 * @example
 * ```ts
 * {
 *   name: 'John',                    // exact match
 *   name__contains: 'oh',            // contains
 *   age__gte: 18,                    // greater than or equal
 *   created_at__year: 2024,          // year lookup
 *   author__name: 'Jane',            // related field lookup
 * }
 * ```
 */
export type FilterConditions<T extends Model> = {
  [key: string]: unknown;
};

/**
 * Parsed filter condition
 */
export interface ParsedFilter {
  /** The field name (may include relation path) */
  field: string;
  /** The lookup type */
  lookup: LookupType;
  /** The value to compare against */
  value: unknown;
  /** Whether this is a negated condition */
  negated: boolean;
}

/**
 * Connector types for combining Q objects
 */
export type QConnector = "AND" | "OR";

/**
 * Resolved Q object tree for query compilation
 */
export interface ResolvedQ {
  /** Parsed filter conditions at this level (combined with AND before node negation) */
  conditions: ParsedFilter[];
  /** Connector for combining children */
  connector: QConnector;
  /** Whether this node is negated */
  negated: boolean;
  /** Child Q trees */
  children: ResolvedQ[];
}

// ============================================================================
// Ordering
// ============================================================================

/**
 * Order by field specification
 * Prefix with '-' for descending order
 *
 * @example
 * ```ts
 * 'name'       // ascending
 * '-created_at' // descending
 * ```
 */
export type OrderByField<T extends Model> = string;

/**
 * Parsed ordering specification
 */
export interface ParsedOrdering {
  /** The field name */
  field: string;
  /** Sort direction */
  direction: "ASC" | "DESC";
}

// ============================================================================
// Aggregation
// ============================================================================

/**
 * Aggregation function types
 */
export type AggregateFunction = "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";

/**
 * Aggregation definition
 */
export interface Aggregation {
  /** The aggregation function */
  func: "COUNT" | "SUM" | "AVG" | "MIN" | "MAX";
  /** The field to aggregate (use '*' for COUNT) */
  field: string;
  /** Optional alias for the result */
  alias?: string;
  /** Whether to use DISTINCT */
  distinct?: boolean;
}

/**
 * Aggregation factory functions
 */
export function Count(field: string = "*", distinct = false): Aggregation {
  return { func: "COUNT", field, distinct };
}

/**
 * Create a `SUM` aggregation descriptor.
 *
 * @param field Field name to sum.
 */
export function Sum(field: string): Aggregation {
  return { func: "SUM", field };
}

/**
 * Create an `AVG` aggregation descriptor.
 *
 * @param field Field name to average.
 */
export function Avg(field: string): Aggregation {
  return { func: "AVG", field };
}

/**
 * Create a `MIN` aggregation descriptor.
 *
 * @param field Field name to minimize.
 */
export function Min(field: string): Aggregation {
  return { func: "MIN", field };
}

/**
 * Create a `MAX` aggregation descriptor.
 *
 * @param field Field name to maximize.
 */
export function Max(field: string): Aggregation {
  return { func: "MAX", field };
}

/**
 * Aggregations object for aggregate() method
 */
export type Aggregations = Record<string, Aggregation>;

// ============================================================================
// Annotations
// ============================================================================

/**
 * Annotation definition (computed field added to query results)
 */
export type Annotations = Record<string, Aggregation>;

// ============================================================================
// Query State
// ============================================================================

/**
 * Internal query state representation
 */
export interface QueryState<T extends Model> {
  /** Model class being queried */
  model: new () => T;
  /** Flat AND filter conditions */
  filters: ParsedFilter[];
  /** Compound Q expression trees (ANDed together with `filters`) */
  qFilters?: ResolvedQ[];
  /** Ordering specifications */
  ordering: ParsedOrdering[];
  /** Fields to select (empty = all) */
  selectFields: string[];
  /** Fields to defer loading */
  deferFields: string[];
  /** Relations to eagerly load (JOIN) */
  selectRelated: string[];
  /** Relations to prefetch (separate queries) */
  prefetchRelated: string[];
  /** Annotations to add */
  annotations: Record<string, Aggregation>;
  /** DISTINCT clause fields (empty = no distinct) */
  distinctFields: string[];
  /** LIMIT value */
  limit: number | null;
  /** OFFSET value */
  offset: number | null;
  /** Whether to reverse the ordering */
  reversed: boolean;
}

/**
 * Parse an ordering field string into one or more concrete `ParsedOrdering`
 * entries, expanding `"pk"` / `"-pk"` and virtual `CompositePrimaryKey` field
 * names into constituent column names, and translating concrete model field
 * names to their configured `dbColumn` (or ForeignKey column name).
 */
export function parseOrderingField<T extends Model>(
  model: new () => T,
  field: string,
): ParsedOrdering[] {
  const direction: "ASC" | "DESC" = field.startsWith("-") ? "DESC" : "ASC";
  const clean = field.startsWith("-") ? field.slice(1) : field;

  try {
    const sample = new model();
    const pkField = typeof sample.getPrimaryKeyField === "function"
      ? sample.getPrimaryKeyField()
      : null;
    if (
      typeof sample.hasCompositePrimaryKey === "function" &&
      sample.hasCompositePrimaryKey() &&
      (clean === "pk" || (pkField !== null && clean === pkField.name))
    ) {
      return sample.getPrimaryKeyFields().map((f) => ({
        field: f.getColumnName(),
        direction,
      }));
    }
    if (clean === "pk" && pkField !== null) {
      return [{ field: pkField.getColumnName(), direction }];
    }

    if (typeof sample.getFields === "function") {
      const targetField = sample.getFields()[clean];
      if (targetField && targetField.contributesToColumns()) {
        return [{ field: targetField.getColumnName(), direction }];
      }
    }
  } catch {
    // Fallback to literal field name (e.g. annotation alias or mock model)
  }

  return [{ field: clean, direction }];
}

/**
 * Create a new empty query state.
 *
 * Automatically applies `ModelMeta.ordering` when declared on the model class.
 * Calling `QuerySet.orderBy(...)` overrides this default ordering (and calling
 * `orderBy()` with no arguments clears it).
 */
export function createQueryState<T extends Model>(
  model: new () => T,
): QueryState<T> {
  const defaultOrdering: ParsedOrdering[] = [];
  const meta = (model as unknown as typeof Model).meta;
  if (meta?.ordering && meta.ordering.length > 0) {
    for (const field of meta.ordering) {
      defaultOrdering.push(...parseOrderingField(model, field));
    }
  }

  return {
    model,
    filters: [],
    qFilters: [],
    ordering: defaultOrdering,
    selectFields: [],
    deferFields: [],
    selectRelated: [],
    prefetchRelated: [],
    annotations: {},
    distinctFields: [],
    limit: null,
    offset: null,
    reversed: false,
  };
}

/**
 * Clone a query state
 */
export function cloneQueryState<T extends Model>(
  state: QueryState<T>,
): QueryState<T> {
  return {
    model: state.model,
    filters: [...state.filters],
    qFilters: state.qFilters ? [...state.qFilters] : [],
    ordering: [...state.ordering],
    selectFields: [...state.selectFields],
    deferFields: [...state.deferFields],
    selectRelated: [...state.selectRelated],
    prefetchRelated: [...state.prefetchRelated],
    annotations: { ...state.annotations },
    distinctFields: [...state.distinctFields],
    limit: state.limit,
    offset: state.offset,
    reversed: state.reversed,
  };
}

// ============================================================================
// Compiled Query
// ============================================================================

/**
 * Compiled query ready for execution
 */
export interface CompiledQuery {
  /** SQL query string (for SQL backends) */
  sql?: string;
  /** Operation descriptor (for NoSQL backends) */
  operation?: {
    type: "select" | "insert" | "update" | "delete" | "count";
    table: string;
    filters: ParsedFilter[];
    ordering: ParsedOrdering[];
    fields: string[];
    limit: number | null;
    offset: number | null;
    data?: Record<string, unknown>;
    bulk?: boolean;
  };
  /** Query parameters */
  params: unknown[];
}

/**
 * Query operation for NoSQL backends
 */
export interface QueryOperation {
  /** Type of operation */
  type: "select" | "insert" | "update" | "delete" | "count";
  /** Table/store name */
  table: string;
  /** Filter conditions */
  filters: ParsedFilter[];
  /** Ordering */
  ordering: ParsedOrdering[];
  /** Fields to return */
  fields: string[];
  /** Limit */
  limit: number | null;
  /** Offset */
  offset: number | null;
  /** Data for insert/update */
  data?: Record<string, unknown>;
  /** Whether this is a bulk operation */
  bulk?: boolean;
}
