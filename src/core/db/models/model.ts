/**
 * Model base class for Alexi ORM
 * @module
 */

import { Field } from "../fields/field.ts";
import { CompositePrimaryKey } from "../fields/composite_pk.ts";
import {
  AutoField,
  DateField,
  DateTimeField,
  FileField,
} from "../fields/types.ts";
import {
  ForeignKey,
  ManyToManyField,
  ManyToManyManager,
  type OnDelete,
  RelatedManager,
  setModelBase,
  setModelResolver,
} from "../fields/relations.ts";
import type { DatabaseBackend, Transaction } from "../backends/backend.ts";
import { getBackend, getBackendByName, isInitialized } from "../setup.ts";
import { unwrapTransactionBackend } from "../transaction.ts";
import { postSave, preSave } from "../../signals/mod.ts";
import { ValidationError } from "../../exceptions/mod.ts";
import { Collector } from "./collector.ts";

export type { Field } from "../fields/field.ts";
export { RelatedManager } from "../fields/relations.ts";
export type { FieldOptions } from "../fields/field.ts";
export type { DatabaseBackend } from "../backends/backend.ts";

// ============================================================================
// Save/Delete Options
// ============================================================================

/**
 * Options for Model.save() and Model.delete() operations
 */
export interface ModelOperationOptions {
  /**
   * Specify which backend to use for this operation.
   *
   * Can be:
   * - A backend instance (e.g., `restBackend`)
   * - A backend name string (e.g., `"rest"`, `"indexeddb"`)
   *
   * If not specified, uses the backend the instance was fetched from,
   * or falls back to the global default backend.
   *
   * @example
   * ```ts
   * // Delete from REST backend
   * await todo.delete({ using: "rest" });
   *
   * // Save to specific backend instance
   * await todo.save({ using: myRestBackend });
   * ```
   */
  using?: DatabaseBackend | string;

  /**
   * Limit the save to only these fields (partial update / PATCH).
   *
   * When provided, only the listed field names are written to the backend.
   * In the REST backend this maps to a `PATCH` request instead of `PUT`,
   * sending only the listed fields in the request body.
   * In the DenoKV and IndexedDB backends the full record is merged with only
   * the listed fields overwritten — the other fields retain their stored values.
   *
   * When omitted the full record is written (default `PUT` / full update).
   *
   * @example
   * ```ts
   * task.title.set("New title");
   * await task.save({ updateFields: ["title"] });
   * // REST: PATCH /tasks/1/  { "title": "New title" }
   * ```
   */
  updateFields?: string[];

  /**
   * Force an `INSERT` operation even if the instance already has a primary key
   * or was previously persisted.
   *
   * Mirrors Django's `Model.save(force_insert=True)`.
   * Cannot be combined with `forceUpdate` or `updateFields`.
   */
  forceInsert?: boolean;

  /**
   * Force an `UPDATE` operation even if the instance was not hydrated from the
   * database (`_persisted === false`). Requires a non-null primary key.
   *
   * Mirrors Django's `Model.save(force_update=True)`.
   * Cannot be combined with `forceInsert`.
   */
  forceUpdate?: boolean;

  /**
   * Explicit active {@link Transaction} handle for binding this operation to an
   * active `atomic()` transaction in runtimes where `AsyncLocalStorage` is
   * unavailable.
   */
  transaction?: Transaction;
}

// ============================================================================
// Types
// ============================================================================

/**
 * Index definition for model metadata
 */
export interface IndexDefinition {
  /**
   * Fields to include in the index.
   *
   * Prefix a field name with `"-"` for a descending index column
   * (e.g., `["account", "-document_date"]`).
   */
  fields: string[];
  /** Index name (auto-generated if not provided) */
  name?: string;
  /** Whether the index enforces uniqueness */
  unique?: boolean;
}

/**
 * Model metadata options
 */
export interface ModelMeta {
  /** Application label this model belongs to (e.g., "blog", "auth") */
  appLabel?: string;
  /** Database table name */
  dbTable?: string;
  /** Default ordering for queries */
  ordering?: string[];
  /** Index definitions */
  indexes?: IndexDefinition[];
  /** Fields that must be unique together */
  uniqueTogether?: string[][];
  /** Whether this is an abstract model (no table created) */
  abstract?: boolean;
  /** Verbose name for the model */
  verboseName?: string;
  /** Verbose plural name for the model */
  verboseNamePlural?: string;
}

/**
 * Type for model data (plain object representation)
 */
export type ModelData<T extends Model> = {
  [K in keyof T as T[K] extends Field<unknown> ? K : never]: T[K] extends
    Field<infer V> ? V | null
    : never;
};

/**
 * Type for partial model data (for create/update operations)
 */
export type PartialModelData<T extends Model> = Partial<ModelData<T>>;

/**
 * Simple create data type - plain object with field values
 */
export type CreateData = Record<string, unknown>;

// ============================================================================
// Model Registry
// ============================================================================

/**
 * Registry for all defined models
 */
/**
 * Reverse relation definition (ForeignKey `relatedName`)
 */
export interface ReverseRelationDef {
  /** Name of the reverse relation (relatedName from ForeignKey) */
  relatedName: string;
  /** Name of the model that has the ForeignKey */
  relatedModelName: string;
  /** Name of the ForeignKey field on the related model */
  fieldName: string;
}

/**
 * Incoming ForeignKey definition tracked for `OnDelete` enforcement and `Collector`.
 */
export interface IncomingForeignKeyDef {
  /** Name of the source model that declares the ForeignKey. */
  sourceModelName: string;
  /** Name of the ForeignKey field on the source model. */
  fieldName: string;
  /** Database column name on the source model (e.g. `author_id`). */
  columnName: string;
  /** Target field name on the referenced model (defaults to `"id"`). */
  toField: string;
  /** `OnDelete` behavior policy (`CASCADE`, `PROTECT`, `SET_NULL`, `SET_DEFAULT`, `DO_NOTHING`). */
  onDelete: OnDelete;
}

/**
 * Reverse ManyToMany relation definition (ManyToManyField `relatedName`).
 */
export interface ReverseManyToManyDef {
  /** Name of the reverse relation on the target model. */
  relatedName: string;
  /** Name of the model that declared the ManyToManyField. */
  sourceModelName: string;
  /** Name of the ManyToManyField on the source model. */
  fieldName: string;
}

