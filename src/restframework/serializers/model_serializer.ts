/**
 * ModelSerializer for Alexi REST Framework
 *
 * Automatically generates serializer fields from `@alexi/core/db` Model
 * definitions and handles full create/update database persistence.
 *
 * @module @alexi/restframework/serializers/model_serializer
 */

import {
  type DatabaseBackend,
  getBackend,
  isInitialized,
} from "@alexi/core/db";
import {
  BooleanField,
  CharField,
  DateField,
  DateTimeField,
  FileField,
  FloatField,
  ImageField,
  IntegerField,
  JSONField,
  SerializerField,
  TextField,
} from "./fields.ts";
import {
  FieldValidationError,
  Serializer,
  type SerializerFieldOrNested,
  ValidationError,
  type ValidationErrors,
} from "./serializer.ts";

/**
 * Minimal ORM field contract required by `ModelSerializer`.
 */
export interface ModelFieldLike {
  /** Runtime field configuration. */
  options: {
    blank?: boolean;
    null?: boolean;
    [key: string]: unknown;
  };
  /** Runtime constructor name used for field mapping. */
  constructor: { name: string };
  /** Whether the field defines a default value. */
  hasDefault(): boolean;
  /** Return the configured default value. */
  getDefault(): unknown;
}

/**
 * Minimal ORM model contract required by `ModelSerializer`.
 */
export interface ModelLike {
  /** Return the model's field definitions. */
  getFields(): Record<string, ModelFieldLike>;
  /** Mark one field as dirty after assignment. */
  markDirty(fieldName: string): void;
  /** Optional model persistence method (present on all Alexi ORM Models). */
  save?(options?: { using?: DatabaseBackend | string }): Promise<unknown>;
  /** Model instances are dynamic records keyed by field name. */
  [key: string]: unknown;
}

// ============================================================================
// Types
// ============================================================================

/**
 * Model class type (constructor)
 */
export type ModelClass<T extends ModelLike = ModelLike> = new () => T;

/**
 * Meta options for ModelSerializer
 */
export interface ModelSerializerMeta {
  /** The model class to serialize */
  model: ModelClass;

  /** Fields to include (use "__all__" for all fields) */
  fields: string[] | "__all__";

  /** Fields to exclude */
  exclude?: string[];

  /** Read-only fields */
  readOnlyFields?: string[];

  /** Extra keyword arguments for specific fields */
  extraKwargs?: Record<string, Partial<SerializerFieldOptions>>;
}

/**
 * Options for field generation
 */
export interface SerializerFieldOptions {
  /** Whether the field must be present in input data. */
  required?: boolean;
  /** Whether the field is read-only. */
  readOnly?: boolean;
  /** Whether the field is write-only. */
  writeOnly?: boolean;
  /** Whether explicit `null` is accepted. */
  allowNull?: boolean;
  /** Default value used when the field is omitted. */
  default?: unknown;
  /** Maximum string length. */
  maxLength?: number;
  /** Minimum string length. */
  minLength?: number;
  /** Minimum numeric value. */
  minValue?: number;
  /** Maximum numeric value. */
  maxValue?: number;
}

// ============================================================================
// ModelSerializer Class
// ============================================================================

/**
 * ModelSerializer automatically generates fields from an `@alexi/core/db` Model
 * and persists created/updated instances to the configured database backend.
 *
 * @example
 * ```ts
 * import { AssetModel } from "@myapp/models";
 *
 * class AssetSerializer extends ModelSerializer {
 *   static override meta = {
 *     model: AssetModel,
 *     fields: ["id", "name", "description", "createdAt"],
 *     readOnlyFields: ["id", "createdAt"],
 *   };
 * }
 * ```
 */
export abstract class ModelSerializer extends Serializer {
  /**
   * Meta configuration - must be defined in subclass.
   */
  static meta: ModelSerializerMeta;

  /**
   * Get the meta configuration from the class.
   */
  protected getMeta(): ModelSerializerMeta {
    const constructor = this.constructor as typeof ModelSerializer;
    if (!constructor.meta) {
      throw new Error(
        `${constructor.name} must define a static meta property with model and fields.`,
      );
    }
    return constructor.meta;
  }

