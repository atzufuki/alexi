/**
 * Alexi Forms - Form Base Class
 *
 * Mirrors `django.forms.Form` / `BaseForm`:
 * - Class-property field declarations (`name = new CharField(...)`)
 * - `data` (plain object, `FormData`, or `URLSearchParams`), `files`, `initial`, `prefix`
 * - `isValid()`, `fullClean()`, `clean()`, per-field `clean<Field>()` / `clean_<field>()`
 * - `cleanedData`, `errors`, `nonFieldErrors()`, `addError()`, `hasChanged()`, `changedData`
 * - HTML rendering: `asDiv()`, `asP()`, `asTable()`, `asUl()`, `toString()`,
 *   and iterable `BoundField`s (`for (const field of form)` / `{% for field in form %}`).
 *
 * Pure TypeScript — works in Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/forms/form
 */

import { ValidationError } from "../exceptions/mod.ts";
import { escapeHtml, markSafe, SafeString } from "../views/engine/safety.ts";
import { FormField } from "./fields.ts";
import { BoundField } from "./bound_field.ts";

// =============================================================================
// Types
// =============================================================================

export type FormInputData =
  | Record<string, unknown>
  | FormData
  | URLSearchParams;

export interface FormOptions {
  /** Submitted form data (plain object, `FormData`, or `URLSearchParams`). */
  data?: FormInputData;
  /** Uploaded files keyed by field name. */
  files?: Record<string, unknown>;
  /** Initial field values for unbound forms or change detection. */
  initial?: Record<string, unknown>;
  /** Prefix prepended to HTML field names (`prefix-fieldName`). */
  prefix?: string;
  /** HTML id format string (`"id_%s"`) or `false` to omit `id` attributes. @default "id_%s" */
  autoId?: string | boolean;
  /** Suffix appended to field labels (`":"`). @default ":" */
  labelSuffix?: string;
  /** Optional programmatic field map merged with declared class fields. */
  // deno-lint-ignore no-explicit-any
  fields?: Record<string, FormField<any>>;
}

// =============================================================================
// Input Normalization
// =============================================================================

function normalizeFormInput(
  rawData?: FormInputData,
  rawFiles?: Record<string, unknown>,
): {
  isBound: boolean;
  data: Record<string, unknown>;
  files: Record<string, unknown>;
} {
  const isBound = rawData !== undefined || rawFiles !== undefined;
  const data: Record<string, unknown> = {};
  const files: Record<string, unknown> = { ...(rawFiles ?? {}) };

  if (rawData instanceof FormData) {
    for (const [key, val] of rawData.entries()) {
      if (typeof File !== "undefined" && val instanceof File) {
        files[key] = val;
        data[key] = val;
      } else if (key in data) {
        const existing = data[key];
        data[key] = Array.isArray(existing)
          ? [...existing, val]
          : [existing, val];
      } else {
        data[key] = val;
      }
    }
  } else if (rawData instanceof URLSearchParams) {
    for (const [key, val] of rawData.entries()) {
      if (key in data) {
        const existing = data[key];
        data[key] = Array.isArray(existing)
          ? [...existing, val]
          : [existing, val];
      } else {
        data[key] = val;
      }
    }
  } else if (rawData && typeof rawData === "object") {
    Object.assign(data, rawData);
  }

  return { isBound, data, files };
}

const SAFE_STRING_BRAND = Symbol.for("alexi.views.SafeString");

// =============================================================================
// Form Class
// =============================================================================

/**
 * Base class for Django-style HTML forms in Alexi.
 *
 * @example
 * ```ts
 * import { Form, CharField, EmailField, Textarea } from "@alexi/core/forms";
 *
 * class ContactForm extends Form {
 *   name = new CharField({ maxLength: 100 });
 *   email = new EmailField();
 *   message = new CharField({ widget: new Textarea() });
 * }
 *
 * const form = new ContactForm({ data: { name: "Ada", email: "ada@example.com", message: "Hi!" } });
 * if (await form.isValid()) {
 *   console.log(form.cleanedData);
 * }
 * ```
 */
export class Form {
  readonly [SAFE_STRING_BRAND] = true;

  /** Whether this form was constructed with submitted `data` or `files`. */
  readonly isBound: boolean;

  /** Normalized submitted data dictionary. */
  readonly data: Record<string, unknown>;

  /** Submitted files dictionary. */
  readonly files: Record<string, unknown>;

  /** Initial field values. */
  readonly initial: Record<string, unknown>;

