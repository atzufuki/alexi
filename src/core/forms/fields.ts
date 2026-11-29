/**
 * Alexi Forms - Form Fields
 *
 * Mirrors `django.forms.fields`. Each field handles coercion (`toValue`),
 * validation (`validate` + `runValidators`), HTML widget defaults, and error
 * reporting via {@link ValidationError}.
 *
 * Pure TypeScript — works in Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/forms/fields
 */

import { ValidationError } from "../exceptions/mod.ts";
import {
  CheckboxInput,
  type ChoiceOption,
  DateInput,
  DateTimeInput,
  EmailInput,
  FileInput,
  NumberInput,
  Select,
  SelectMultiple,
  Textarea,
  TextInput,
  URLInput,
  type Widget,
  type WidgetAttrs,
} from "./widgets.ts";

// =============================================================================
// Types
// =============================================================================

export type FormValidator<T> = (value: T) => void;

export interface FormFieldOptions<T> {
  /** Whether a non-empty value is required. @default true */
  required?: boolean;
  /** Human-readable label (auto-generated from field name if omitted). */
  label?: string;
  /** Default / initial value for unbound forms. */
  initial?: T | (() => T);
  /** Help text displayed alongside the field. */
  helpText?: string;
  /** Custom widget instance overriding the field's default widget. */
  widget?: Widget;
  /** Whether the input is disabled (ignores submitted value). @default false */
  disabled?: boolean;
  /** Custom error message overrides keyed by error code (e.g. `"required"`, `"invalid"`). */
  errorMessages?: Record<string, string>;
  /** Additional validator functions (throw `ValidationError` on failure). */
  validators?: FormValidator<T>[];
}

// =============================================================================
// Base FormField
// =============================================================================

const DEFAULT_ERROR_MESSAGES: Record<string, string> = {
  required: "This field is required.",
  invalid: "Enter a valid value.",
};

/**
 * Abstract base class for all form fields.
 *
 * Mirrors `django.forms.Field`.
 */
export abstract class FormField<T> {
  required: boolean;
  label?: string;
  initial?: T | (() => T);
  helpText: string;
  widget: Widget;
  disabled: boolean;
  errorMessages: Record<string, string>;
  validators: FormValidator<T>[];

  constructor(options: FormFieldOptions<T> = {}, defaultWidget?: Widget) {
    this.required = options.required ?? true;
    this.label = options.label;
    this.initial = options.initial;
    this.helpText = options.helpText ?? "";
    this.widget = options.widget ?? defaultWidget ?? new TextInput();
    this.disabled = options.disabled ?? false;
    this.errorMessages = {
      ...DEFAULT_ERROR_MESSAGES,
      ...(options.errorMessages ?? {}),
    };
    this.validators = [...(options.validators ?? [])];
  }

  /** Return `true` if `value` should be treated as empty/blank. */
  isEmptyValue(value: unknown): boolean {
    if (value === null || value === undefined || value === "") return true;
    if (Array.isArray(value) && value.length === 0) return true;
    return false;
  }

  /** Return the resolved initial value (evaluating factory functions). */
  getInitial(): unknown {
    return typeof this.initial === "function"
      ? (this.initial as () => T)()
      : this.initial;
  }

  /**
   * Coerce raw input (typically a string from form submission) into the target
   * TypeScript value type `T | null`.
   */
  abstract toValue(value: unknown): T | null;

  /**
   * Validate a coerced value (default: enforces `required`).
   */
  validate(value: T | null): void {
    if (this.required && this.isEmptyValue(value)) {
      throw new ValidationError(this.errorMessages.required);
    }
  }

