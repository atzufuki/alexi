/**
 * Serializer and SerializerField introspection for OpenAPI 3.1 schema generation.
 *
 * Converts Alexi REST Framework `Serializer`, `ModelSerializer`, nested
 * serializers, and all built-in `SerializerField` subclasses into JSON Schema
 * Draft 2020-12 / OpenAPI 3.1.0 Schema Objects and reusable component schemas.
 *
 * @module @alexi/restframework/schema/serializer_inspector
 */

import {
  BooleanField,
  CharField,
  ChoiceField,
  DateField,
  DateTimeField,
  EmailField,
  FileField,
  FloatField,
  ImageField,
  IntegerField,
  JSONField,
  ListField,
  PrimaryKeyRelatedField,
  SerializerField,
  SerializerMethodField,
  TextField,
  URLField,
  UUIDField,
} from "../serializers/fields.ts";
import {
  type ModelFieldLike,
  ModelSerializer,
} from "../serializers/model_serializer.ts";
import {
  Serializer,
  type SerializerFieldOrNested,
} from "../serializers/serializer.ts";
import type { SerializerClass } from "../views/generic_api_view.ts";
import type { OpenAPISchema } from "./types.ts";

// ============================================================================
// Helpers
// ============================================================================

/**
 * Sanitize a string so it satisfies OpenAPI 3.1's component key pattern
 * (`^[a-zA-Z0-9.\-_]+$`).
 */
function sanitizeComponentName(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.length > 0 ? cleaned : "Schema";
}

/**
 * Derive a human-friendly OpenAPI component name from a Serializer constructor.
 *
 * Strips a trailing `"Serializer"` suffix when present (e.g. `TodoSerializer`
 * -> `"Todo"`), falling back to `"Serializer"` for anonymous or base classes.
 */
export function deriveSerializerComponentName(
  serializerClass: SerializerClass,
): string {
  const rawName = serializerClass.name || "Serializer";
  const stripped = rawName.length > "Serializer".length &&
      rawName.endsWith("Serializer")
    ? rawName.slice(0, -"Serializer".length)
    : rawName;
  return sanitizeComponentName(stripped);
}

/**
 * Apply OpenAPI 3.1 / JSON Schema 2020-12 nullability to a schema object.
 *
 * - For `$ref` schemas, wraps in `anyOf: [{ $ref }, { type: "null" }]` while
 *   preserving sibling metadata such as `description`, `readOnly`, `writeOnly`,
 *   and `default`.
 * - For typed schemas, converts `type` to an array including `"null"`.
 * - For `enum` schemas, includes `null` in `enum` if not already present.
 */
export function makeSchemaNullable(schema: OpenAPISchema): OpenAPISchema {
  const result: OpenAPISchema = { ...schema };

  if (result.$ref) {
    const ref = result.$ref;
    delete result.$ref;
    result.anyOf = [{ $ref: ref }, { type: "null" }];
  } else if (typeof result.type === "string") {
    if (result.type !== "null") {
      result.type = [result.type, "null"];
    }
  } else if (Array.isArray(result.type)) {
    if (!result.type.includes("null")) {
      result.type = [...result.type, "null"];
    }
  } else if (result.anyOf) {
    const hasNull = result.anyOf.some((s) => s.type === "null");
    if (!hasNull) {
      result.anyOf = [...result.anyOf, { type: "null" }];
    }
  } else if (result.oneOf) {
    const hasNull = result.oneOf.some((s) => s.type === "null");
    if (!hasNull) {
      result.oneOf = [...result.oneOf, { type: "null" }];
    }
  }

  if (Array.isArray(result.enum) && !result.enum.includes(null)) {
    result.enum = [...result.enum, null];
  }

  return result;
}

/**
 * Infer an OpenAPI schema from an Alexi ORM model field (used for path
 * parameter lookup typing and enriching `ModelSerializer` fields).
 */
export function inspectModelFieldType(
  modelField: ModelFieldLike,
): OpenAPISchema {
  const fieldType = modelField.constructor.name;
  switch (fieldType) {
    case "AutoField":
    case "IntegerField":
    case "BigIntegerField":
    case "SmallIntegerField":
    case "PositiveIntegerField":
    case "ForeignKey":
    case "OneToOneField":
      return { type: "integer" };
    case "FloatField":
    case "DecimalField":
      return { type: "number" };
    case "BooleanField":
      return { type: "boolean" };
    case "UUIDField":
      return { type: "string", format: "uuid" };
    case "EmailField":
      return { type: "string", format: "email" };
    case "URLField":
      return { type: "string", format: "uri" };
    case "DateTimeField":
      return { type: "string", format: "date-time" };
    case "DateField":
      return { type: "string", format: "date" };
    case "JSONField":
      return {};
    default:
      return { type: "string" };
  }
}