/**
 * Check whether a model class is explicitly marked as `abstract: true` in its
 * own `static meta` (concrete subclasses do not inherit `abstract: true`,
 * matching Django semantics).
 */
export function isAbstractModel(model: unknown): boolean {
  if (!model || typeof model !== "function") return false;
  return Object.prototype.hasOwnProperty.call(model, "meta") &&
    Boolean((model as unknown as { meta?: ModelMeta }).meta?.abstract);
}

/**
 * Global registry of model classes known to the ORM.
 *
 * The registry is responsible for:
 * - making string-based relation references resolvable
 * - recording reverse relations declared via `relatedName`
 * - tracking incoming ForeignKey references for `OnDelete` / `Collector`
 * - exposing model lookups needed by hydration and proxy-based access
 */
export class ModelRegistry {
  private static _instance: ModelRegistry;
  // deno-lint-ignore no-explicit-any
  private _models: Map<string, any> = new Map();
  /**
   * Map of model name -> array of reverse relations pointing to it
   * Key: target model name (e.g., "ProjectRoleModel")
   * Value: array of reverse relation definitions
   */
  private _reverseRelations: Map<string, ReverseRelationDef[]> = new Map();
  /**
   * Map of target model name -> all incoming ForeignKey / OneToOneField definitions
   * (regardless of whether `relatedName` was set).
   */
  private _incomingForeignKeys: Map<string, IncomingForeignKeyDef[]> =
    new Map();
  /**
   * Map of target model name -> reverse ManyToMany relations pointing to it.
   */
  private _reverseManyToMany: Map<string, ReverseManyToManyDef[]> = new Map();

  private constructor() {}

  /**
   * Get the singleton instance
   */
  static get instance(): ModelRegistry {
    if (!ModelRegistry._instance) {
      ModelRegistry._instance = new ModelRegistry();
      // Inject the registry as the model resolver for ForeignKey and ManyToManyField
      // so that string-based model references can be resolved lazily on any instance,
      // without requiring setRelatedModel() to have been called on that specific instance.
      setModelResolver((name: string) => ModelRegistry._instance.get(name));
      setModelBase(Model);
    }
    return ModelRegistry._instance;
  }

  /**
   * Register a model class
   *
   * If the model is already registered, this is a no-op.
   * This allows safe registration from both Manager constructor
   * and _initializeFields() fallback.
   */
  // deno-lint-ignore no-explicit-any
  register(model: any): void {
    const name = model.name;

    // Skip if already registered (prevents duplicate _resolveRelations calls)
    if (this._models.has(name)) {
      return;
    }

    this._models.set(name, model);
    if (!isAbstractModel(model)) {
      this._resolveRelations(model);
    }
  }

  /**
   * Get a model by name
   */
  // deno-lint-ignore no-explicit-any
  get(name: string): any | undefined {
    return this._models.get(name);
  }

  /**
   * Get all registered models
   *
   * Returns a shallow copy so callers cannot mutate registry internals.
   */
  // deno-lint-ignore no-explicit-any
  getAll(): Map<string, any> {
    return new Map(this._models);
  }

  /**
   * Get reverse relations for a model
   *
   * @param modelName - Name of the model to get reverse relations for
   * @returns Array of reverse relation definitions
   */
  getReverseRelations(modelName: string): ReverseRelationDef[] {
    return this._reverseRelations.get(modelName) || [];
  }

  /**
   * Get all incoming ForeignKey / OneToOneField references pointing to a model.
   *
   * @param modelName - Target model class name
   */
  getIncomingForeignKeys(modelName: string): IncomingForeignKeyDef[] {
    return this._incomingForeignKeys.get(modelName) || [];
  }

  /**
   * Get reverse ManyToMany relations pointing to a model.
   *
   * @param modelName - Target model class name
   */
  getReverseManyToMany(modelName: string): ReverseManyToManyDef[] {
    return this._reverseManyToMany.get(modelName) || [];
  }

  /**
   * Register a reverse relation
   *
   * @param targetModelName - Name of the model the FK points to
   * @param def - Reverse relation definition
   */
  private _registerReverseRelation(
    targetModelName: string,
    def: ReverseRelationDef,
  ): void {
    const existing = this._reverseRelations.get(targetModelName) || [];
    // Check if already registered (avoid duplicates)
    const alreadyExists = existing.some(
      (r) =>
        r.relatedName === def.relatedName &&
        r.relatedModelName === def.relatedModelName &&
        r.fieldName === def.fieldName,
    );
    if (!alreadyExists) {
      existing.push(def);
      this._reverseRelations.set(targetModelName, existing);
    }
  }

  private _registerIncomingForeignKey(
    targetModelName: string,
    def: IncomingForeignKeyDef,
  ): void {
    const existing = this._incomingForeignKeys.get(targetModelName) || [];
    const alreadyExists = existing.some(
      (fk) =>
        fk.sourceModelName === def.sourceModelName &&
        fk.fieldName === def.fieldName,
    );
    if (!alreadyExists) {
      existing.push(def);
      this._incomingForeignKeys.set(targetModelName, existing);
    }
  }

  private _registerReverseManyToMany(
    targetModelName: string,
    def: ReverseManyToManyDef,
  ): void {
    const existing = this._reverseManyToMany.get(targetModelName) || [];
    const alreadyExists = existing.some(
      (r) =>
        r.relatedName === def.relatedName &&
        r.sourceModelName === def.sourceModelName &&
        r.fieldName === def.fieldName,
    );
    if (!alreadyExists) {
      existing.push(def);
      this._reverseManyToMany.set(targetModelName, existing);
    }
  }