  /**
   * Run all custom validators against non-empty coerced values.
   */
  runValidators(value: T | null): void {
    if (this.isEmptyValue(value) || value === null) return;
    const errors: string[] = [];
    for (const validator of this.validators) {
      try {
        validator(value);
      } catch (err) {
        if (err instanceof ValidationError) {
          errors.push(...err.messages);
        } else {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
    }
    if (errors.length > 0) {
      throw new ValidationError(errors);
    }
  }

  /**
   * Full field cleaning pipeline: `toValue()` -> `validate()` -> `runValidators()`.
   */
  clean(value: unknown): T | null {
    const coerced = this.toValue(value);
    this.validate(coerced);
    this.runValidators(coerced);
    return coerced;
  }

  /**
   * Extra HTML attributes contributed by this field to its widget (e.g.
   * `required`, `maxlength`, `min`, `max`).
   */
  widgetAttrs(_widget: Widget): WidgetAttrs {
    const attrs: WidgetAttrs = {};
    if (this.required && !this.widget.isHidden) {
      attrs.required = true;
    }
    if (this.disabled) {
      attrs.disabled = true;
    }
    return attrs;
  }
}

// =============================================================================
// String Fields: CharField, EmailField, URLField, SlugField, UUIDField
// =============================================================================

export interface CharFieldOptions extends FormFieldOptions<string> {
  minLength?: number;
  maxLength?: number;
  /** Strip leading/trailing whitespace before validation. @default true */
  strip?: boolean;
  /** Value returned when input is empty and `required` is `false`. @default "" */
  emptyValue?: string | null;
}

export class CharField extends FormField<string> {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly strip: boolean;
  readonly emptyValue: string | null;

  constructor(options: CharFieldOptions = {}, defaultWidget?: Widget) {
    super(
      {
        ...options,
        errorMessages: {
          minLength: `Ensure this value has at least ${
            options.minLength ?? 0
          } characters.`,
          maxLength: `Ensure this value has at most ${
            options.maxLength ?? 0
          } characters.`,
          ...(options.errorMessages ?? {}),
        },
      },
      defaultWidget ?? new TextInput(),
    );
    this.minLength = options.minLength;
    this.maxLength = options.maxLength;
    this.strip = options.strip ?? true;
    this.emptyValue = options.emptyValue !== undefined
      ? options.emptyValue
      : "";
  }

  override toValue(value: unknown): string | null {
    if (this.isEmptyValue(value)) {
      return this.emptyValue;
    }
    let str = String(value);
    if (this.strip) {
      str = str.trim();
    }
    if (str === "") {
      return this.emptyValue;
    }
    return str;
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    if (this.minLength !== undefined && value.length < this.minLength) {
      throw new ValidationError(this.errorMessages.minLength);
    }
    if (this.maxLength !== undefined && value.length > this.maxLength) {
      throw new ValidationError(this.errorMessages.maxLength);
    }
  }

  override widgetAttrs(widget: Widget): WidgetAttrs {
    const attrs = super.widgetAttrs(widget);
    if (this.maxLength !== undefined) {
      attrs.maxlength = this.maxLength;
    }
    if (this.minLength !== undefined) {
      attrs.minlength = this.minLength;
    }
    return attrs;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class EmailField extends CharField {
  constructor(options: CharFieldOptions = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a valid email address.",
          ...(options.errorMessages ?? {}),
        },
      },
      new EmailInput(),
    );
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    if (!EMAIL_RE.test(value)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
  }
}

export class URLField extends CharField {
  constructor(options: CharFieldOptions = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a valid URL.",
          ...(options.errorMessages ?? {}),
        },
      },
      new URLInput(),
    );
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new ValidationError(this.errorMessages.invalid);
      }
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError(this.errorMessages.invalid);
    }
  }
}

const SLUG_RE = /^[-a-zA-Z0-9_]+$/;

export class SlugField extends CharField {
  constructor(options: CharFieldOptions = {}) {
    super({
      ...options,
      errorMessages: {
        invalid:
          "Enter a valid 'slug' consisting of letters, numbers, underscores or hyphens.",
        ...(options.errorMessages ?? {}),
      },
    });
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    if (!SLUG_RE.test(value)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
  }
}

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export class UUIDField extends CharField {
  constructor(options: CharFieldOptions = {}) {
    super({
      ...options,
      errorMessages: {
        invalid: "Enter a valid UUID.",
        ...(options.errorMessages ?? {}),
      },
    });
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    if (!UUID_RE.test(value)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
  }
}

// =============================================================================
// Numeric Fields: IntegerField, FloatField, DecimalField
// =============================================================================

export interface NumericFieldOptions extends FormFieldOptions<number> {
  minValue?: number;
  maxValue?: number;
}

export class IntegerField extends FormField<number> {
  readonly minValue?: number;
  readonly maxValue?: number;

  constructor(options: NumericFieldOptions = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a whole number.",
          minValue: `Ensure this value is greater than or equal to ${
            options.minValue ?? 0
          }.`,
          maxValue: `Ensure this value is less than or equal to ${
            options.maxValue ?? 0
          }.`,
          ...(options.errorMessages ?? {}),
        },
      },
      new NumberInput(),
    );
    this.minValue = options.minValue;
    this.maxValue = options.maxValue;
  }

  override toValue(value: unknown): number | null {
    if (this.isEmptyValue(value)) return null;
    if (typeof value === "number") {
      if (!Number.isInteger(value)) {
        throw new ValidationError(this.errorMessages.invalid);
      }
      return value;
    }
    const str = String(value).trim();
    if (!/^-?\d+$/.test(str)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    const num = Number(str);
    if (!Number.isSafeInteger(num)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    return num;
  }

  override validate(value: number | null): void {
    super.validate(value);
    if (value === null) return;
    if (this.minValue !== undefined && value < this.minValue) {
      throw new ValidationError(this.errorMessages.minValue);
    }
    if (this.maxValue !== undefined && value > this.maxValue) {
      throw new ValidationError(this.errorMessages.maxValue);
    }
  }

  override widgetAttrs(widget: Widget): WidgetAttrs {
    const attrs = super.widgetAttrs(widget);
    if (this.minValue !== undefined) attrs.min = this.minValue;
    if (this.maxValue !== undefined) attrs.max = this.maxValue;
    return attrs;
  }
}

export class FloatField extends FormField<number> {
  readonly minValue?: number;
  readonly maxValue?: number;

  constructor(options: NumericFieldOptions = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a number.",
          minValue: `Ensure this value is greater than or equal to ${
            options.minValue ?? 0
          }.`,
          maxValue: `Ensure this value is less than or equal to ${
            options.maxValue ?? 0
          }.`,
          ...(options.errorMessages ?? {}),
        },
      },
      new NumberInput({ attrs: { step: "any" } }),
    );
    this.minValue = options.minValue;
    this.maxValue = options.maxValue;
  }

  override toValue(value: unknown): number | null {
    if (this.isEmptyValue(value)) return null;
    const num = typeof value === "number"
      ? value
      : Number(String(value).trim());
    if (!Number.isFinite(num)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    return num;
  }

  override validate(value: number | null): void {
    super.validate(value);
    if (value === null) return;
    if (this.minValue !== undefined && value < this.minValue) {
      throw new ValidationError(this.errorMessages.minValue);
    }
    if (this.maxValue !== undefined && value > this.maxValue) {
      throw new ValidationError(this.errorMessages.maxValue);
    }
  }

  override widgetAttrs(widget: Widget): WidgetAttrs {
    const attrs = super.widgetAttrs(widget);
    if (this.minValue !== undefined) attrs.min = this.minValue;
    if (this.maxValue !== undefined) attrs.max = this.maxValue;
    return attrs;
  }
}