  /** Optional form prefix (for multiple forms on one page). */
  readonly prefix?: string;

  /** HTML `id` format string or `false`. */
  readonly autoId: string | boolean;

  /** Label suffix (`":"` by default). */
  readonly labelSuffix: string;

  /** Populated with validated/coerced field values during `fullClean()`. */
  cleanedData: Record<string, unknown> = {};

  protected _errors: Record<string, string[]> | null = null;
  // deno-lint-ignore no-explicit-any
  protected _fieldsCache: Record<string, FormField<any>> | null = null;
  // deno-lint-ignore no-explicit-any
  private readonly _extraFields?: Record<string, FormField<any>>;

  constructor(options: FormOptions = {}) {
    const normalized = normalizeFormInput(options.data, options.files);
    this.isBound = normalized.isBound;
    this.data = normalized.data;
    this.files = normalized.files;
    this.initial = { ...(options.initial ?? {}) };
    this.prefix = options.prefix;
    this.autoId = options.autoId ?? "id_%s";
    this.labelSuffix = options.labelSuffix ?? ":";
    this._extraFields = options.fields;
  }

  // ---------------------------------------------------------------------------
  // Field Discovery
  // ---------------------------------------------------------------------------

  /**
   * Hook for subclasses (such as {@link ModelForm}) to synthesize base fields
   * before explicitly declared class properties are merged on top.
   */
  // deno-lint-ignore no-explicit-any
  protected buildBaseFields(): Record<string, FormField<any>> {
    return {};
  }

  /**
   * Lazily discover and return all {@link FormField} definitions on this form,
   * preserving declaration order.
   */
  // deno-lint-ignore no-explicit-any
  get fields(): Record<string, FormField<any>> {
    if (this._fieldsCache) {
      return this._fieldsCache;
    }

    // deno-lint-ignore no-explicit-any
    const discovered: Record<string, FormField<any>> = {
      ...this.buildBaseFields(),
    };

    for (const key of Object.getOwnPropertyNames(this)) {
      if (key.startsWith("_")) continue;
      const val = (this as unknown as Record<string, unknown>)[key];
      if (val instanceof FormField) {
        discovered[key] = val;
      }
    }

    if (this._extraFields) {
      for (const [k, v] of Object.entries(this._extraFields)) {
        discovered[k] = v;
      }
    }

    this._fieldsCache = discovered;
    return discovered;
  }

  /**
   * Prefix a field name with `this.prefix` (if set), e.g. `"billing-email"`.
   */
  addPrefix(fieldName: string): string {
    return this.prefix ? `${this.prefix}-${fieldName}` : fieldName;
  }

  // ---------------------------------------------------------------------------
  // Validation Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Validation errors keyed by field name (or `"__all__"` for non-field errors).
   * Returns an empty object if `isValid()` / `fullClean()` has not run or if
   * the form is unbound/valid.
   */
  get errors(): Record<string, string[]> {
    return this._errors ?? {};
  }

  /**
   * Return non-field validation errors (`errors["__all__"]`).
   */
  nonFieldErrors(): string[] {
    return this.errors["__all__"] ?? [];
  }

  /**
   * Record one or more validation error messages on a field (or `null` for
   * non-field errors under `"__all__"`).
   */
  addError(
    field: string | null,
    error: string | string[] | ValidationError,
  ): void {
    if (this._errors === null) {
      this._errors = {};
    }

    const append = (key: string, messages: string[]) => {
      if (!this._errors![key]) {
        this._errors![key] = [];
      }
      this._errors![key].push(...messages);
      if (key !== "__all__") {
        delete this.cleanedData[key];
      }
    };

    if (error instanceof ValidationError) {
      for (const [errKey, msgs] of Object.entries(error.errorDict)) {
        const targetKey = errKey === "__all__"
          ? (field ?? "__all__")
          : (errKey in this.fields ? errKey : (field ?? errKey));
        append(targetKey, msgs);
      }
    } else if (Array.isArray(error)) {
      append(field ?? "__all__", error);
    } else {
      append(field ?? "__all__", [error]);
    }
  }

  /**
   * Hook for cross-field form validation (mirrors Django's `Form.clean()`).
   * Override in subclasses and throw {@link ValidationError} or call
   * {@link addError}.
   */
  clean():
    | Record<string, unknown>
    | void
    | Promise<Record<string, unknown> | void> {
    return this.cleanedData;
  }

  /**
   * Internal post-clean hook (used by {@link ModelForm} to run `model.fullClean()`).
   */
  protected _postClean(): void | Promise<void> {
    // Subclasses may override
  }

