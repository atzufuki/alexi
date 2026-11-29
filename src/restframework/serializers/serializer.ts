/**
 * Base Serializer class for Alexi REST Framework
 *
 * Provides validation (sync & async), serialization, deserialization,
 * nested serializers, file upload lifecycle, and save(extra) support.
 *
 * @module @alexi/restframework/serializers/serializer
 */

import { ValidationError as CoreValidationError } from "@alexi/core/exceptions";
import {
  ValidationError,
  type ValidationErrorDetail,
  type ValidationErrors,
} from "../exceptions.ts";
import {
  FileField,
  ListField,
  SerializerField,
  SerializerMethodField,
} from "./fields.ts";

export { ValidationError } from "../exceptions.ts";
export type { ValidationErrorDetail, ValidationErrors } from "../exceptions.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Serializer options.
 *
 * Includes field options (`required`, `readOnly`, `writeOnly`, `allowNull`,
 * `default`, `source`, `allowEmpty`) so any `Serializer` or `ModelSerializer`
 * instance can be embedded directly as a nested serializer field.
 */
export interface SerializerOptions {
  /** Input data to validate/deserialize */
  data?: Record<string, unknown>;

  /** Instance for serialization (e.g., model instance) */
  instance?: unknown;

  /** Whether this is a partial update (allows missing required fields) */
  partial?: boolean;

  /** Additional context (e.g., request, user, view, backend) */
  context?: Record<string, unknown>;

  /** Whether to process many instances */
  many?: boolean;

  /** Whether this nested serializer field is required (default: true) */
  required?: boolean;

  /** Whether this nested serializer field is read-only (default: false) */
  readOnly?: boolean;

  /** Whether this nested serializer field is write-only (default: false) */
  writeOnly?: boolean;

  /** Whether explicit `null` is accepted for a nested serializer (default: false) */
  allowNull?: boolean;

  /** Default value when omitted as a nested serializer field */
  default?: unknown;

  /** Source attribute name on the parent object (supports dot notation) */
  source?: string;

  /** Whether an empty array is accepted when `many: true` (default: true) */
  allowEmpty?: boolean;
}

/**
 * Field definition for declarative serializers.
 */
export interface FieldDefinition {
  field: SerializerField | Serializer;
  source?: string;
}

/** Union type for any entry in `serializer.fields` (scalar field or nested serializer). */
export type SerializerFieldOrNested = SerializerField | Serializer;

// ============================================================================
// Serializer Class
// ============================================================================

/**
 * Base Serializer class.
 *
 * Provides a framework for validating input data (synchronously via
 * `isValid()` or asynchronously via `isValidAsync()`), serializing output data
 * (`data` / `toRepresentation()`), nesting child serializers, and saving
 * instances (`save(extra)`).
 */
export class Serializer {
  /** Raw input data passed to the serializer for validation. */
  protected readonly initialData?: Record<string, unknown>;
  /** Existing instance being serialized or updated. */
  protected readonly instance?: unknown;
  /** Whether validation should allow omitted fields. */
  protected readonly partial: boolean;
  /** Additional serializer context such as request/view/backend information. */
  protected readonly context: Record<string, unknown>;
  /** Whether the serializer represents a collection rather than one object. */
  readonly many: boolean;

  // Field-compatible metadata (used when this Serializer is nested inside another Serializer)
  /** Whether this nested serializer field is required (default: true). */
  readonly required: boolean;
  /** Whether this nested serializer field is read-only (default: false). */
  readonly readOnly: boolean;
  /** Whether this nested serializer field is write-only (default: false). */
  readonly writeOnly: boolean;
  /** Whether explicit `null` is accepted (default: false). */
  readonly allowNull: boolean;
  /** Default value when omitted as a nested field. */
  readonly defaultValue?: unknown;
  /** Source attribute name on the parent object. */
  readonly source?: string;
  /** Whether an empty list is allowed when `many: true`. */
  readonly allowEmpty: boolean;