  /**
   * Resolve string-based model references in relations and register reverse relations
   */
  // deno-lint-ignore no-explicit-any
  private _resolveRelations(model: any): void {
    try {
      const instance = new model();
      const fields = instance.getFields();
      const modelName = model.name;

      for (const [fieldName, field] of Object.entries(fields)) {
        if (field instanceof ForeignKey) {
          // Try to resolve string references
          const relatedModel = field.getRelatedModel();
          let targetModelName: string | undefined;

          if (
            !relatedModel &&
            typeof (field as ForeignKey<unknown>).relatedModel === "string"
          ) {
            targetModelName = (field as ForeignKey<unknown>)
              .relatedModel as string;
            const resolved = this._models.get(targetModelName);
            if (resolved) {
              // deno-lint-ignore no-explicit-any
              (field as any).setRelatedModel(resolved);
            }
          } else if (relatedModel) {
            targetModelName = relatedModel.name;
          }

          if (targetModelName) {
            // Track incoming FK for Collector / OnDelete enforcement
            this._registerIncomingForeignKey(targetModelName, {
              sourceModelName: modelName,
              fieldName,
              columnName: field.getColumnName(),
              toField: field.toField,
              onDelete: field.onDelete,
            });

            // Register reverse relation if relatedName is defined
            if (field.relatedName) {
              this._registerReverseRelation(targetModelName, {
                relatedName: field.relatedName,
                relatedModelName: modelName,
                fieldName: fieldName,
              });
            }
          }
        } else if (field instanceof ManyToManyField) {
          // Try to resolve string references for ManyToMany
          const relatedModel = field.getRelatedModel();
          let targetModelName: string | undefined;

          if (
            !relatedModel &&
            typeof (field as ManyToManyField<unknown>).relatedModel === "string"
          ) {
            targetModelName = (field as ManyToManyField<unknown>)
              .relatedModel as string;
            const resolved = this._models.get(targetModelName);
            if (resolved) {
              // deno-lint-ignore no-explicit-any
              (field as any).setRelatedModel(resolved);
            }
          } else if (relatedModel) {
            targetModelName = relatedModel.name;
          }

          if (targetModelName && field.relatedName) {
            this._registerReverseManyToMany(targetModelName, {
              relatedName: field.relatedName,
              sourceModelName: modelName,
              fieldName,
            });
          }
        }
      }
    } catch {
      // Model might be abstract or have issues, skip resolution
    }
  }
}

// ============================================================================
// Model Class
// ============================================================================

/**
 * Abstract base class for all models
 *
 * @example
 * ```ts
 * class Article extends Model {
 *   title = new CharField({ maxLength: 200 });
 *   content = new TextField();
 *   createdAt = new DateTimeField({ autoNowAdd: true });
 *
 *   static meta = {
 *     dbTable: 'articles',
 *     ordering: ['-createdAt'],
 *   };
 * }
 * ```
 */
export abstract class Model {
  /**
   * Index signature so Model instances satisfy structural type checks that
   * require `{ [key: string]: unknown }` (e.g. `ModelLike` in restframework).
   * At runtime this is backed by the Proxy returned from the constructor.
   */
  [key: string]: unknown;

  /**
   * Model metadata
   */
  static meta: ModelMeta = {};

  /**
   * Internal storage for field values
   */
  protected _data: Record<string, unknown> = {};

  /**
   * Track which fields have been modified
   */
  protected _dirty: Set<string> = new Set();

  /**
   * Whether this instance has been saved to the database
   */
  protected _persisted = false;

  /**
   * Reference to the database backend (set when loaded from DB)
   */
  // deno-lint-ignore no-explicit-any
  protected _backend?: any;

  /**
   * Flag to track if fields have been initialized
   */
  private _fieldsInitialized = false;

  /**
   * Create a new model instance.
   *
   * The constructor returns a proxy so reverse relations declared by
   * `relatedName` can be accessed dynamically even when the related model is
   * registered after this instance is created.
   */
  constructor() {
    // Fields are initialized lazily via _ensureFieldsInitialized()
    // This is needed because class fields are set after super() is called

    // Wrap instance in Proxy for dynamic reverse relation access
    // This allows accessing reverse relations even if the related model
    // was registered after this instance was created
    return new Proxy(this, {
      get(target, prop, receiver) {
        // First, try to get the property normally
        let value = Reflect.get(target, prop, receiver);
        if (value instanceof ManyToManyField && !value.getManager()) {
          target._ensureFieldsInitialized();
        }
        if (value !== undefined) {
          return value;
        }

        // If property is a string and not found, check if it's a lazy _set manager or reverse relation
        if (typeof prop === "string" && !prop.startsWith("_")) {
          if (prop.endsWith("_set") && !target._fieldsInitialized) {
            target._ensureFieldsInitialized();
            value = Reflect.get(target, prop, receiver);
            if (value !== undefined) {
              return value;
            }
          }

          const manager = target.getRelatedManager(prop);
          if (manager) {
            return manager;
          }

          const m2mManager = target.getReverseManyToManyManager(prop);
          if (m2mManager) {
            return m2mManager;
          }
        }

        return value;
      },
    });
  }

  /**
   * Ensure fields are initialized (call before any field access)
   */
  protected _ensureFieldsInitialized(): void {
    if (!this._fieldsInitialized) {
      this._initializeFields();
    }
  }

  /**
   * Initialize all fields on the model instance
   */
  private _initializeFields(): void {
    if (this._fieldsInitialized) return;
    this._fieldsInitialized = true;

    const prototype = Object.getPrototypeOf(this);
    const constructor = prototype.constructor;

    // Get all own property names (including non-enumerable)
    const propertyNames = Object.getOwnPropertyNames(this);

    for (const key of propertyNames) {
      // Skip internal properties
      if (key.startsWith("_")) continue;

      const value = (this as Record<string, unknown>)[key];
      if (value instanceof Field) {
        // Set the field name
        value.setName(key);

        // Set default value only if the field has not been explicitly set yet.
        // Fields may be set before _initializeFields() runs (e.g. field.set()
        // called right after construction), so we must not overwrite them.
        if (value.hasDefault() && value.get() === null) {
          const defaultValue = value.getDefault();
          this._data[key] = defaultValue;
          value.set(defaultValue as never);
        }

        // Handle ManyToMany fields specially
        if (value instanceof ManyToManyField) {
          // Create a ManyToManyManager for this field and bind it to both the
          // field itself (`instance.tags.add(...)`) and `${key}_set`
          const manager = new ManyToManyManager(this, value);
          value.setManager(manager);
          Object.defineProperty(this, `${key}_set`, {
            value: manager,
            writable: false,
            enumerable: false,
          });
        }
      }
    }

    // Register the model if not already registered
    if (constructor !== Model) {
      ModelRegistry.instance.register(constructor);
    }
  }

  /**
   * Cache for RelatedManager instances (created lazily)
   */
  private _relatedManagers: Map<string, RelatedManager<Model>> = new Map();

  /**
   * Cache for reverse ManyToManyManager instances (created lazily)
   */
  private _reverseM2mManagers: Map<string, ManyToManyManager<Model>> =
    new Map();

