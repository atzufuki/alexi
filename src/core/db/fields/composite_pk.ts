/**
 * Django 5.2-aligned CompositePrimaryKey field for Alexi ORM
 *
 * Declares a virtual primary key composed of two or more concrete fields on
 * the same model. Mirrors Django 5.2's `models.CompositePrimaryKey(*fields)`.
 *
 * @module
 */

import { Field, type FieldOptions } from "./field.ts";

/**
 * Virtual primary key field composed of two or more fields on a model.
 *
 * Unlike single-column primary keys (`AutoField`, `UUIDField`, `CharField`),
 * `CompositePrimaryKey` does not create its own database column
 * (`contributesToColumns() === false`). Instead, schema editors emit a
 * table-level `PRIMARY KEY ("col1", "col2", ...)` constraint across its
 * constituent fields, and `instance.pk` exposes/accepts a tuple `[v1, v2, ...]`.
 *
 * Because TypeScript's `Model` base class already defines the `pk` accessor
 * (`get pk()` / `set pk()`), declare the field under another property name
 * (typically `id`):
 *
 * @example
 * ```ts
 * class ObligationCompletion extends Model {
 *   id = new CompositePrimaryKey("obligation", "periodKey");
 *   obligation = new ForeignKey(Obligation, { onDelete: OnDelete.CASCADE });
 *   periodKey = new CharField({ maxLength: 20 });
 *   completedAt = new DateTimeField({ autoNowAdd: true });
 *
 *   static objects = new Manager(ObligationCompletion);
 *   static override meta = {
 *     dbTable: "obligation_completions",
 *   };
 * }
 * ```
 */
export class CompositePrimaryKey extends Field<unknown[]> {
  /** Ordered model field names making up this composite primary key. */
  readonly fields: readonly string[];

  /**
   * Create a composite primary key across two or more model fields.
   *
   * @param fields Two or more field names declared on the same model.
   */
  constructor(...fields: string[]) {
    if (fields.length < 2) {
      throw new Error(
        "CompositePrimaryKey requires at least 2 field names.",
      );
    }

    const seen = new Set<string>();
    for (const fieldName of fields) {
      if (typeof fieldName !== "string" || fieldName.trim() === "") {
        throw new Error(
          "CompositePrimaryKey field names must be non-empty strings.",
        );
      }
      if (seen.has(fieldName)) {
        throw new Error(
          `CompositePrimaryKey contains duplicate field name '${fieldName}'.`,
        );
      }
      seen.add(fieldName);
    }

    super({
      primaryKey: true,
      editable: false,
      null: false,
      blank: true,
    });
    this.fields = Object.freeze([...fields]);
  }

  /**
   * CompositePrimaryKey is a virtual field and does not create its own column.
   */
  override contributesToColumns(): boolean {
    return false;
  }

  /** Pass through tuple representation. */
  toDB(value: unknown[] | null): unknown[] | null {
    return value;
  }

  /** Normalize tuple representation. */
  fromDB(value: unknown): unknown[] | null {
    return Array.isArray(value) ? value : null;
  }

  /** Virtual field has no standalone SQL column type. */
  getDBType(): string {
    return "";
  }

  /** Clone this CompositePrimaryKey with the same constituent field names. */
  clone(_options?: Partial<FieldOptions<unknown[]>>): CompositePrimaryKey {
    return new CompositePrimaryKey(...this.fields);
  }

  /** Serialize composite primary key definition for migrations and introspection. */
  override serialize(): Record<string, unknown> {
    return {
      ...super.serialize(),
      fields: [...this.fields],
    };
  }
}

/**
 * Type guard checking whether a value is a {@link CompositePrimaryKey} field.
 */
export function isCompositePrimaryKey(
  field: unknown,
): field is CompositePrimaryKey {
  return field instanceof CompositePrimaryKey;
}

/**
 * Produce a deterministic string key for either a single primary key value or
 * a composite primary key tuple (safe for `Map`/`Set` lookups without
 * delimiter collisions).
 */
export function serializePrimaryKeyValue(pk: unknown): string {
  if (Array.isArray(pk)) {
    return JSON.stringify(pk);
  }
  return String(pk);
}