/**
 * Extract the model fields dictionary from a `ModelSerializer` subclass, if
 * available.
 */
function getModelFieldsForSerializer(
  serializer: Serializer,
): Record<string, ModelFieldLike> | undefined {
  if (!(serializer instanceof ModelSerializer)) {
    return undefined;
  }
  const ctor = serializer.constructor as typeof ModelSerializer;
  if (!ctor.meta?.model) {
    return undefined;
  }
  try {
    const modelInstance = new ctor.meta.model();
    if (typeof modelInstance.getFields === "function") {
      return modelInstance.getFields();
    }
  } catch {
    // Ignore model instantiation errors during introspection
  }
  return undefined;
}

// ============================================================================
// SerializerInspector
// ============================================================================

/**
 * Stateful registry and inspector that converts `Serializer` /
 * `ModelSerializer` classes into OpenAPI 3.1 component schemas.
 *
 * Tracks already-registered serializers so nested and mutually-recursive
 * serializers emit clean `$ref` pointers without infinite recursion, and
 * ensures all component schema names are unique.
 */
export class SerializerInspector {
  /** Collected reusable component schemas (`components.schemas`). */
  readonly schemas: Record<string, OpenAPISchema> = {};

  private readonly _classToName = new Map<SerializerClass, string>();
  private readonly _patchedNames = new Map<SerializerClass, string>();

  /**
   * Allocate a unique component schema name in `this.schemas`.
   */
  allocateComponentName(baseName: string): string {
    const sanitized = sanitizeComponentName(baseName);
    if (!(sanitized in this.schemas)) {
      return sanitized;
    }
    let counter = 2;
    while (`${sanitized}${counter}` in this.schemas) {
      counter++;
    }
    return `${sanitized}${counter}`;
  }

  /**
   * Register a custom named schema component directly (for example paginated
   * list wrappers). If a component with the same name already exists and is
   * identical, reuses it; otherwise allocates a unique name.
   */
  registerNamedSchema(preferredName: string, schema: OpenAPISchema): string {
    const sanitized = sanitizeComponentName(preferredName);
    const existing = this.schemas[sanitized];
    if (existing && JSON.stringify(existing) === JSON.stringify(schema)) {
      return sanitized;
    }
    const name = this.allocateComponentName(sanitized);
    this.schemas[name] = schema;
    return name;
  }

  /**
   * Inspect and register a `Serializer` or `ModelSerializer` class in
   * `components.schemas`, returning its component name.
   */
  registerSerializer(serializerClass: SerializerClass): string {
    const existing = this._classToName.get(serializerClass);
    if (existing) {
      return existing;
    }

    const name = this.allocateComponentName(
      deriveSerializerComponentName(serializerClass),
    );
    this._classToName.set(serializerClass, name);

    // Reserve placeholder first to break cycles in recursive serializers
    this.schemas[name] = { type: "object" };

    const instance = new serializerClass();
    const schema = this.inspectSerializerInstance(instance);
    this.schemas[name] = schema;

    return name;
  }

  /**
   * Register a partial-update (`Patched<Name>`) variant of a serializer where
   * all properties are optional (`required` omitted), matching
   * `drf-spectacular`'s convention for HTTP `PATCH` request bodies.
   */
  registerPatchedSerializer(serializerClass: SerializerClass): string {
    const existing = this._patchedNames.get(serializerClass);
    if (existing) {
      return existing;
    }

    const baseName = this.registerSerializer(serializerClass);
    const baseSchema = this.schemas[baseName];
    const patchedName = this.allocateComponentName(`Patched${baseName}`);
    this._patchedNames.set(serializerClass, patchedName);

    const patchedSchema: OpenAPISchema = {
      type: "object",
      ...(baseSchema.description
        ? { description: baseSchema.description }
        : {}),
      ...(baseSchema.properties ? { properties: baseSchema.properties } : {}),
    };
    this.schemas[patchedName] = patchedSchema;

    return patchedName;
  }