  private _validatedData?: Record<string, unknown>;
  private _errors?: ValidationErrors;
  private _isValidated = false;
  private _filesUploaded = false;
  private _fields?: Record<string, SerializerFieldOrNested>;
  private _savedInstance?: unknown;

  /**
   * Create a serializer instance.
   *
   * @param options Input data, existing instance, nested field options, and context.
   */
  constructor(options: SerializerOptions = {}) {
    this.initialData = options.data;
    this.instance = options.instance;
    this.partial = options.partial ?? false;
    this.context = options.context ?? {};
    this.many = options.many ?? false;
    this.required = options.required ?? true;
    this.readOnly = options.readOnly ?? false;
    this.writeOnly = options.writeOnly ?? false;
    this.allowNull = options.allowNull ?? false;
    this.defaultValue = options.default;
    this.source = options.source;
    this.allowEmpty = options.allowEmpty ?? true;
  }

  /**
   * Check whether this serializer (when used as a nested field) has a default value.
   */
  hasDefault(): boolean {
    return this.defaultValue !== undefined;
  }

  /**
   * Get the default value configured for this nested serializer field.
   */
  getDefault(): unknown {
    return this.defaultValue;
  }

  // ==========================================================================
  // Field Definition Methods
  // ==========================================================================

  /**
   * Define the fields for this serializer programmatically.
   */
  protected getFieldDefinitions(): Record<string, SerializerFieldOrNested> {
    return {};
  }

  /**
   * Collect fields and nested serializers defined as class properties.
   */
  private collectDeclarativeFields(): Record<string, SerializerFieldOrNested> {
    const fields: Record<string, SerializerFieldOrNested> = {};
    const propertyNames = Object.getOwnPropertyNames(this);

    for (const name of propertyNames) {
      const value = (this as Record<string, unknown>)[name];

      if (value instanceof SerializerField || value instanceof Serializer) {
        fields[name] = value;
      } else if (
        value &&
        typeof value === "object" &&
        "validate" in value &&
        "toRepresentation" in value
      ) {
        fields[name] = value as SerializerField;
      }
    }

    return fields;
  }

  // ==========================================================================
  // Field Access
  // ==========================================================================

  /**
   * Get the fields (and nested serializers) for this serializer.
   */
  get fields(): Record<string, SerializerFieldOrNested> {
    if (!this._fields) {
      const definedFields = this.getFieldDefinitions();
      const declarativeFields = this.collectDeclarativeFields();
      this._fields = { ...definedFields, ...declarativeFields };
    }
    return this._fields;
  }

  // ==========================================================================
  // Synchronous Validation
  // ==========================================================================

  /**
   * Synchronously check if the input data is valid.
   *
   * Use {@link isValidAsync} when using async field/object validators
   * (`async validate_<field>()`, `async validate()`) or `FileField`/`ImageField`
   * uploads.
   *
   * @param raiseException - If true, throws {@link SerializerValidationError} on failure.
   * @returns `true` if valid, `false` otherwise.
   */
  isValid(raiseException = false): boolean {
    if (!this._isValidated) {
      this.runValidationSync();
    }

    if (
      raiseException &&
      this._errors &&
      Object.keys(this._errors).length > 0
    ) {
      throw new SerializerValidationError(this._errors);
    }

    return !this._errors || Object.keys(this._errors).length === 0;
  }

