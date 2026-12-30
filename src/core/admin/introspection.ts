/**
 * Model Introspection utilities for Alexi Admin
 *
 * This module provides utilities to introspect ORM models and extract
 * field information for dynamic form and table generation.
 *
 * @module
 */

import { CompositePrimaryKey, type Field, type Model } from "../db/mod.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Field information extracted from a model field.
 */
export interface FieldInfo {
  /** Field name */
  name: string;
  /** Field type (e.g., "CharField", "IntegerField") */
  type: string;
  /** Field options from the Field instance */
  options: FieldInfoOptions;
  /** Whether this is the primary key field */
  isPrimaryKey: boolean;
  /** Whether this field is editable */
  isEditable: boolean;
  /** Whether this field is auto-generated (auto_now, auto_now_add, etc.) */
  isAuto: boolean;
  /** Whether this field is required (not blank and not null) */
  isRequired: boolean;
  /** Reference to the original Field instance (for relation fields) */
  _field?: Field<unknown>;
}

/**
 * Field options from introspection.
 */
export interface FieldInfoOptions {
  /** Maximum length (for CharField) */
  maxLength?: number;
  /** Allow NULL values */
  null?: boolean;
  /** Allow blank/empty values */
  blank?: boolean;
  /** Default value */
  default?: unknown;
  /** Human-readable field name */
  verboseName?: string;
  /** Help text for the field */
  helpText?: string;
  /** Field choices as [value, displayName] pairs */
  choices?: [unknown, string][];
  /** Whether this field is unique */
  unique?: boolean;
  /** Whether this field is indexed */
  dbIndex?: boolean;
  /** Whether this field is editable */
  editable?: boolean;
}

/**
 * Model metadata extracted from introspection.
 */
export interface ModelMeta {
  /** Model class name */
  name: string;
  /** Database table name */
  tableName: string;
  /** Human-readable model name */
  verboseName: string;
  /** Human-readable plural name */
  verboseNamePlural: string;
  /** Primary key field name (or CompositePrimaryKey field name) */
  primaryKey: string;
  /** Constituent column field names making up the primary key */
  primaryKeyFields: string[];
  /** Whether this model uses a CompositePrimaryKey */
  isCompositePrimaryKey: boolean;
  /** Default ordering */
  ordering?: string[];
}

/**
 * Type for Model constructor
 */
// deno-lint-ignore no-explicit-any
type ModelClass<T extends Model = Model> = new () => T;

// =============================================================================
// Field Introspection
// =============================================================================

/**
 * Get all fields from a model class.
 *
 * @param modelClass - The model class to introspect
 * @returns Array of FieldInfo objects
 */
export function getModelFields(modelClass: ModelClass): FieldInfo[] {
  const instance = new modelClass();
  const fields: FieldInfo[] = [];

  // Get fields from the model instance
  const modelFields = instance.getFields();

  for (const [name, field] of Object.entries(modelFields)) {
    if (field instanceof CompositePrimaryKey) {
      continue;
    }
    fields.push(getFieldInfo(name, field));
  }

  return fields;
}

/**
 * Get detailed information about a single field.
 *
 * @param name - Field name
 * @param field - Field instance
 * @returns FieldInfo object
 */
export function getFieldInfo(name: string, field: Field<unknown>): FieldInfo {
  const fieldType = field.constructor.name;
  const options = field.options;

  // Check if this is a primary key field
  const isPrimaryKey = options.primaryKey === true;

  // AutoField is never editable
  const isAutoField = fieldType === "AutoField";

  // Check for auto timestamp fields
  // deno-lint-ignore no-explicit-any
  const fieldAny = field as any;
  const isAutoTimestamp = fieldAny.autoNow === true ||
    fieldAny.autoNowAdd === true;

  // Determine if editable
  const isEditable = !isAutoField &&
    !isAutoTimestamp &&
    options.editable !== false;

  // Determine if auto-generated
  const isAuto = isAutoField || isAutoTimestamp;

  // Determine if required
  const isRequired = !options.blank && !options.null && !isPrimaryKey;

  // Extract options
  const fieldOptions: FieldInfoOptions = {
    null: options.null,
    blank: options.blank,
    default: options.default,
    verboseName: options.verboseName,
    helpText: options.helpText,
    choices: options.choices as [unknown, string][] | undefined,
    unique: options.unique,
    dbIndex: options.dbIndex,
    editable: options.editable,
  };

  // Get maxLength for CharField
  // deno-lint-ignore no-explicit-any
  const charFieldOptions = (field as any).options;
  if (charFieldOptions?.maxLength !== undefined) {
    fieldOptions.maxLength = charFieldOptions.maxLength;
  }

  return {
    name,
    type: fieldType,
    options: fieldOptions,
    isPrimaryKey,
    isEditable,
    isAuto,
    isRequired,
    _field: field,
  };
}

// =============================================================================
// Widget Mapping
// =============================================================================

/**
 * Semantic widget types for rendering admin form fields.
 */
export type AdminWidgetType =
  | "text"
  | "readonly"
  | "textarea"
  | "number"
  | "checkbox"
  | "date"
  | "datetime"
  | "file"
  | "image"
  | "select"
  | "foreignKey"
  | "manyToMany";

/**
 * Map of ORM field types to semantic admin widget types.
 */