  /**
   * Build a `$ref` schema pointing to a registered serializer component.
   */
  getSerializerRef(
    serializerClass: SerializerClass,
    options: { partial?: boolean; many?: boolean } = {},
  ): OpenAPISchema {
    const name = options.partial
      ? this.registerPatchedSerializer(serializerClass)
      : this.registerSerializer(serializerClass);
    const ref: OpenAPISchema = { $ref: `#/components/schemas/${name}` };
    if (options.many) {
      return { type: "array", items: ref };
    }
    return ref;
  }

  /**
   * Check whether a serializer contains any `FileField` or `ImageField`
   * (directly or inside a `ListField`), indicating multipart file upload
   * support.
   */
  hasFileField(serializerClass: SerializerClass): boolean {
    try {
      const instance = new serializerClass();
      for (const field of Object.values(instance.fields)) {
        if (field instanceof FileField) {
          return true;
        }
        if (field instanceof ListField && field.child instanceof FileField) {
          return true;
        }
      }
    } catch {
      // Ignore instantiation issues
    }
    return false;
  }

  /**
   * Inspect a serializer instance into an inline OpenAPI 3.1 `object` schema.
   */
  inspectSerializerInstance(serializer: Serializer): OpenAPISchema {
    const fields = serializer.fields;
    const modelFields = getModelFieldsForSerializer(serializer);

    const properties: Record<string, OpenAPISchema> = {};
    const required: string[] = [];

    for (const [fieldName, field] of Object.entries(fields)) {
      const modelField = modelFields?.[fieldName];
      properties[fieldName] = this.inspectField(field, modelField);

      if (field.required && !field.readOnly && !field.hasDefault()) {
        required.push(fieldName);
      }
    }

    const schema: OpenAPISchema = {
      type: "object",
      properties,
    };

    if (required.length > 0) {
      schema.required = required;
    }

    return schema;
  }

  /**
   * Inspect a single `SerializerField` or nested `Serializer` into an
   * OpenAPI 3.1 Schema Object.
   */
  inspectField(
    field: SerializerFieldOrNested,
    modelField?: ModelFieldLike,
  ): OpenAPISchema {
    // Nested Serializer / ModelSerializer
    if (field instanceof Serializer) {
      return this.inspectNestedSerializer(field);
    }

    let schema: OpenAPISchema;

    if (field instanceof ImageField) {
      schema = { type: "string", format: "uri" };
    } else if (field instanceof FileField) {
      schema = { type: "string", format: "uri" };
    } else if (field instanceof EmailField) {
      schema = this.inspectStringField(field, "email");
    } else if (field instanceof URLField) {
      schema = this.inspectStringField(field, "uri");
    } else if (field instanceof UUIDField) {
      schema = this.inspectStringField(field, "uuid");
    } else if (field instanceof TextField) {
      schema = this.inspectStringField(field);
    } else if (field instanceof CharField) {
      schema = this.inspectCharField(field, modelField);
    } else if (field instanceof IntegerField) {
      schema = this.inspectNumericField(field, "integer");
    } else if (field instanceof FloatField) {
      schema = this.inspectNumericField(field, "number");
    } else if (field instanceof BooleanField) {
      schema = { type: "boolean" };
    } else if (field instanceof DateTimeField) {
      schema = { type: "string", format: "date-time" };
    } else if (field instanceof DateField) {
      schema = { type: "string", format: "date" };
    } else if (field instanceof ChoiceField) {
      schema = this.inspectChoiceField(field);
    } else if (field instanceof ListField) {
      schema = this.inspectListField(field);
    } else if (field instanceof PrimaryKeyRelatedField) {
      schema = this.inspectPrimaryKeyRelatedField(field);
    } else if (field instanceof SerializerMethodField) {
      schema = { readOnly: true };
    } else if (field instanceof JSONField) {
      schema = {};
    } else {
      schema = {};
    }

    return this.applyCommonFieldMetadata(schema, field);
  }