  /**
   * Synchronously run validation on `initialData`.
   */
  private runValidationSync(): void {
    this._isValidated = true;
    this._errors = {};
    this._validatedData = {};

    if (!this.initialData) {
      if (!this.partial) {
        for (const [fieldName, field] of Object.entries(this.fields)) {
          if (field.required && !field.readOnly && !field.hasDefault()) {
            this._errors[fieldName] = ["This field is required."];
          }
        }
      }
      return;
    }

    for (const [fieldName, field] of Object.entries(this.fields)) {
      if (field.readOnly) {
        continue;
      }

      const value = this.initialData[fieldName];

      if (this.partial && value === undefined) {
        continue;
      }

      let fieldValid = false;
      let fieldValue: unknown;
      let fieldError: ValidationErrorDetail | undefined;

      if (field instanceof Serializer) {
        const nestedResult = this.validateNestedSync(field, value);
        fieldValid = nestedResult.valid;
        fieldValue = nestedResult.value;
        fieldError = nestedResult.errors;
      } else {
        const result = field.validate(value);
        fieldValid = result.valid;
        fieldValue = result.value;
        fieldError = result.errors;
      }

      if (!fieldValid) {
        this._errors[fieldName] = fieldError ?? ["Invalid value."];
      } else {
        const validateMethod = this.getFieldValidator(fieldName);
        if (validateMethod) {
          try {
            const validatedValue = validateMethod.call(this, fieldValue);
            if (validatedValue instanceof Promise) {
              throw new Error(
                `Async field validator for "${fieldName}" cannot be executed by synchronous isValid(). Use await serializer.isValidAsync() instead.`,
              );
            }
            this._validatedData[fieldName] = validatedValue;
          } catch (error) {
            if (!this.captureFieldError(fieldName, error)) {
              throw error;
            }
          }
        } else {
          this._validatedData[fieldName] = fieldValue;
        }
      }
    }

    if (Object.keys(this._errors).length === 0) {
      try {
        const objectValidated = this.validate(this._validatedData);
        if (objectValidated instanceof Promise) {
          throw new Error(
            "Async validate() cannot be executed by synchronous isValid(). Use await serializer.isValidAsync() instead.",
          );
        }
        this._validatedData = objectValidated;
      } catch (error) {
        if (!this.captureObjectError(error)) {
          throw error;
        }
      }
    }
  }

  // ==========================================================================
  // Asynchronous Validation (with Async Validators & FileField Uploads)
  // ==========================================================================

  /**
   * Asynchronously validate input data, awaiting async field/object validators,
   * nested serializers, and performing async `FileField`/`ImageField` uploads
   * via `@alexi/core/storage` once validation succeeds.
   *
   * @param raiseException - If true, throws {@link SerializerValidationError} on failure.
   * @returns `true` if valid, `false` otherwise.
   */
  async isValidAsync(raiseException = false): Promise<boolean> {
    if (!this._isValidated) {
      await this.runValidationAsync();
    } else if (
      !this._filesUploaded &&
      (!this._errors || Object.keys(this._errors).length === 0)
    ) {
      await this.uploadFileFields();
    }

    if (
      raiseException &&
      this._errors &&
      Object.keys(this._errors).length > 0
    ) {
      throw new SerializerValidationError(this._errors);
    }

    return !this._errors || Object.keys(this._errors).length === 0;
  }

  /**
   * Run full async validation on `initialData`.
   */
  private async runValidationAsync(): Promise<void> {
    this._isValidated = true;
    this._errors = {};
    this._validatedData = {};

    if (!this.initialData) {
      if (!this.partial) {
        for (const [fieldName, field] of Object.entries(this.fields)) {
          if (field.required && !field.readOnly && !field.hasDefault()) {
            this._errors[fieldName] = ["This field is required."];
          }
        }
      }
      return;
    }

    for (const [fieldName, field] of Object.entries(this.fields)) {
      if (field.readOnly) {
        continue;
      }

      const value = this.initialData[fieldName];

      if (this.partial && value === undefined) {
        continue;
      }

      let fieldValid = false;
      let fieldValue: unknown;
      let fieldError: ValidationErrorDetail | undefined;

      if (field instanceof Serializer) {
        const nestedResult = await this.validateNestedAsync(field, value);
        fieldValid = nestedResult.valid;
        fieldValue = nestedResult.value;
        fieldError = nestedResult.errors;
      } else {
        const result = field.validate(value);
        fieldValid = result.valid;
        fieldValue = result.value;
        fieldError = result.errors;
      }

      if (!fieldValid) {
        this._errors[fieldName] = fieldError ?? ["Invalid value."];
      } else {
        const validateMethod = this.getFieldValidator(fieldName);
        if (validateMethod) {
          try {
            const validatedValue = await validateMethod.call(this, fieldValue);
            this._validatedData[fieldName] = validatedValue;
          } catch (error) {
            if (!this.captureFieldError(fieldName, error)) {
              throw error;
            }
          }
        } else {
          this._validatedData[fieldName] = fieldValue;
        }
      }
    }

    if (Object.keys(this._errors).length === 0) {
      try {
        this._validatedData = await this.validate(this._validatedData);
      } catch (error) {
        if (!this.captureObjectError(error)) {
          throw error;
        }
      }
    }

    // Only upload files after all field and object validation passes so invalid
    // payloads never leave orphaned files in storage.
    if (Object.keys(this._errors).length === 0) {
      await this.uploadFileFields();
    }
  }