  /**
   * Resolve the database backend to use for `create()` / `update()`.
   *
   * Checks `context.backend`, `context.viewset.backend`, `context.view.backend`,
   * and finally the global default backend if initialized.
   */
  protected resolveBackend(): DatabaseBackend | null {
    const ctxBackend = this.context.backend as DatabaseBackend | undefined;
    if (ctxBackend) {
      return ctxBackend;
    }

    const viewsetBackend = (
      this.context.viewset as { backend?: DatabaseBackend } | undefined
    )?.backend;
    if (viewsetBackend) {
      return viewsetBackend;
    }

    const viewBackend = (
      this.context.view as { backend?: DatabaseBackend } | undefined
    )?.backend;
    if (viewBackend) {
      return viewBackend;
    }

    return isInitialized() ? getBackend() : null;
  }

  /**
   * Generate field definitions from the Model.
   */
  protected override getFieldDefinitions(): Record<
    string,
    SerializerFieldOrNested
  > {
    const meta = this.getMeta();
    const modelInstance = new meta.model();
    const modelFields = modelInstance.getFields();

    let fieldNames: string[];
    if (meta.fields === "__all__") {
      fieldNames = Object.keys(modelFields);
    } else {
      fieldNames = meta.fields;
    }

    if (meta.exclude) {
      fieldNames = fieldNames.filter((name) => !meta.exclude!.includes(name));
    }

    const fields: Record<string, SerializerFieldOrNested> = {};
    for (const fieldName of fieldNames) {
      const modelField = modelFields[fieldName];
      if (!modelField) {
        // Skip warning when the field is declared explicitly on the serializer
        // (e.g. a nested Serializer, SerializerMethodField, or custom field).
        const declared = (this as unknown as Record<string, unknown>)[
          fieldName
        ];
        if (
          declared instanceof SerializerField ||
          declared instanceof Serializer
        ) {
          continue;
        }
        console.warn(
          `Field "${fieldName}" not found on model ${meta.model.name}`,
        );
        continue;
      }

      const isReadOnly = meta.readOnlyFields?.includes(fieldName) ?? false;
      const extraKwargs = meta.extraKwargs?.[fieldName] ?? {};

      fields[fieldName] = this.buildField(modelField, fieldName, {
        readOnly: isReadOnly,
        ...extraKwargs,
      });
    }

    return fields;
  }

  /**
   * Build a serializer field from a model field.
   */
  protected buildField(
    modelField: ModelFieldLike,
    fieldName: string,
    options: Partial<SerializerFieldOptions>,
  ): SerializerField {
    const fieldOptions = modelField.options;
    const fieldType = modelField.constructor.name;

    const baseOptions: SerializerFieldOptions = {
      required: !fieldOptions.blank && !fieldOptions.null && !options.readOnly,
      allowNull: fieldOptions.null ?? false,
      readOnly: options.readOnly ?? false,
      writeOnly: options.writeOnly ?? false,
      ...options,
    };

    if (modelField.hasDefault()) {
      baseOptions.default = modelField.getDefault();
      baseOptions.required = false;
    }

    switch (fieldType) {
      case "AutoField":
        return new IntegerField({ ...baseOptions, readOnly: true });

      case "CharField":
        return new CharField({
          ...baseOptions,
          maxLength: (fieldOptions as { maxLength?: number }).maxLength,
          allowBlank: fieldOptions.blank ?? false,
        });

      case "TextField":
        return new TextField(baseOptions);

      case "IntegerField":
        return new IntegerField(baseOptions);

      case "FloatField":
      case "DecimalField":
        return new FloatField(baseOptions);

      case "BooleanField":
        return new BooleanField(baseOptions);

      case "DateTimeField": {
        const dateTimeOpts = fieldOptions as {
          autoNow?: boolean;
          autoNowAdd?: boolean;
        };
        if (dateTimeOpts.autoNow || dateTimeOpts.autoNowAdd) {
          return new DateTimeField({ ...baseOptions, readOnly: true });
        }
        return new DateTimeField(baseOptions);
      }

      case "DateField": {
        const dateOpts = fieldOptions as {
          autoNow?: boolean;
          autoNowAdd?: boolean;
        };
        if (dateOpts.autoNow || dateOpts.autoNowAdd) {
          return new DateField({ ...baseOptions, readOnly: true });
        }
        return new DateField(baseOptions);
      }

      case "JSONField":
        return new JSONField(baseOptions);

      case "UUIDField":
        return new CharField({
          ...baseOptions,
          maxLength: 36,
          allowBlank: fieldOptions.blank ?? false,
        });

      case "ForeignKey":
      case "OneToOneField":
        return new IntegerField(baseOptions);

      case "FileField":
        return new FileField({
          ...baseOptions,
          uploadTo: (fieldOptions as { uploadTo?: string }).uploadTo,
          allowedExtensions: (fieldOptions as { allowedExtensions?: string[] })
            .allowedExtensions,
          allowedMimeTypes: (fieldOptions as { allowedMimeTypes?: string[] })
            .allowedMimeTypes,
          maxSize: (fieldOptions as { maxSize?: number }).maxSize,
        });

      case "ImageField":
        return new ImageField({
          ...baseOptions,
          uploadTo: (fieldOptions as { uploadTo?: string }).uploadTo,
          allowedExtensions: (fieldOptions as { allowedExtensions?: string[] })
            .allowedExtensions,
          allowedMimeTypes: (fieldOptions as { allowedMimeTypes?: string[] })
            .allowedMimeTypes,
          maxSize: (fieldOptions as { maxSize?: number }).maxSize,
        });

      default:
        console.warn(
          `Unknown field type "${fieldType}" for field "${fieldName}", using CharField`,
        );
        return new CharField(baseOptions);
    }
  }