const FIELD_WIDGET_MAP: Record<string, AdminWidgetType> = {
  AutoField: "readonly",
  CharField: "text",
  TextField: "textarea",
  IntegerField: "number",
  FloatField: "number",
  DecimalField: "number",
  BooleanField: "checkbox",
  DateField: "date",
  DateTimeField: "datetime",
  UUIDField: "text",
  JSONField: "textarea",
  BinaryField: "file",
  FileField: "file",
  ImageField: "image",
  ForeignKey: "foreignKey",
  ManyToManyField: "manyToMany",
  OneToOneField: "foreignKey",
};

/**
 * Get the appropriate semantic widget type for a field.
 *
 * @param fieldInfo - The field information
 * @returns Semantic widget type string
 */
export function getWidgetForField(fieldInfo: FieldInfo): AdminWidgetType {
  // Check for choices - use select widget
  if (
    fieldInfo.options.choices && fieldInfo.options.choices.length > 0 &&
    fieldInfo.type !== "BooleanField"
  ) {
    return "select";
  }

  // Look up in the widget map
  const widget = FIELD_WIDGET_MAP[fieldInfo.type];
  if (widget) {
    return widget;
  }

  // Default to text input
  return "text";
}

// =============================================================================
// Model Metadata
// =============================================================================

/**
 * Get model metadata.
 *
 * @param modelClass - The model class to introspect
 * @returns ModelMeta object
 */
export function getModelMeta(modelClass: ModelClass): ModelMeta {
  const instance = new modelClass();

  // Get model meta from static property
  // deno-lint-ignore no-explicit-any
  const modelMeta = (modelClass as any).meta ?? {};

  // Get table name
  const tableName = modelMeta.dbTable ?? modelClass.name.toLowerCase() + "s";

  // Get verbose name
  const verboseName = modelMeta.verboseName ?? humanize(modelClass.name);

  // Get verbose name plural
  const verboseNamePlural = modelMeta.verboseNamePlural ??
    `${verboseName}s`;

  // Get primary key field name(s)
  const pkField = instance.getPrimaryKeyField();
  const isCompositePrimaryKey = pkField instanceof CompositePrimaryKey;
  const primaryKey = pkField?.name ?? "id";
  const primaryKeyFields = isCompositePrimaryKey
    ? [...pkField.fields]
    : [primaryKey];

  // Get ordering
  const ordering = modelMeta.ordering;

  return {
    name: modelClass.name,
    tableName,
    verboseName,
    verboseNamePlural,
    primaryKey,
    primaryKeyFields,
    isCompositePrimaryKey,
    ordering,
  };
}

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Convert camelCase/PascalCase to human-readable text.
 *
 * @param str - The string to humanize
 * @returns Human-readable string
 */
function humanize(str: string): string {
  // Remove "Model" suffix if present
  let result = str.replace(/Model$/, "");

  // Split on capital letters and join with spaces
  result = result
    .replace(/([A-Z])/g, " $1")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();

  return result;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function isSafeFileUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return !(
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("vbscript:") ||
    trimmed.startsWith("data:")
  );
}

/**
 * Get the display value for a field.
 *
 * @param fieldInfo - The field information
 * @param value - The field value
 * @returns Display string
 */
export function getDisplayValue(
  fieldInfo: FieldInfo,
  value: unknown,
): string {
  // Handle null/undefined
  if (value === null || value === undefined) {
    return "-";
  }

  // Handle boolean
  if (fieldInfo.type === "BooleanField") {
    return value ? "Yes" : "No";
  }

  // Handle date/datetime
  if (fieldInfo.type === "DateField" || fieldInfo.type === "DateTimeField") {
    if (value instanceof Date) {
      return fieldInfo.type === "DateField"
        ? value.toLocaleDateString()
        : value.toLocaleString();
    }
    return String(value);
  }

  // Handle choices
  if (fieldInfo.options.choices) {
    const choice = fieldInfo.options.choices.find(([v]) => v === value);
    if (choice) {
      return choice[1];
    }
  }

  // Handle FileField / ImageField — render as safely escaped link or thumbnail
  if (fieldInfo.type === "FileField" || fieldInfo.type === "ImageField") {
    const rawPath = String(value);
    const escapedPath = escapeHtml(rawPath);
    if (!isSafeFileUrl(rawPath)) {
      return escapedPath;
    }
    if (fieldInfo.type === "ImageField") {
      return `<img src="${escapedPath}" alt="${escapedPath}" style="max-height:40px;max-width:100px;vertical-align:middle;"> <a href="${escapedPath}" target="_blank" rel="noopener">${escapedPath}</a>`;
    }
    return `<a href="${escapedPath}" target="_blank" rel="noopener">${escapedPath}</a>`;
  }

  // Default: convert to string
  return String(value);
}

/**
 * Get editable fields from a model.
 *
 * @param modelClass - The model class to introspect
 * @returns Array of editable FieldInfo objects
 */
export function getEditableFields(modelClass: ModelClass): FieldInfo[] {
  return getModelFields(modelClass).filter((f) => f.isEditable);
}

/**
 * Get fields suitable for list display.
 *
 * @param modelClass - The model class to introspect
 * @returns Array of FieldInfo objects suitable for list view
 */
export function getListDisplayFields(modelClass: ModelClass): FieldInfo[] {
  return getModelFields(modelClass).filter((f) =>
    // Exclude large text fields from list display
    f.type !== "TextField" && f.type !== "JSONField" && f.type !== "BinaryField"
  );
}