  /**
   * Get a reverse relation manager by name
   *
   * This is a dynamic lookup that works regardless of model registration order.
   * It's called via Proxy or can be called directly.
   *
   * @param relatedName - The name of the reverse relation (relatedName from ForeignKey)
   * @returns RelatedManager instance or undefined if not found
   */
  getRelatedManager(relatedName: string): RelatedManager<Model> | undefined {
    const constructor = Object.getPrototypeOf(this).constructor;
    const modelName = constructor.name;

    // Check cache first
    if (this._relatedManagers.has(relatedName)) {
      return this._relatedManagers.get(relatedName);
    }

    // Look up the reverse relation definition
    const reverseRelations = ModelRegistry.instance.getReverseRelations(
      modelName,
    );
    const def = reverseRelations.find((r) => r.relatedName === relatedName);

    if (!def) {
      return undefined;
    }

    // Get the related model class
    const relatedModelClass = ModelRegistry.instance.get(def.relatedModelName);
    if (!relatedModelClass) {
      // Related model not yet registered
      return undefined;
    }

    // Create the RelatedManager
    const manager = new RelatedManager(this, relatedModelClass, def.fieldName);

    // Cache it
    this._relatedManagers.set(relatedName, manager);

    return manager;
  }

  /**
   * Get a reverse ManyToManyManager by `relatedName` (declared on another
   * model's `ManyToManyField`).
   */
  getReverseManyToManyManager(
    relatedName: string,
  ): ManyToManyManager<Model> | undefined {
    const constructor = Object.getPrototypeOf(this).constructor;
    const modelName = constructor.name;

    if (this._reverseM2mManagers.has(relatedName)) {
      return this._reverseM2mManagers.get(relatedName);
    }

    const reverseM2ms = ModelRegistry.instance.getReverseManyToMany(modelName);
    const def = reverseM2ms.find((r) => r.relatedName === relatedName);
    if (!def) {
      return undefined;
    }

    const sourceModelClass = ModelRegistry.instance.get(def.sourceModelName);
    if (!sourceModelClass) {
      return undefined;
    }

    const sourceSample = new sourceModelClass();
    const field = sourceSample.getFields()[def.fieldName];
    if (!(field instanceof ManyToManyField)) {
      return undefined;
    }

    const manager = new ManyToManyManager<Model>(this, field, {
      reverseSourceModelClass: sourceModelClass,
      reverseFieldName: def.fieldName,
    });
    this._reverseM2mManagers.set(relatedName, manager);
    return manager;
  }

  /**
   * Get all field instances on this model
   *
   * Includes relation fields and non-column fields such as many-to-many
   * relations.
   */
  getFields(): Record<string, Field<unknown>> {
    this._ensureFieldsInitialized();
    const fields: Record<string, Field<unknown>> = {};

    for (const key of Object.getOwnPropertyNames(this)) {
      if (key.startsWith("_")) continue;
      const value = (this as Record<string, unknown>)[key];
      if (value instanceof Field) {
        fields[key] = value;
      }
    }

    return fields;
  }

  /**
   * Get only fields that contribute to database columns
   */
  getColumnFields(): Record<string, Field<unknown>> {
    this._ensureFieldsInitialized();
    const fields = this.getFields();
    const columnFields: Record<string, Field<unknown>> = {};

    for (const [key, field] of Object.entries(fields)) {
      if (field.contributesToColumns()) {
        columnFields[key] = field;
      }
    }

    return columnFields;
  }

  /**
   * Get the primary key field (either a single PK field or a
   * {@link CompositePrimaryKey} virtual field).
   */
  getPrimaryKeyField(): Field<unknown> | null {
    this._ensureFieldsInitialized();
    const fields = this.getFields();
    for (const field of Object.values(fields)) {
      if (field instanceof CompositePrimaryKey) {
        return field as unknown as Field<unknown>;
      }
    }
    for (const field of Object.values(fields)) {
      if (field.options.primaryKey) {
        return field;
      }
    }
    return null;
  }

  /**
   * Return the concrete column {@link Field} instances that make up this
   * model's primary key.
   *
   * - Single-PK models return a 1-element array `[pkField]`.
   * - Composite-PK models return the constituent fields in declared order.
   * - Models with no primary key field return `[]`.
   */
  getPrimaryKeyFields(): Field<unknown>[] {
    this._ensureFieldsInitialized();
    const pkField = this.getPrimaryKeyField();
    if (!pkField) {
      return [];
    }
    if (pkField instanceof CompositePrimaryKey) {
      const fields = this.getFields();
      return pkField.fields.map((name) => {
        const constituent = fields[name];
        if (!constituent) {
          throw new Error(
            `CompositePrimaryKey on '${this.constructor.name}' references nonexistent field '${name}'.`,
          );
        }
        return constituent;
      });
    }
    return [pkField];
  }

  /**
   * Return whether this model uses a {@link CompositePrimaryKey}.
   */
  hasCompositePrimaryKey(): boolean {
    return this.getPrimaryKeyField() instanceof CompositePrimaryKey;
  }

  /**
   * Read the raw values of all primary key constituent fields in declared order
   * (including `null` for unset components).
   */
  getPrimaryKeyValues(): unknown[] {
    const pkFields = this.getPrimaryKeyFields();
    return pkFields.map((field) =>
      field instanceof ForeignKey ? field.id : field.get()
    );
  }

  /**
   * Return whether this instance has a complete (non-null) primary key.
   *
   * For composite primary keys, every constituent field must be non-null and
   * non-undefined (matching Django 5.2's `Model._is_pk_set()`).
   */
  isPkSet(): boolean {
    const pkFields = this.getPrimaryKeyFields();
    if (pkFields.length === 0) {
      return false;
    }
    return this.getPrimaryKeyValues().every(
      (v) => v !== null && v !== undefined,
    );
  }

  /**
   * Get the primary key value.
   *
   * - Single-PK models return the scalar primary key value (or `null`).
   * - Composite-PK models return a tuple `[v1, v2, ...]` when all constituent
   *   fields are set, or `null` if any component is unset.
   */
  get pk(): unknown {
    this._ensureFieldsInitialized();
    const pkField = this.getPrimaryKeyField();
    if (!pkField) {
      return null;
    }
    if (pkField instanceof CompositePrimaryKey) {
      const values = this.getPrimaryKeyValues();
      if (values.some((v) => v === null || v === undefined)) {
        return null;
      }
      return values;
    }
    return (pkField instanceof ForeignKey ? pkField.id : pkField.get()) ?? null;
  }