export interface DecimalFieldOptions extends FormFieldOptions<string> {
  maxDigits?: number;
  decimalPlaces?: number;
  minValue?: number;
  maxValue?: number;
}

export class DecimalField extends FormField<string> {
  readonly maxDigits?: number;
  readonly decimalPlaces?: number;
  readonly minValue?: number;
  readonly maxValue?: number;

  constructor(options: DecimalFieldOptions = {}) {
    const step =
      options.decimalPlaces !== undefined && options.decimalPlaces > 0
        ? `0.${"0".repeat(options.decimalPlaces - 1)}1`
        : "any";
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a number.",
          maxDigits: `Ensure that there are no more than ${
            options.maxDigits ?? 0
          } digits in total.`,
          maxDecimalPlaces: `Ensure that there are no more than ${
            options.decimalPlaces ?? 0
          } decimal places.`,
          minValue: `Ensure this value is greater than or equal to ${
            options.minValue ?? 0
          }.`,
          maxValue: `Ensure this value is less than or equal to ${
            options.maxValue ?? 0
          }.`,
          ...(options.errorMessages ?? {}),
        },
      },
      new NumberInput({ attrs: { step } }),
    );
    this.maxDigits = options.maxDigits;
    this.decimalPlaces = options.decimalPlaces;
    this.minValue = options.minValue;
    this.maxValue = options.maxValue;
  }

  override toValue(value: unknown): string | null {
    if (this.isEmptyValue(value)) return null;
    const str = String(value).trim();
    if (!/^-?\d+(\.\d+)?$/.test(str)) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    return str;
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (value === null) return;
    const unsigned = value.replace(/^-/, "");
    const [intPart, fracPart = ""] = unsigned.split(".");
    const totalDigits = intPart.replace(/^0+(?=\d)/, "").length +
      fracPart.length;
    if (this.maxDigits !== undefined && totalDigits > this.maxDigits) {
      throw new ValidationError(this.errorMessages.maxDigits);
    }
    if (
      this.decimalPlaces !== undefined &&
      fracPart.length > this.decimalPlaces
    ) {
      throw new ValidationError(this.errorMessages.maxDecimalPlaces);
    }
    const num = Number(value);
    if (this.minValue !== undefined && num < this.minValue) {
      throw new ValidationError(this.errorMessages.minValue);
    }
    if (this.maxValue !== undefined && num > this.maxValue) {
      throw new ValidationError(this.errorMessages.maxValue);
    }
  }
}

// =============================================================================
// BooleanField
// =============================================================================

export class BooleanField extends FormField<boolean> {
  constructor(options: FormFieldOptions<boolean> = {}) {
    super(options, new CheckboxInput());
  }