  /**
   * Inspect a nested `Serializer` field (single object or `many: true` array).
   */
  private inspectNestedSerializer(nested: Serializer): OpenAPISchema {
    const nestedClass = nested.constructor as SerializerClass;
    const componentName = this.registerSerializer(nestedClass);
    const refSchema: OpenAPISchema = {
      $ref: `#/components/schemas/${componentName}`,
    };

    let schema: OpenAPISchema;
    if (nested.many) {
      schema = {
        type: "array",
        items: refSchema,
      };
      if (nested.allowEmpty === false) {
        schema.minItems = 1;
      }
    } else {
      schema = refSchema;
    }

    if (nested.readOnly) {
      schema.readOnly = true;
    }
    if (nested.writeOnly) {
      schema.writeOnly = true;
    }
    if (nested.hasDefault()) {
      const def = nested.getDefault();
      if (typeof def !== "function") {
        schema.default = def;
      }
    }
    if (nested.allowNull) {
      schema = makeSchemaNullable(schema);
    }

    return schema;
  }

  private inspectStringField(
    field: CharField,
    format?: string,
  ): OpenAPISchema {
    const schema: OpenAPISchema = { type: "string" };
    if (format) {
      schema.format = format;
    }
    if (field.minLength !== undefined) {
      schema.minLength = field.minLength;
    }
    if (field.maxLength !== undefined) {
      schema.maxLength = field.maxLength;
    }
    return schema;
  }

  private inspectCharField(
    field: CharField,
    modelField?: ModelFieldLike,
  ): OpenAPISchema {
    let format: string | undefined;
    if (modelField) {
      const modelFieldType = modelField.constructor.name;
      if (modelFieldType === "UUIDField") {
        format = "uuid";
      } else if (modelFieldType === "EmailField") {
        format = "email";
      } else if (modelFieldType === "URLField") {
        format = "uri";
      }
    }

    const schema = this.inspectStringField(field, format);

    // Enrich with model-level choices if declared on the ORM field
    const rawChoices = modelField?.options?.choices;
    if (Array.isArray(rawChoices) && rawChoices.length > 0) {
      schema.enum = rawChoices.map((entry: unknown) =>
        Array.isArray(entry) ? entry[0] : entry
      );
    }

    return schema;
  }

  private inspectNumericField(
    field: IntegerField | FloatField,
    type: "integer" | "number",
  ): OpenAPISchema {
    const schema: OpenAPISchema = { type };
    if (field.minValue !== undefined) {
      schema.minimum = field.minValue;
    }
    if (field.maxValue !== undefined) {
      schema.maximum = field.maxValue;
    }
    return schema;
  }

  private inspectChoiceField(field: ChoiceField): OpenAPISchema {
    const choices = [...field.choices];
    const schema: OpenAPISchema = { enum: choices };

    if (choices.length > 0) {
      const allStrings = choices.every((c) => typeof c === "string");
      const allNumbers = choices.every((c) => typeof c === "number");
      if (allStrings) {
        schema.type = "string";
      } else if (allNumbers) {
        const allIntegers = choices.every((c) => Number.isInteger(c as number));
        schema.type = allIntegers ? "integer" : "number";
      } else {
        schema.type = ["string", "number"];
      }
    }

    return schema;
  }

  private inspectListField(field: ListField): OpenAPISchema {
    const schema: OpenAPISchema = {
      type: "array",
      items: this.inspectField(field.child),
    };

    if (field.minLength !== undefined) {
      schema.minItems = field.minLength;
    } else if (field.allowEmpty === false) {
      schema.minItems = 1;
    }

    if (field.maxLength !== undefined) {
      schema.maxItems = field.maxLength;
    }

    return schema;
  }

  private inspectPrimaryKeyRelatedField(
    field: PrimaryKeyRelatedField,
  ): OpenAPISchema {
    const pkSchema: OpenAPISchema = { type: ["integer", "string"] };
    if (field.many) {
      return {
        type: "array",
        items: pkSchema,
      };
    }
    return pkSchema;
  }

  private applyCommonFieldMetadata(
    baseSchema: OpenAPISchema,
    field: SerializerField,
  ): OpenAPISchema {
    let schema: OpenAPISchema = { ...baseSchema };

    if (field.label) {
      schema.title = field.label;
    }
    if (field.helpText) {
      schema.description = field.helpText;
    }
    if (field.readOnly) {
      schema.readOnly = true;
    }
    if (field.writeOnly) {
      schema.writeOnly = true;
    }
    if (field.hasDefault()) {
      const def = field.getDefault();
      if (typeof def !== "function") {
        schema.default = def;
      }
    }
    if (field.allowNull) {
      schema = makeSchemaNullable(schema);
    }

    return schema;
  }
}