  /**
   * Upload any validated `File` instances on `FileField`/`ImageField` (or
   * `ListField` of `FileField`) via `@alexi/core/storage`, replacing them in
   * `_validatedData` with their persisted storage path strings.
   */
  private async uploadFileFields(): Promise<void> {
    if (this._filesUploaded || !this._validatedData) {
      return;
    }
    this._filesUploaded = true;

    for (const [fieldName, field] of Object.entries(this.fields)) {
      if (!(fieldName in this._validatedData)) {
        continue;
      }
      const value = this._validatedData[fieldName];

      if (field instanceof FileField && value instanceof File) {
        this._validatedData[fieldName] = await field.runAsync(value);
      } else if (
        field instanceof ListField &&
        field.child instanceof FileField &&
        Array.isArray(value)
      ) {
        const childFileField = field.child;
        this._validatedData[fieldName] = await Promise.all(
          value.map((item) =>
            item instanceof File ? childFileField.runAsync(item) : item
          ),
        );
      }
    }
  }

  // ==========================================================================
  // Nested Serializer Validation Helpers
  // ==========================================================================

  private cloneNestedSerializer(
    template: Serializer,
    options: SerializerOptions,
  ): Serializer {
    const Ctor = template.constructor as new (
      opts?: SerializerOptions,
    ) => Serializer;
    return new Ctor({
      ...options,
      context: { ...template.context, ...this.context },
    });
  }

  private validateNestedSync(
    nestedField: Serializer,
    value: unknown,
  ): {
    valid: boolean;
    value?: unknown;
    errors?: ValidationErrorDetail;
  } {
    if (value === null) {
      if (nestedField.allowNull) {
        return { valid: true, value: null };
      }
      return { valid: false, errors: ["This field may not be null."] };
    }

    if (value === undefined) {
      if (nestedField.hasDefault()) {
        return { valid: true, value: nestedField.getDefault() };
      }
      if (!nestedField.required) {
        return { valid: true, value: nestedField.allowNull ? null : undefined };
      }
      return { valid: false, errors: ["This field is required."] };
    }

    if (nestedField.many) {
      if (!Array.isArray(value)) {
        return { valid: false, errors: ["Expected a list of items."] };
      }
      if (value.length === 0 && !nestedField.allowEmpty) {
        return { valid: false, errors: ["This list may not be empty."] };
      }

      const validatedItems: unknown[] = [];
      const itemErrors: Array<ValidationErrors | string[]> = [];
      let hasError = false;

      for (const item of value) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          hasError = true;
          itemErrors.push(["Expected an object."]);
          continue;
        }
        const child = this.cloneNestedSerializer(nestedField, {
          data: item as Record<string, unknown>,
          partial: this.partial,
        });
        if (!child.isValid()) {
          hasError = true;
          itemErrors.push(child.errors);
        } else {
          itemErrors.push({});
          validatedItems.push(child.validatedData);
        }
      }