  /**
   * Set the primary key value.
   *
   * For composite-PK models, accepts either `null` (clears all constituent
   * fields) or an array/tuple matching the number of constituent fields.
   */
  set pk(value: unknown) {
    this._ensureFieldsInitialized();
    const pkField = this.getPrimaryKeyField();
    if (!pkField) {
      return;
    }
    if (pkField instanceof CompositePrimaryKey) {
      const pkFields = this.getPrimaryKeyFields();
      if (value === null || value === undefined) {
        for (const f of pkFields) {
          f.set(null as never);
          this._data[f.name] = null;
        }
        return;
      }
      if (!Array.isArray(value) || value.length !== pkFields.length) {
        throw new Error(
          `Composite primary key for ${this.constructor.name} expects an array of ${pkFields.length} values (${
            pkField.fields.join(", ")
          }), got ${
            Array.isArray(value)
              ? `array of length ${value.length}`
              : typeof value
          }.`,
        );
      }
      for (let i = 0; i < pkFields.length; i++) {
        const f = pkFields[i];
        f.set(value[i] as never);
        this._data[f.name] = f instanceof ForeignKey ? f.id : f.get();
      }
      return;
    }
    pkField.set(value as never);
    this._data[pkField.name] = pkField instanceof ForeignKey
      ? pkField.id
      : pkField.get();
  }

  /**
   * Get the database table name for this model
   */
  static getTableName(): string {
    return this.meta.dbTable ?? this.name.toLowerCase() + "s";
  }

  /**
   * Get the table name for an instance
   */
  getTableName(): string {
    return (this.constructor as typeof Model).getTableName();
  }

  /**
   * Convert model instance to a plain object for database storage
   *
   * Only fields that contribute database columns are included. Relation fields
   * such as many-to-many declarations are excluded because they are persisted
   * separately.
   */
  toDB(): Record<string, unknown> {
    this._ensureFieldsInitialized();
    const data: Record<string, unknown> = {};
    const fields = this.getColumnFields();

    for (const [, field] of Object.entries(fields)) {
      // Handle auto timestamps
      if (field instanceof DateField || field instanceof DateTimeField) {
        const dateField = field as DateField | DateTimeField;
        if (dateField.autoNow) {
          field.set(new Date() as never);
        } else if (
          dateField.autoNowAdd &&
          !this._persisted &&
          field.get() === null
        ) {
          field.set(new Date() as never);
        }
      }

      const columnName = field.getColumnName();

      // ForeignKey fields handle their own value extraction in toDB()
      // Don't call get() as it throws if the related object isn't loaded
      if (field instanceof ForeignKey) {
        data[columnName] = field.toDB(null);
      } else {
        const value = field.get();
        data[columnName] = field.toDB(value as never);
      }
    }

    return data;
  }

  /**
   * Populate model instance from database data
   *
   * Accepts either database column names or serializer-style field names so the
   * same model can be hydrated from both low-level backends and REST payloads.
   */
  fromDB(data: Record<string, unknown>): void {
    this._ensureFieldsInitialized();
    const fields = this.getColumnFields();

    for (const [key, field] of Object.entries(fields)) {
      const columnName = field.getColumnName();

      let value: unknown;
      let found = false;

      // Primary: look for column name (e.g., employee_id)
      if (columnName in data) {
        value = field.fromDB(data[columnName]);
        found = true;
      } // Fallback: look for field name (e.g., employee)
      // This handles REST API responses that use field names instead of column names
      // (Django REST Framework convention)
      else if (columnName !== key && key in data) {
        value = field.fromDB(data[key]);
        found = true;
      }

      if (found) {
        field.set(value as never);
        this._data[key] = value;
      }

      // Set backend on ForeignKey fields for lazy loading
      if (field instanceof ForeignKey && this._backend) {
        field.setBackend(this._backend);
      }
    }

    this._persisted = true;
    this._dirty.clear();
  }

  /**
   * Validate all fields on the model
   */
  validate(): { valid: boolean; errors: Record<string, string[]> } {
    this._ensureFieldsInitialized();
    const errors: Record<string, string[]> = {};
    const fields = this.getFields();

    for (const [key, field] of Object.entries(fields)) {
      if (!field.contributesToColumns()) continue;
      if (
        field instanceof AutoField &&
        !this._persisted &&
        (field.get() === null || field.get() === undefined)
      ) {
        continue;
      }
      const val = field instanceof ForeignKey ? field.id : field.get();
      try {
        const result = field.validate(val as never);
        if (!result.valid) {
          errors[key] = result.errors;
        }
      } catch (err) {
        errors[key] = [err instanceof Error ? err.message : String(err)];
      }
    }

    return {
      valid: Object.keys(errors).length === 0,
      errors,
    };
  }

  /**
   * Hook for custom model-wide validation (mirrors Django's `Model.clean()`).
   *
   * Override in subclasses and throw a {@link ValidationError} when cross-field
   * invariants are violated.
   */
  clean(): void | Promise<void> {
    // Subclasses may override
  }

  /**
   * Validate all column fields on this model instance (mirrors Django's
   * `Model.clean_fields()`).
   *
   * @param exclude Optional field names to skip during validation.
   * @throws {ValidationError} When one or more fields fail validation.
   */
  cleanFields(exclude: string[] = []): void {
    this._ensureFieldsInitialized();
    const excludeSet = new Set(exclude);
    const errors: Record<string, string[]> = {};
    const fields = this.getColumnFields();

    for (const [key, field] of Object.entries(fields)) {
      if (excludeSet.has(key)) continue;

      // Skip auto-generated primary keys on unsaved instances
      if (
        field instanceof AutoField &&
        !this._persisted &&
        (field.get() === null || field.get() === undefined)
      ) {
        continue;
      }

      const value = field instanceof ForeignKey ? field.id : field.get();

      try {
        const result = field.validate(value as never);
        if (!result.valid) {
          errors[key] = result.errors;
        }
      } catch (err) {
        errors[key] = [err instanceof Error ? err.message : String(err)];
      }
    }

    if (Object.keys(errors).length > 0) {
      throw new ValidationError(errors);
    }
  }