  override toValue(value: unknown): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (
        lower === "" ||
        lower === "false" ||
        lower === "0" ||
        lower === "off" ||
        lower === "no"
      ) {
        return false;
      }
      return true;
    }
    return Boolean(value);
  }

  override validate(value: boolean | null): void {
    if (this.required && !value) {
      throw new ValidationError(this.errorMessages.required);
    }
  }
}

// =============================================================================
// ChoiceField & MultipleChoiceField
// =============================================================================

export interface ChoiceFieldOptions extends FormFieldOptions<string> {
  choices: ChoiceOption[];
}

export class ChoiceField extends FormField<string> {
  choices: ChoiceOption[];

  constructor(options: ChoiceFieldOptions) {
    const widget = options.widget ?? new Select({ choices: options.choices });
    if (widget instanceof Select && widget.choices.length === 0) {
      widget.choices = [...options.choices];
    }
    super(
      {
        ...options,
        widget,
        errorMessages: {
          invalidChoice: "Select a valid choice.",
          ...(options.errorMessages ?? {}),
        },
      },
      widget,
    );
    this.choices = [...options.choices];
  }

  override toValue(value: unknown): string | null {
    if (this.isEmptyValue(value)) return "";
    return String(value);
  }

  override validate(value: string | null): void {
    super.validate(value);
    if (this.isEmptyValue(value) || value === null) return;
    const valid = this.choices.some(([optVal]) => String(optVal) === value);
    if (!valid) {
      throw new ValidationError(this.errorMessages.invalidChoice);
    }
  }
}

export interface MultipleChoiceFieldOptions extends FormFieldOptions<string[]> {
  choices: ChoiceOption[];
}

export class MultipleChoiceField extends FormField<string[]> {
  choices: ChoiceOption[];

  constructor(options: MultipleChoiceFieldOptions) {
    const widget = options.widget ??
      new SelectMultiple({ choices: options.choices });
    if (widget instanceof Select && widget.choices.length === 0) {
      widget.choices = [...options.choices];
    }
    super(
      {
        ...options,
        widget,
        errorMessages: {
          invalidChoice: "Select a valid choice.",
          ...(options.errorMessages ?? {}),
        },
      },
      widget,
    );
    this.choices = [...options.choices];
  }

  override toValue(value: unknown): string[] {
    if (value === null || value === undefined || value === "") return [];
    const arr = Array.isArray(value) ? value : [value];
    return arr.map(String);
  }

  override validate(value: string[] | null): void {
    super.validate(value);
    if (!value || value.length === 0) return;
    const validSet = new Set(this.choices.map(([v]) => String(v)));
    for (const item of value) {
      if (!validSet.has(item)) {
        throw new ValidationError(this.errorMessages.invalidChoice);
      }
    }
  }
}

// =============================================================================
// DateField & DateTimeField
// =============================================================================

export class DateField extends FormField<Date> {
  constructor(options: FormFieldOptions<Date> = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a valid date.",
          ...(options.errorMessages ?? {}),
        },
      },
      new DateInput(),
    );
  }

  override toValue(value: unknown): Date | null {
    if (this.isEmptyValue(value)) return null;
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new ValidationError(this.errorMessages.invalid);
      }
      return value;
    }
    const str = String(value).trim();
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    return d;
  }
}

export class DateTimeField extends FormField<Date> {
  constructor(options: FormFieldOptions<Date> = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a valid date/time.",
          ...(options.errorMessages ?? {}),
        },
      },
      new DateTimeInput(),
    );
  }

  override toValue(value: unknown): Date | null {
    if (this.isEmptyValue(value)) return null;
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        throw new ValidationError(this.errorMessages.invalid);
      }
      return value;
    }
    const str = String(value).trim();
    const d = new Date(str);
    if (Number.isNaN(d.getTime())) {
      throw new ValidationError(this.errorMessages.invalid);
    }
    return d;
  }
}

// =============================================================================
// JSONField & FileField
// =============================================================================

export class JSONField extends FormField<unknown> {
  constructor(options: FormFieldOptions<unknown> = {}) {
    super(
      {
        ...options,
        errorMessages: {
          invalid: "Enter a valid JSON.",
          ...(options.errorMessages ?? {}),
        },
      },
      new Textarea(),
    );
  }

  override toValue(value: unknown): unknown {
    if (this.isEmptyValue(value)) return null;
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      throw new ValidationError(this.errorMessages.invalid);
    }
  }
}

export class FileField extends FormField<File | string> {
  constructor(options: FormFieldOptions<File | string> = {}) {
    super(options, new FileInput());
  }

  override toValue(value: unknown): File | string | null {
    if (this.isEmptyValue(value)) return null;
    if (typeof File !== "undefined" && value instanceof File) {
      return value.size === 0 && value.name === "" ? null : value;
    }
    if (typeof value === "string") return value;
    return null;
  }
}