  /**
   * Execute the complete validation pipeline:
   * 1. Clean every field via `field.clean(rawValue)`
   * 2. Run per-field custom cleaner (`clean<CapitalizedName>()` or `clean_<name>()`)
   * 3. Run form-wide `await this.clean()`
   * 4. Run `await this._postClean()`
   */
  async fullClean(): Promise<void> {
    this._errors = {};
    this.cleanedData = {};

    if (!this.isBound) {
      return;
    }

    const fields = this.fields;

    // 1 & 2. Per-field cleaning + per-field custom hooks
    for (const [name, field] of Object.entries(fields)) {
      const htmlName = this.addPrefix(name);
      const rawValue = field.disabled
        ? (name in this.initial ? this.initial[name] : field.getInitial())
        : field.widget.valueFromData(this.data, this.files, htmlName);

      try {
        let value = field.clean(rawValue);
        this.cleanedData[name] = value;

        // Look for camelCase `clean<FieldName>()` or Django-style `clean_<fieldName>()`
        const camelMethod = `clean${name[0].toUpperCase()}${name.slice(1)}`;
        const snakeMethod = `clean_${name}`;
        const selfRecord = this as unknown as Record<string, unknown>;
        const cleaner = typeof selfRecord[camelMethod] === "function"
          ? (selfRecord[camelMethod] as () => unknown)
          : typeof selfRecord[snakeMethod] === "function"
          ? (selfRecord[snakeMethod] as () => unknown)
          : null;

        if (cleaner) {
          value = await cleaner.call(this);
          this.cleanedData[name] = value;
        }
      } catch (err) {
        if (err instanceof ValidationError) {
          this.addError(name, err);
        } else {
          throw err;
        }
      }
    }

    // 3. Cross-field `clean()`
    try {
      const result = await this.clean();
      if (result && typeof result === "object") {
        this.cleanedData = result;
      }
    } catch (err) {
      if (err instanceof ValidationError) {
        this.addError(null, err);
      } else {
        throw err;
      }
    }

    // 4. Post-clean (e.g. ModelForm model validation)
    await this._postClean();
  }

  /**
   * Run validation (if not already run) and return `true` iff this form is
   * bound and has zero validation errors.
   */
  async isValid(): Promise<boolean> {
    if (!this.isBound) {
      return false;
    }
    if (this._errors === null) {
      await this.fullClean();
    }
    return Object.keys(this._errors ?? {}).length === 0;
  }

  // ---------------------------------------------------------------------------
  // Change Detection
  // ---------------------------------------------------------------------------

  /**
   * List of field names whose submitted values differ from their initial values.
   */
  get changedData(): string[] {
    if (!this.isBound) return [];
    const changed: string[] = [];
    for (const [name, field] of Object.entries(this.fields)) {
      if (field.disabled) continue;
      const htmlName = this.addPrefix(name);
      const rawValue = field.widget.valueFromData(
        this.data,
        this.files,
        htmlName,
      );
      const initialVal = name in this.initial
        ? this.initial[name]
        : field.getInitial();
      const normRaw = rawValue === undefined || rawValue === null
        ? ""
        : String(rawValue);
      const normInit = initialVal === undefined || initialVal === null
        ? ""
        : String(initialVal);
      if (normRaw !== normInit) {
        changed.push(name);
      }
    }
    return changed;
  }

  /** Whether any field value differs from its initial value. */
  hasChanged(): boolean {
    return this.changedData.length > 0;
  }

  // ---------------------------------------------------------------------------
  // Bound Fields & HTML Rendering
  // ---------------------------------------------------------------------------

  /** Return all fields wrapped as {@link BoundField} instances in order. */
  boundFields(): BoundField[] {
    return Object.entries(this.fields).map(
      ([name, field]) => new BoundField(this, field, name),
    );
  }

  /** Return a single {@link BoundField} by field name. */
  getBoundField(name: string): BoundField {
    const field = this.fields[name];
    if (!field) {
      throw new Error(`Field "${name}" not found in ${this.constructor.name}.`);
    }
    return new BoundField(this, field, name);
  }

  /** Allow `for (const field of form)` and DTL `{% for field in form %}`. */
  [Symbol.iterator](): Iterator<BoundField> {
    return this.boundFields()[Symbol.iterator]();
  }