  /**
   * Validate field-level `unique: true` constraints and `ModelMeta.uniqueTogether`
   * constraints against the database (mirrors Django's `Model.validate_unique()`).
   *
   * @param exclude Optional field names to skip.
   * @param options Optional backend override (`{ using }`).
   * @throws {ValidationError} When a uniqueness constraint would be violated.
   */
  async validateUnique(
    exclude: string[] = [],
    options?: { using?: DatabaseBackend | string },
  ): Promise<void> {
    this._ensureFieldsInitialized();
    const excludeSet = new Set(exclude);
    const errors: Record<string, string[]> = {};

    let backend: DatabaseBackend;
    try {
      backend = this._resolveBackend(options?.using);
    } catch {
      // No backend configured — skip DB uniqueness checks
      return;
    }

    const ModelClass = this.constructor as new () => Model;
    const fields = this.getColumnFields();
    const pkField = this.getPrimaryKeyField();
    const pkFields = this.getPrimaryKeyFields();
    const isCompositePk = pkField instanceof CompositePrimaryKey;
    const pkCol = !isCompositePk ? (pkField?.getColumnName() ?? "id") : null;
    const ownPk = this.pk;
    const hasOwnPk = this._persisted && this.isPkSet();

    const buildSelfExclude = () => {
      if (!hasOwnPk) {
        return { extraFilters: [], extraQFilters: [] };
      }
      if (isCompositePk && Array.isArray(ownPk)) {
        return {
          extraFilters: [],
          extraQFilters: [
            {
              conditions: pkFields.map((f, i) => ({
                field: f.getColumnName(),
                lookup: "exact" as const,
                value: ownPk[i],
                negated: false,
              })),
              connector: "AND" as const,
              negated: true,
              children: [],
            },
          ],
        };
      }
      return {
        extraFilters: [
          {
            field: pkCol!,
            lookup: "exact" as const,
            value: ownPk,
            negated: true,
          },
        ],
        extraQFilters: [],
      };
    };

    const addError = (key: string, msg: string) => {
      if (!errors[key]) errors[key] = [];
      errors[key].push(msg);
    };

    // 0. Composite primary key uniqueness check on unsaved instances
    if (
      isCompositePk &&
      !this._persisted &&
      this.isPkSet() &&
      Array.isArray(ownPk) &&
      !pkField.fields.some((f) => excludeSet.has(f))
    ) {
      const pkFilters = pkFields.map((f, i) => ({
        field: f.getColumnName(),
        lookup: "exact" as const,
        value: ownPk[i],
        negated: false,
      }));
      const existingCount = await backend.count({
        model: ModelClass,
        filters: pkFilters,
        qFilters: [],
        ordering: [],
        selectFields: [],
        deferFields: [],
        selectRelated: [],
        prefetchRelated: [],
        annotations: {},
        distinctFields: [],
        limit: 1,
        offset: null,
        reversed: false,
      });
      if (existingCount > 0) {
        addError(
          "__all__",
          `${this.constructor.name} with this ${
            pkField.fields.join(" and ")
          } already exists.`,
        );
      }
    }

    // 1. Single-field `unique: true` checks
    for (const [key, field] of Object.entries(fields)) {
      if (excludeSet.has(key)) continue;
      if (!field.options.unique || field.options.primaryKey) continue;

      const colName = field.getColumnName();
      const rawVal = field instanceof ForeignKey ? field.id : field.get();
      if (rawVal === null || rawVal === undefined) continue;

      const { extraFilters, extraQFilters } = buildSelfExclude();
      const filters = [
        {
          field: colName,
          lookup: "exact" as const,
          value: rawVal,
          negated: false,
        },
        ...extraFilters,
      ];

      const existingCount = await backend.count({
        model: ModelClass,
        filters,
        qFilters: extraQFilters,
        ordering: [],
        selectFields: [],
        deferFields: [],
        selectRelated: [],
        prefetchRelated: [],
        annotations: {},
        distinctFields: [],
        limit: 1,
        offset: null,
        reversed: false,
      });

      if (existingCount > 0) {
        addError(
          key,
          `${this.constructor.name} with this ${key} already exists.`,
        );
      }
    }

    // 2. ModelMeta.uniqueTogether checks
    const meta = (this.constructor as typeof Model).meta ?? {};
    if (meta.uniqueTogether && meta.uniqueTogether.length > 0) {
      for (const tuple of meta.uniqueTogether) {
        if (tuple.length === 0) continue;
        if (tuple.some((f) => excludeSet.has(f))) continue;

        const filters: Array<{
          field: string;
          lookup: "exact";
          value: unknown;
          negated: boolean;
        }> = [];
        let skipTuple = false;

        for (const fieldName of tuple) {
          const field = fields[fieldName];
          if (!field) {
            skipTuple = true;
            break;
          }
          const rawVal = field instanceof ForeignKey ? field.id : field.get();
          if (rawVal === null || rawVal === undefined) {
            // SQL UNIQUE treats NULLs as distinct
            skipTuple = true;
            break;
          }
          filters.push({
            field: field.getColumnName(),
            lookup: "exact",
            value: rawVal,
            negated: false,
          });
        }

        if (skipTuple || filters.length === 0) continue;

        const { extraFilters, extraQFilters } = buildSelfExclude();
        filters.push(...extraFilters);

        const existingCount = await backend.count({
          model: ModelClass,
          filters,
          qFilters: extraQFilters,
          ordering: [],
          selectFields: [],
          deferFields: [],
          selectRelated: [],
          prefetchRelated: [],
          annotations: {},
          distinctFields: [],
          limit: 1,
          offset: null,
          reversed: false,
        });

        if (existingCount > 0) {
          addError(
            "__all__",
            `${this.constructor.name} with this ${
              tuple.join(" and ")
            } already exists.`,
          );
        }
      }
    }

    if (Object.keys(errors).length > 0) {
      throw new ValidationError(errors);
    }
  }

  /**
   * Run full Django-style model validation:
   * 1. `cleanFields(exclude)`
   * 2. `clean()`
   * 3. `validateUnique(exclude)` (unless `options.validateUnique === false`)
   *
   * Aggregates all errors into a single {@link ValidationError}.
   */
  async fullClean(options?: {
    exclude?: string[];
    validateUnique?: boolean;
    using?: DatabaseBackend | string;
  }): Promise<void> {
    const exclude = options?.exclude ?? [];
    const errors: Record<string, string[]> = {};

    const mergeError = (err: unknown) => {
      if (err instanceof ValidationError) {
        for (const [k, msgs] of Object.entries(err.errorDict)) {
          if (!errors[k]) errors[k] = [];
          errors[k].push(...msgs);
        }
      } else {
        throw err;
      }
    };

    try {
      this.cleanFields(exclude);
    } catch (err) {
      mergeError(err);
    }

    try {
      await this.clean();
    } catch (err) {
      mergeError(err);
    }

    if (options?.validateUnique !== false) {
      try {
        await this.validateUnique(exclude, { using: options?.using });
      } catch (err) {
        mergeError(err);
      }
    }

    if (Object.keys(errors).length > 0) {
      throw new ValidationError(errors);
    }
  }