  /**
   * Create and persist a new model instance from validated data.
   */
  override async create(
    validatedData: Record<string, unknown>,
  ): Promise<ModelLike> {
    const meta = this.getMeta();
    const ModelClass = meta.model;

    const manager = (ModelClass as unknown as {
      objects?: {
        create?: (data: Record<string, unknown>) => Promise<ModelLike>;
        using?: (backend: DatabaseBackend) => {
          create: (data: Record<string, unknown>) => Promise<ModelLike>;
        };
      };
    }).objects;

    if (!manager || typeof manager.create !== "function") {
      throw new Error(
        `Model ${ModelClass.name} does not have an objects manager with create method.`,
      );
    }

    const backend = this.resolveBackend();
    if (backend && typeof manager.using === "function") {
      return await manager.using(backend).create(validatedData);
    }

    return await manager.create(validatedData);
  }

  /**
   * Update an existing model instance and persist changes to the database.
   */
  override async update(
    instance: unknown,
    validatedData: Record<string, unknown>,
  ): Promise<ModelLike> {
    const modelInstance = instance as ModelLike;

    for (const [key, value] of Object.entries(validatedData)) {
      if (value === undefined) {
        continue;
      }
      const field = (modelInstance as unknown as Record<string, unknown>)[key];
      if (field && typeof field === "object" && "set" in field) {
        (field as { set: (v: unknown) => void }).set(value);
        if (typeof modelInstance.markDirty === "function") {
          modelInstance.markDirty(key);
        }
      }
    }

    const backend = this.resolveBackend();
    const hasInstanceBackend = Boolean(
      (modelInstance as unknown as { _backend?: DatabaseBackend })._backend,
    );

    if (
      typeof modelInstance.save === "function" &&
      (backend || hasInstanceBackend)
    ) {
      await modelInstance.save(backend ? { using: backend } : undefined);
    } else if (backend && typeof backend.update === "function") {
      await backend.update(modelInstance as never);
    }

    return modelInstance;
  }

  /**
   * Get the model instance bound to this serializer.
   */
  getModelInstance(): ModelLike | undefined {
    return this.instance as ModelLike | undefined;
  }
}

// ============================================================================
// Helper function to create a ModelSerializer class
// ============================================================================

/**
 * Create a ModelSerializer class dynamically.
 */
export function createModelSerializer(
  meta: ModelSerializerMeta,
): typeof ModelSerializer {
  class DynamicModelSerializer extends ModelSerializer {
    static override meta = meta;
  }
  return DynamicModelSerializer;
}

// Re-export for convenience
export { FieldValidationError, ValidationError };
export type { ValidationErrors };