      if (hasError) {
        return { valid: false, errors: itemErrors };
      }
      return { valid: true, value: validatedItems };
    }

    if (typeof value !== "object" || Array.isArray(value)) {
      return { valid: false, errors: ["Expected an object."] };
    }

    const child = this.cloneNestedSerializer(nestedField, {
      data: value as Record<string, unknown>,
      partial: this.partial,
    });
    if (!child.isValid()) {
      return { valid: false, errors: child.errors };
    }
    return { valid: true, value: child.validatedData };
  }

  private async validateNestedAsync(
    nestedField: Serializer,
    value: unknown,
  ): Promise<{
    valid: boolean;
    value?: unknown;
    errors?: ValidationErrorDetail;
  }> {
    if (value === null) {
      if (nestedField.allowNull) {
        return { valid: true, value: null };
      }
      return { valid: false, errors: ["This field may not be null."] };
    }

    if (value === undefined) {
      if (nestedField.hasDefault()) {
        return { valid: true, value: nestedField.getDefault() };
      }
      if (!nestedField.required) {
        return { valid: true, value: nestedField.allowNull ? null : undefined };
      }
      return { valid: false, errors: ["This field is required."] };
    }

    if (nestedField.many) {
      if (!Array.isArray(value)) {
        return { valid: false, errors: ["Expected a list of items."] };
      }
      if (value.length === 0 && !nestedField.allowEmpty) {
        return { valid: false, errors: ["This list may not be empty."] };
      }

      const validatedItems: unknown[] = [];
      const itemErrors: Array<ValidationErrors | string[]> = [];
      let hasError = false;

      for (const item of value) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          hasError = true;
          itemErrors.push(["Expected an object."]);
          continue;
        }
        const child = this.cloneNestedSerializer(nestedField, {
          data: item as Record<string, unknown>,
          partial: this.partial,
        });
        if (!(await child.isValidAsync())) {
          hasError = true;
          itemErrors.push(child.errors);
        } else {
          itemErrors.push({});
          validatedItems.push(child.validatedData);
        }
      }

      if (hasError) {
        return { valid: false, errors: itemErrors };
      }
      return { valid: true, value: validatedItems };
    }

    if (typeof value !== "object" || Array.isArray(value)) {
      return { valid: false, errors: ["Expected an object."] };
    }

    const child = this.cloneNestedSerializer(nestedField, {
      data: value as Record<string, unknown>,
      partial: this.partial,
    });
    if (!(await child.isValidAsync())) {
      return { valid: false, errors: child.errors };
    }
    return { valid: true, value: child.validatedData };
  }

  // ==========================================================================
  // Validator Lookup & Error Capture Helpers
  // ==========================================================================

  /**
   * Look up a field-specific validator method (`validate_<fieldName>` or
   * camelCase `validate<FieldName>`).
   */
  private getFieldValidator(
    fieldName: string,
  ): ((value: unknown) => unknown | Promise<unknown>) | null {
    const self = this as unknown as Record<string, unknown>;
    const snakeName = `validate_${fieldName}`;
    if (typeof self[snakeName] === "function") {
      return self[snakeName] as (value: unknown) => unknown | Promise<unknown>;
    }
    if (fieldName.length > 0) {
      const camelName = `validate${fieldName.charAt(0).toUpperCase()}${
        fieldName.slice(1)
      }`;
      if (typeof self[camelName] === "function") {
        return self[camelName] as (
          value: unknown,
        ) => unknown | Promise<unknown>;
      }
    }
    return null;
  }

  private captureFieldError(fieldName: string, error: unknown): boolean {
    if (error instanceof FieldValidationError) {
      this._errors![fieldName] = [error.message];
      return true;
    }
    if (error instanceof ValidationError) {
      if (typeof error.detail === "string") {
        this._errors![fieldName] = [error.detail];
      } else if (Array.isArray(error.detail)) {
        this._errors![fieldName] = error.detail as string[];
      } else {
        this._errors![fieldName] = error.detail as ValidationErrors;
      }
      return true;
    }
    if (error instanceof CoreValidationError) {
      this._errors![fieldName] = error.messages;
      return true;
    }
    return false;
  }

  private captureObjectError(error: unknown): boolean {
    if (error instanceof ValidationError) {
      if (error.fieldErrors) {
        this._errors = { ...this._errors, ...error.fieldErrors };
      } else if (typeof error.detail === "string") {
        this._errors!["nonFieldErrors"] = [error.detail];
      } else if (Array.isArray(error.detail)) {
        this._errors!["nonFieldErrors"] = error.detail as string[];
      } else {
        this._errors = {
          ...this._errors,
          ...(error.detail as ValidationErrors),
        };
      }
      return true;
    }
    if (error instanceof FieldValidationError) {
      this._errors!["nonFieldErrors"] = [error.message];
      return true;
    }
    if (error instanceof CoreValidationError) {
      for (const [k, msgs] of Object.entries(error.errorDict)) {
        const key = k === "__all__" ? "nonFieldErrors" : k;
        this._errors![key] = msgs;
      }
      return true;
    }
    return false;
  }

  /**
   * Object-level validation hook (sync or async).
   *
   * Override to add cross-field or database-backed validation.
   */
  protected validate(
    data: Record<string, unknown>,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    return data;
  }

  /**
   * Get validation errors.
   */
  get errors(): ValidationErrors {
    if (!this._isValidated) {
      this.runValidationSync();
    }
    return this._errors ?? {};
  }

  /**
   * Get validated data.
   *
   * @throws Error if validation failed.
   */
  get validatedData(): Record<string, unknown> {
    if (!this._isValidated) {
      this.isValid(true);
    }
    if (!this._validatedData || Object.keys(this._errors ?? {}).length > 0) {
      throw new Error("Cannot access validatedData when validation failed.");
    }
    return this._validatedData;
  }

  // ==========================================================================
  // Serialization
  // ==========================================================================

  /**
   * Get serialized data for output (sync version).
   *
   * For async `SerializerMethodField`, `FileField` storage URL resolution, or
   * lazy ORM `ForeignKey` nested serializers, use `await toRepresentation()`.
   */
  get data(): Record<string, unknown> {
    const target = this._savedInstance ?? this.instance;

    if (this.many && Array.isArray(target)) {
      return target.map((item) =>
        this.serializeInstanceSync(item)
      ) as unknown as Record<string, unknown>;
    }

    if (target) {
      return this.serializeInstanceSync(target);
    }

    if (this._validatedData) {
      return this._validatedData;
    }

    return {};
  }

  /**
   * Serialize a single instance synchronously.
   */
  protected serializeInstanceSync(instance: unknown): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const obj = instance as Record<string, unknown>;

    for (const [fieldName, field] of Object.entries(this.fields)) {
      if (field.writeOnly) {
        continue;
      }

      let value: unknown;

      if (field instanceof SerializerMethodField) {
        const defaultMethodName = `get${fieldName.charAt(0).toUpperCase()}${
          fieldName.slice(1)
        }`;
        const methodName = field.methodName ?? defaultMethodName;
        const method = (this as unknown as Record<string, unknown>)[methodName];
        if (typeof method === "function") {
          value = method.call(this, instance);
        }
      } else if (field instanceof Serializer) {
        const sourceName = field.source ?? fieldName;
        const raw = this.getAttributeValueForNestedSync(obj, sourceName);
        if (raw === null || raw === undefined) {
          value = null;
        } else if (field.many && Array.isArray(raw)) {
          const child = this.cloneNestedSerializer(field, {
            instance: raw,
            many: true,
          });
          value = raw.map((item) => child.serializeInstanceSync(item));
        } else {
          const child = this.cloneNestedSerializer(field, { instance: raw });
          value = child.serializeInstanceSync(raw);
        }
      } else {
        const sourceName = field.source ?? fieldName;
        value = this.getAttributeValue(obj, sourceName);

        if (value !== undefined && value !== null) {
          value = field.toRepresentation(value);
        }
      }

      result[fieldName] = value ?? null;
    }

    return result;
  }

  /**
   * Asynchronously serialize an instance to its output representation.
   *
   * Supports async `SerializerMethodField`, async `FileField`/`ImageField` URL
   * resolution via `@alexi/core/storage`, and nested `Serializer` /
   * `ModelSerializer` fields (including single, `many: true`, loaded or lazy
   * ORM relations).
   */
  async toRepresentation(instance: unknown): Promise<Record<string, unknown>> {
    return await this.serializeInstanceAsync(instance);
  }

  /**
   * Asynchronously serialize a single instance.
   */
  protected async serializeInstanceAsync(
    instance: unknown,
  ): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {};
    const obj = instance as Record<string, unknown>;

    for (const [fieldName, field] of Object.entries(this.fields)) {
      if (field.writeOnly) {
        continue;
      }

      let value: unknown;

      if (field instanceof SerializerMethodField) {
        value = await this.getMethodFieldValueAsync(fieldName, field, instance);
      } else if (field instanceof Serializer) {
        const sourceName = field.source ?? fieldName;
        const raw = await this.getAttributeValueForNestedAsync(
          obj,
          sourceName,
          field.many,
        );
        if (raw === null || raw === undefined) {
          value = null;
        } else if (field.many && Array.isArray(raw)) {
          const child = this.cloneNestedSerializer(field, {
            instance: raw,
            many: true,
          });
          value = await Promise.all(
            raw.map((item) => child.toRepresentation(item)),
          );
        } else {
          const child = this.cloneNestedSerializer(field, { instance: raw });
          value = await child.toRepresentation(raw);
        }
      } else {
        const sourceName = field.source ?? fieldName;
        value = this.getAttributeValue(obj, sourceName);

        if (value !== undefined && value !== null) {
          value = await field.toRepresentationAsync(value);
        }
      }

      result[fieldName] = value ?? null;
    }

    return result;
  }

  /**
   * Get value for a `SerializerMethodField` (sync or async method).
   */
  private async getMethodFieldValueAsync(
    fieldName: string,
    field: SerializerMethodField,
    instance: unknown,
  ): Promise<unknown> {
    const defaultMethodName = `get${fieldName.charAt(0).toUpperCase()}${
      fieldName.slice(1)
    }`;
    const methodName = field.methodName ?? defaultMethodName;

    const method = (this as unknown as Record<string, unknown>)[methodName];

    if (typeof method !== "function") {
      throw new Error(
        `SerializerMethodField "${fieldName}" requires method "${methodName}" on the serializer.`,
      );
    }

    const result = method.call(this, instance);
    return result instanceof Promise ? await result : result;
  }

  /**
   * Check whether a value is an Alexi ORM `ForeignKey` field.
   */
  private isForeignKeyField(value: unknown): boolean {
    return (
      value !== null &&
      typeof value === "object" &&
      "id" in value &&
      "fetch" in value &&
      typeof (value as Record<string, unknown>).fetch === "function"
    );
  }

  /**
   * Extract the scalar value from a regular ORM Field or ForeignKey.
   */
  private getFieldValue(value: unknown): unknown {
    if (this.isForeignKeyField(value)) {
      return (value as { id: unknown }).id;
    }

    if (value && typeof value === "object" && "get" in value) {
      return (value as { get: () => unknown }).get();
    }

    return value;
  }

  /**
   * Extract an attribute value for a nested serializer (sync).
   * If the attribute is a loaded ORM ForeignKey, unwraps the loaded model instance.
   */
  private getAttributeValueForNestedSync(
    obj: Record<string, unknown>,
    attrName: string,
  ): unknown {
    const parts = attrName.split(".");
    let current: unknown = obj;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }
      const next = (current as Record<string, unknown>)[part];
      if (this.isForeignKeyField(next)) {
        const fk = next as {
          id: unknown;
          isLoaded?: () => boolean;
          get: () => unknown;
        };
        if (fk.isLoaded?.()) {
          current = fk.get();
        } else {
          current = fk.id ?? null;
        }
      } else if (next && typeof next === "object" && "get" in next) {
        current = (next as { get: () => unknown }).get();
      } else {
        current = next;
      }
    }

    return current;
  }

  /**
   * Extract an attribute value for a nested serializer (async).
   * Automatically resolves loaded or lazy ORM ForeignKeys and Related/M2M managers.
   */
  private async getAttributeValueForNestedAsync(
    obj: Record<string, unknown>,
    attrName: string,
    many: boolean,
  ): Promise<unknown> {
    const parts = attrName.split(".");
    let current: unknown = obj;

    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }
      const next = (current as Record<string, unknown>)[part];
      if (this.isForeignKeyField(next)) {
        const fk = next as {
          id: unknown;
          isLoaded?: () => boolean;
          get: () => unknown;
          fetch: () => Promise<unknown>;
        };
        if (fk.isLoaded?.()) {
          current = fk.get();
        } else if (fk.id !== null && fk.id !== undefined) {
          current = await fk.fetch();
        } else {
          current = null;
        }
      } else if (
        many &&
        next &&
        typeof next === "object" &&
        "all" in next &&
        typeof (next as { all: unknown }).all === "function"
      ) {
        const qs = (next as {
          all: () => { fetch: () => Promise<{ array: () => unknown[] }> };
        }).all();
        const fetched = await qs.fetch();
        current = fetched.array();
      } else if (
        many &&
        next &&
        typeof next === "object" &&
        "fetch" in next &&
        typeof (next as { fetch: unknown }).fetch === "function"
      ) {
        const fetched = await (next as {
          fetch: () => Promise<{ array?: () => unknown[] } | unknown[]>;
        }).fetch();
        current = Array.isArray(fetched)
          ? fetched
          : (typeof fetched?.array === "function" ? fetched.array() : fetched);
      } else if (next && typeof next === "object" && "get" in next) {
        current = (next as { get: () => unknown }).get();
      } else {
        current = next;
      }
    }

    return current;
  }

  /**
   * Get an attribute value from an object (supports dot notation, ORM Fields,
   * and ForeignKey fields).
   */
  protected getAttributeValue(
    obj: Record<string, unknown>,
    attrName: string,
  ): unknown {
    if (attrName.includes(".")) {
      const parts = attrName.split(".");
      let current: unknown = obj;

      for (const part of parts) {
        if (current === null || current === undefined) {
          return undefined;
        }

        const currentObj = current as Record<string, unknown>;
        let value = currentObj[part];
        value = this.getFieldValue(value);
        current = value;
      }

      return current;
    }

    const value = obj[attrName];
    return this.getFieldValue(value);
  }

  // ==========================================================================
  // Persistence Lifecycle (create / update / save)
  // ==========================================================================

  /**
   * Create and save a new instance.
   */
  async create(
    _validatedData: Record<string, unknown>,
  ): Promise<unknown> {
    throw new Error("create() must be implemented in subclass.");
  }

  /**
   * Update an existing instance.
   */
  async update(
    _instance: unknown,
    _validatedData: Record<string, unknown>,
  ): Promise<unknown> {
    throw new Error("update() must be implemented in subclass.");
  }

  /**
   * Persist the serializer by calling `create()` or `update()`.
   *
   * Mirrors DRF's `serializer.save(**kwargs)`: any extra key-value pairs passed
   * in `extra` are merged on top of `validatedData` (e.g.
   * `await serializer.save({ ownerId: context.user.id })`).
   *
   * @param extra Optional extra field values to merge into validated data.
   */
  async save(extra?: Record<string, unknown>): Promise<unknown> {
    await this.isValidAsync(true);

    const payload: Record<string, unknown> = extra
      ? { ...this.validatedData, ...extra }
      : { ...this.validatedData };

    if (this.instance) {
      this._savedInstance = await this.update(this.instance, payload);
      return this._savedInstance;
    }

    this._savedInstance = await this.create(payload);
    return this._savedInstance;
  }
}

// ============================================================================
// Errors
// ============================================================================

/**
 * Error thrown when a custom field validator (`validate_<field>`) fails.
 */
export class FieldValidationError extends ValidationError {
  constructor(message: string) {
    super(message);
    this.name = "FieldValidationError";
  }
}

/**
 * Error thrown when serializer validation fails (`isValid(true)` / `isValidAsync(true)`).
 *
 * Extends {@link ValidationError} (`400 Bad Request`) so it is handled
 * automatically by the centralized {@link exceptionHandler}.
 */
export class SerializerValidationError extends ValidationError {
  /** Structured validation errors returned by the serializer. */
  readonly errors: ValidationErrors;

  constructor(errors: ValidationErrors) {
    super(errors);
    this.name = "SerializerValidationError";
    this.errors = errors;
  }
}