  /**
   * Check if the model instance has been persisted
   */
  get isPersisted(): boolean {
    return this._persisted;
  }

  /**
   * Check if any fields have been modified
   */
  get isDirty(): boolean {
    return this._dirty.size > 0;
  }

  /**
   * Get the names of modified fields
   */
  get dirtyFields(): string[] {
    return Array.from(this._dirty);
  }

  /**
   * Mark a field as modified
   */
  markDirty(fieldName: string): void {
    this._dirty.add(fieldName);
  }

  /**
   * Clear the dirty state
   */
  clearDirty(): void {
    this._dirty.clear();
  }

  /**
   * Create a new instance with the given data
   */
  static create<T extends Model>(
    this: new () => T,
    data: Partial<Record<string, unknown>>,
  ): T {
    const instance = new this();

    for (const [key, value] of Object.entries(data)) {
      if (key === "pk") {
        instance.pk = value;
        for (const f of instance.getPrimaryKeyFields()) {
          (instance as Model)._dirty.add(f.name);
        }
        continue;
      }
      const field = (instance as Record<string, unknown>)[key];
      if (field instanceof Field) {
        field.set(value as never);
        (instance as Model)._data[key] = field instanceof ForeignKey
          ? field.id
          : value;
        (instance as Model)._dirty.add(key);
      }
    }

    return instance;
  }

  /**
   * Clone this model instance
   */
  clone(): this {
    this._ensureFieldsInitialized();
    const Constructor = this.constructor as new () => this;
    const instance = new Constructor();

    const fields = this.getColumnFields();
    for (const [key, field] of Object.entries(fields)) {
      const clonedField = (instance as Record<string, unknown>)[key] as Field<
        unknown
      >;
      const val = field instanceof ForeignKey ? field.id : field.get();
      clonedField.set(val);
      (instance as Model)._data[key] = val;
    }

    return instance;
  }

  /**
   * Convert to a plain object
   *
   * This is intended for JSON-friendly representations and excludes internal
   * state plus non-column relation metadata.
   */
  toObject(): Record<string, unknown> {
    this._ensureFieldsInitialized();
    const obj: Record<string, unknown> = {};
    const fields = this.getFields();

    for (const [key, field] of Object.entries(fields)) {
      if (field.contributesToColumns()) {
        obj[key] = field instanceof ForeignKey ? field.id : field.get();
      }
    }

    return obj;
  }

  /**
   * String representation
   */
  toString(): string {
    this._ensureFieldsInitialized();
    const name = this.constructor.name;
    const pk = this.pk;
    const pkLabel = Array.isArray(pk)
      ? `(${pk.join(", ")})`
      : String(pk ?? "unsaved");
    return `<${name}: ${pkLabel}>`;
  }