  private _renderNonFieldErrors(): string {
    const nonField = this.nonFieldErrors();
    if (nonField.length === 0) return "";
    const items = nonField.map((e) => `<li>${escapeHtml(e)}</li>`).join("");
    return `<ul class="errorlist nonfield">${items}</ul>`;
  }

  /**
   * Render form fields wrapped in `<div>` elements (Django 5 default layout).
   */
  asDiv(): SafeString {
    const parts: string[] = [];
    const nonField = this._renderNonFieldErrors();
    if (nonField) parts.push(nonField);

    const hiddenHtml: string[] = [];
    for (const bf of this.boundFields()) {
      if (bf.isHidden) {
        hiddenHtml.push(bf.asWidget().toString());
        continue;
      }
      const errHtml = bf.renderErrors().toString();
      const helpHtml = bf.helpText
        ? `<div class="helptext">${escapeHtml(bf.helpText)}</div>`
        : "";
      parts.push(
        `<div>${bf.labelTag().toString()}${errHtml}${bf.asWidget().toString()}${helpHtml}</div>`,
      );
    }

    if (hiddenHtml.length > 0) {
      parts.push(hiddenHtml.join(""));
    }
    return markSafe(parts.join("\n"));
  }

  /**
   * Render form fields wrapped in `<p>` elements.
   */
  asP(): SafeString {
    const parts: string[] = [];
    const nonField = this._renderNonFieldErrors();
    if (nonField) parts.push(nonField);

    const hiddenHtml: string[] = [];
    for (const bf of this.boundFields()) {
      if (bf.isHidden) {
        hiddenHtml.push(bf.asWidget().toString());
        continue;
      }
      const errHtml = bf.renderErrors().toString();
      const helpHtml = bf.helpText
        ? ` <span class="helptext">${escapeHtml(bf.helpText)}</span>`
        : "";
      parts.push(
        `${errHtml}<p>${bf.labelTag().toString()} ${bf.asWidget().toString()}${helpHtml}</p>`,
      );
    }

    if (hiddenHtml.length > 0) {
      parts.push(hiddenHtml.join(""));
    }
    return markSafe(parts.join("\n"));
  }

  /**
   * Render form fields as HTML table rows (`<tr><th>...</th><td>...</td></tr>`).
   */
  asTable(): SafeString {
    const parts: string[] = [];
    const nonField = this._renderNonFieldErrors();
    if (nonField) {
      parts.push(`<tr><td colspan="2">${nonField}</td></tr>`);
    }

    const hiddenHtml: string[] = [];
    for (const bf of this.boundFields()) {
      if (bf.isHidden) {
        hiddenHtml.push(bf.asWidget().toString());
        continue;
      }
      const errHtml = bf.renderErrors().toString();
      const helpHtml = bf.helpText
        ? `<br><span class="helptext">${escapeHtml(bf.helpText)}</span>`
        : "";
      parts.push(
        `<tr><th>${bf.labelTag().toString()}</th><td>${errHtml}${bf.asWidget().toString()}${helpHtml}</td></tr>`,
      );
    }

    if (hiddenHtml.length > 0) {
      if (parts.length > 0) {
        parts[parts.length - 1] = parts[parts.length - 1].replace(
          "</td></tr>",
          `${hiddenHtml.join("")}</td></tr>`,
        );
      } else {
        parts.push(`<tr><td colspan="2">${hiddenHtml.join("")}</td></tr>`);
      }
    }
    return markSafe(parts.join("\n"));
  }

  /**
   * Render form fields as HTML list items (`<li>...</li>`).
   */
  asUl(): SafeString {
    const parts: string[] = [];
    const nonField = this._renderNonFieldErrors();
    if (nonField) {
      parts.push(`<li>${nonField}</li>`);
    }

    const hiddenHtml: string[] = [];
    for (const bf of this.boundFields()) {
      if (bf.isHidden) {
        hiddenHtml.push(bf.asWidget().toString());
        continue;
      }
      const errHtml = bf.renderErrors().toString();
      const helpHtml = bf.helpText
        ? ` <span class="helptext">${escapeHtml(bf.helpText)}</span>`
        : "";
      parts.push(
        `<li>${errHtml}${bf.labelTag().toString()} ${bf.asWidget().toString()}${helpHtml}</li>`,
      );
    }

    if (hiddenHtml.length > 0) {
      parts.push(hiddenHtml.join(""));
    }
    return markSafe(parts.join("\n"));
  }

  /** Default string rendering (`{{ form }}` in templates -> `asDiv()`). */
  toString(): string {
    return this.asDiv().toString();
  }
}