  /**
   * JSON representation
   */
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }

  /**
   * Save this model instance to the database
   *
   * Creates a new record if the instance has no primary key,
   * otherwise updates the existing record.
   *
   * File fields are validated and uploaded before the record is written: if any
   * {@link FileField} (or {@link ImageField}) holds a `File` or `Blob`, it is
   * validated against the field's constraints (throwing `FieldValidationError`
   * on failure), uploaded to the configured storage backend, and replaced with
   * the resulting storage path string before persisting.
   *
   * @param options - Options including which backend to use and optional field list
   *
   * @example
   * ```ts
   * const article = new Article();
   * article.title.set('Hello World');
   * await article.save();
   *
   * // Save to a specific backend
   * await article.save({ using: "rest" });
   * await article.save({ using: myRestBackend });
   *
   * // Partial update — only write the listed fields (PATCH via RestBackend)
   * article.title.set("Updated");
   * await article.save({ updateFields: ["title"] });
   * ```
   */
  async save(options?: ModelOperationOptions): Promise<this> {
    if (isAbstractModel(this.constructor)) {
      throw new Error(
        `Cannot save abstract model '${this.constructor.name}'.`,
      );
    }

    this._ensureFieldsInitialized();

    const forceInsert = options?.forceInsert === true;
    const forceUpdate = options?.forceUpdate === true;
    const hasUpdateFields = Boolean(
      options?.updateFields && options.updateFields.length > 0,
    );

    if (forceInsert && forceUpdate) {
      throw new Error("Cannot specify both forceInsert and forceUpdate");
    }
    if (forceInsert && hasUpdateFields) {
      throw new Error("Cannot forceInsert when updateFields is specified");
    }

    const rawBackend = this._resolveBackend(options?.using);
    const backend = options?.transaction !== undefined
      ? rawBackend.withTransaction(options.transaction)
      : rawBackend;
    const persistedBackend = unwrapTransactionBackend(backend);
    const usingName = typeof options?.using === "string"
      ? options.using
      : undefined;
    const pkField = this.getPrimaryKeyField();
    const hasPk = this.isPkSet();
    if (pkField instanceof CompositePrimaryKey && !hasPk) {
      throw new Error(
        `Cannot save ${this.constructor.name}: all composite primary key fields (${
          pkField.fields.join(", ")
        }) must be non-null.`,
      );
    }
    const isCreate = forceInsert ||
      (!forceUpdate && !hasUpdateFields && (!this._persisted || !hasPk));

    // Emit preSave signal before validation/write so receivers can mutate fields
    await preSave.send(this.constructor, {
      instance: this,
      created: isCreate,
      updateFields: options?.updateFields,
      using: usingName,
    });

    // Validate and upload pending file fields before persisting
    await this.prepareFileFields(
      hasUpdateFields ? options!.updateFields : undefined,
    );

    if (forceInsert) {
      const savedData = await backend.insert(this);
      this._backend = persistedBackend;
      this.fromDB(savedData);
    } else if (forceUpdate || hasUpdateFields) {
      if (!hasPk) {
        throw new Error(
          "Cannot update an unsaved model instance without a primary key",
        );
      }
      if (hasUpdateFields) {
        await backend.partialUpdate(this, options!.updateFields!);
      } else {
        await backend.update(this);
      }
      this._backend = persistedBackend;
      this._persisted = true;
    } else if (!this._persisted || !hasPk) {
      // Create new record (handles auto-generated PKs AND pre-set / UUID PKs)
      const savedData = await backend.insert(this);
      this._backend = persistedBackend;
      this.fromDB(savedData);
    } else {
      // Full update on an already-persisted instance
      await backend.update(this);
      this._backend = persistedBackend;
    }

    this.clearDirty();

    // Emit postSave signal after persistence succeeds
    await postSave.send(this.constructor, {
      instance: this,
      created: isCreate,
      updateFields: options?.updateFields,
      using: usingName,
    });

    return this;
  }

  /**
   * Delete this model instance from the database.
   *
   * Enforces `OnDelete` policies (`CASCADE`, `PROTECT`, `SET_NULL`,
   * `SET_DEFAULT`, `DO_NOTHING`) via {@link Collector}, cleans up
   * auto-created many-to-many junction rows, and emits `preDelete` and
   * `postDelete` signals.
   *
   * @param options - Options including which backend to use
   */
  async delete(options?: ModelOperationOptions): Promise<void> {
    if (isAbstractModel(this.constructor)) {
      throw new Error(
        `Cannot delete abstract model '${this.constructor.name}'.`,
      );
    }

    this._ensureFieldsInitialized();

    if (!this.isPkSet()) {
      throw new Error("Cannot delete an instance without a primary key");
    }

    const rawBackend = this._resolveBackend(options?.using);
    const backend = options?.transaction !== undefined
      ? rawBackend.withTransaction(options.transaction)
      : rawBackend;
    const usingName = typeof options?.using === "string"
      ? options.using
      : undefined;

    const collector = new Collector(backend, usingName);
    await collector.collect([this]);
    await collector.delete();
  }

  /**
   * Validate all FileField instances on this model (or only those listed in
   * `updateFields` when provided).
   *
   * Iterates the model's fields and calls `field.validate(field.get())` for
   * every {@link FileField}. If validation fails a `FieldValidationError` is
   * thrown, preventing any files from being uploaded or the record from being
   * persisted.
   */
  validateFileFields(updateFields?: string[]): void {
    this._ensureFieldsInitialized();
    const filterSet = updateFields && updateFields.length > 0
      ? new Set(updateFields)
      : null;
    const fields = this.getFields();
    for (const [key, field] of Object.entries(fields)) {
      if (!(field instanceof FileField)) continue;
      if (filterSet && !filterSet.has(key)) continue;
      field.validate(field.get() as string | null);
    }
  }

  /**
   * Upload any pending `File` or `Blob` values on {@link FileField} /
   * {@link ImageField} fields to the configured storage backend, replacing
   * each field's value with the stored path string.
   *
   * Fields that already hold a string path or `null` are skipped so files
   * uploaded earlier (e.g. by a DRF `ModelSerializer`) are never
   * double-uploaded.
   */
  async uploadFileFields(updateFields?: string[]): Promise<void> {
    this._ensureFieldsInitialized();
    const filterSet = updateFields && updateFields.length > 0
      ? new Set(updateFields)
      : null;
    const fields = this.getFields();
    for (const [key, field] of Object.entries(fields)) {
      if (!(field instanceof FileField)) continue;
      if (filterSet && !filterSet.has(key)) continue;
      const rawValue: unknown = field.get();
      if (rawValue instanceof Blob) {
        const savedPath = await field.uploadPendingFile(this);
        this._data[key] = savedPath;
      }
    }
  }

  /**
   * Validate and upload pending `File` / `Blob` values on file fields before
   * persisting to the database.
   *
   * Validation always runs for every applicable file field before any upload
   * begins so invalid files never leave orphaned uploads in storage.
   */
  async prepareFileFields(updateFields?: string[]): Promise<void> {
    this.validateFileFields(updateFields);
    await this.uploadFileFields(updateFields);
  }

  /**
   * Resolve which backend to use for an operation.
   *
   * Priority:
   * 1. Explicit `using` parameter (backend instance or name)
   * 2. Instance's `_backend` (set when fetched from a backend)
   * 3. Global default backend from setup()
   *
   * @param using - Explicit backend to use
   * @returns The resolved DatabaseBackend
   * @throws Error if no backend is available
   */
  private _resolveBackend(
    using?: DatabaseBackend | string,
  ): DatabaseBackend {
    // 1. Explicit using parameter
    if (using) {
      if (typeof using === "string") {
        const namedBackend = getBackendByName(using);
        if (!namedBackend) {
          throw new Error(
            `Unknown database backend: '${using}'. ` +
              `Make sure it's registered in setup({ databases: { ... } }).`,
          );
        }
        return namedBackend;
      }
      // It's a backend instance
      return using;
    }

    // 2. Instance's backend (from fetch)
    if (this._backend) {
      return this._backend;
    }

    // 3. Global default backend
    if (!isInitialized()) {
      throw new Error(
        "Database not initialized. Call setup() before using model operations, " +
          "or pass a backend via { using: backend }.",
      );
    }

    return getBackend();
  }

  /**
   * Refresh this instance from the database
   *
   * Reloads all field values from the database, discarding any local changes.
   *
   * @param options - Options including which backend to use
   *
   * @example
   * ```ts
   * await article.refresh();
   *
   * // Refresh from a specific backend
   * await article.refresh({ using: "rest" });
   * ```
   */
  async refresh(options?: ModelOperationOptions): Promise<this> {
    this._ensureFieldsInitialized();

    const pk = this.pk;
    if (!this.isPkSet()) {
      throw new Error("Cannot refresh an instance without a primary key");
    }

    const rawBackend = this._resolveBackend(options?.using);
    const backend = options?.transaction !== undefined
      ? rawBackend.withTransaction(options.transaction)
      : rawBackend;
    const ModelClass = this.constructor as new () => this;
    const data = await backend.getById(ModelClass, pk);

    if (!data) {
      const pkLabel = Array.isArray(pk) ? `(${pk.join(", ")})` : String(pk);
      throw new Error(
        `${this.constructor.name} with pk=${pkLabel} does not exist`,
      );
    }

    this._backend = unwrapTransactionBackend(backend);
    this.fromDB(data);
    this.clearDirty();
    return this;
  }

  /**
   * Reload this model's field values from the database.
   *
   * Django-aligned alias for {@link refresh} (`Model.refresh_from_db()`).
   */
  async refreshFromDb(options?: ModelOperationOptions): Promise<this> {
    return await this.refresh(options);
  }
}
