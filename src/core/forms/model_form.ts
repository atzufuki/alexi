/**
 * Alexi Forms - ModelForm & modelFormFactory
 *
 * Mirrors `django.forms.ModelForm` and `django.forms.modelform_factory()`:
 * - Automatically derives form fields and widgets from an ORM {@link Model}
 * - Respects `meta.fields` (`string[] | "__all__"`), `meta.exclude`,
 *   `meta.widgets`, `meta.labels`, `meta.helpTexts`, `meta.errorMessages`
 * - Populates initial values when editing an existing `instance`
 * - Runs `instance.fullClean()` during `_postClean()` so model-level
 *   `clean()` and `validateUnique()` errors surface cleanly on the form
 * - Persists via `await form.save({ commit?: boolean, using?: ... })`
 *
 * Pure TypeScript — works in Deno, Deno Deploy, and Service Workers.
 *
 * @module @alexi/core/forms/model_form
 */

import { ImproperlyConfigured, ValidationError } from "../exceptions/mod.ts";
import {
  AutoField as ModelAutoField,
  BooleanField as ModelBooleanField,
  CharField as ModelCharField,
  type DatabaseBackend,
  DateField as ModelDateField,
  DateTimeField as ModelDateTimeField,
  DecimalField as ModelDecimalField,
  type Field as ModelField,
  FileField as ModelFileField,
  FloatField as ModelFloatField,
  ForeignKey,
  IntegerField as ModelIntegerField,
  JSONField as ModelJSONField,
  type Model,
  OneToOneField,
  TextField as ModelTextField,
  UUIDField as ModelUUIDField,
} from "../db/mod.ts";
import {
  BooleanField,
  CharField,
  ChoiceField,
  DateField,
  DateTimeField,
  DecimalField,
  FileField,
  FloatField,
  type FormField,
  IntegerField,
  JSONField,
  UUIDField,
} from "./fields.ts";
import { type ChoiceOption, Textarea, type Widget } from "./widgets.ts";
import { Form, type FormOptions } from "./form.ts";

// =============================================================================
// Types
// =============================================================================

export type ModelFormModelClass<T extends Model> = new () => T;

export interface ModelFormMeta<T extends Model> {
  /** Target ORM Model class. */
  model: ModelFormModelClass<T>;
  /** Explicit list of model field names to include, or `"__all__"`. */
  fields?: string[] | "__all__";
  /** Model field names to exclude (alternative to `fields`). */
  exclude?: string[];
  /** Per-field widget overrides. */
  widgets?: Record<string, Widget>;
  /** Per-field label overrides. */
  labels?: Record<string, string>;
  /** Per-field help text overrides. */
  helpTexts?: Record<string, string>;
  /** Per-field error message overrides. */
  errorMessages?: Record<string, Record<string, string>>;
}

export interface ModelFormOptions<T extends Model> extends FormOptions {
  /** Existing model instance to edit (creates a new instance when omitted). */
  instance?: T;
}

export interface ModelFormSaveOptions {
  /** Whether to call `await instance.save()` (defaults to `true`). */
  commit?: boolean;
  /** Optional database backend override passed to `instance.save({ using })`. */
  using?: DatabaseBackend | string;
}

// =============================================================================
// ORM Field -> FormField Conversion
// =============================================================================

function ormFieldToFormField(
  name: string,
  modelField: ModelField<unknown>,
  meta: ModelFormMeta<Model>,
  // deno-lint-ignore no-explicit-any
): FormField<any> | null {
  // Skip auto-generated primary keys and non-editable fields
  if (modelField instanceof ModelAutoField) return null;
  if (modelField.options.editable === false) return null;
  if (!modelField.contributesToColumns()) return null;

  const required = !modelField.options.blank && !modelField.options.null &&
    !modelField.hasDefault();
  const label = meta.labels?.[name] ?? modelField.options.verboseName;
  const helpText = meta.helpTexts?.[name] ?? modelField.options.helpText ?? "";
  const widget = meta.widgets?.[name];
  const errorMessages = meta.errorMessages?.[name];
  const initial = modelField.hasDefault()
    ? modelField.getDefault() ?? undefined
    : undefined;

  const common = {
    required,
    label,
    helpText,
    ...(widget ? { widget } : {}),
    ...(errorMessages ? { errorMessages } : {}),
  };

  // Choices take precedence (renders Select widget)
  if (modelField.options.choices && modelField.options.choices.length > 0) {
    const choices: ChoiceOption[] = modelField.options.choices.map(
      ([val, display]) => [
        typeof val === "number" ? val : String(val),
        display,
      ],
    );
    return new ChoiceField({
      ...common,
      choices,
      initial: initial !== undefined ? String(initial) : undefined,
    });
  }

  if (modelField instanceof ModelBooleanField) {
    return new BooleanField({
      ...common,
      required: false, // HTML checkboxes omit unchecked keys
      initial: typeof initial === "boolean" ? initial : false,
    });
  }

  if (modelField instanceof ModelIntegerField) {
    return new IntegerField({
      ...common,
      initial: typeof initial === "number" ? initial : undefined,
    });
  }

  if (modelField instanceof ModelFloatField) {
    return new FloatField({
      ...common,
      initial: typeof initial === "number" ? initial : undefined,
    });
  }

  if (modelField instanceof ModelDecimalField) {
    return new DecimalField({
      ...common,
      maxDigits: modelField.maxDigits,
      decimalPlaces: modelField.decimalPlaces,
      initial: initial !== undefined ? String(initial) : undefined,
    });
  }

  if (modelField instanceof ModelDateTimeField) {
    if (modelField.autoNow || modelField.autoNowAdd) return null;
    return new DateTimeField({
      ...common,
      initial: initial instanceof Date ? initial : undefined,
    });
  }

  if (modelField instanceof ModelDateField) {
    if (modelField.autoNow || modelField.autoNowAdd) return null;
    return new DateField({
      ...common,
      initial: initial instanceof Date ? initial : undefined,
    });
  }

  if (modelField instanceof ModelUUIDField) {
    return new UUIDField({
      ...common,
      initial: typeof initial === "string" ? initial : undefined,
    });
  }

  if (modelField instanceof ModelJSONField) {
    return new JSONField({
      ...common,
      initial,
    });
  }

  if (modelField instanceof ModelFileField) {
    return new FileField({
      ...common,
      initial: typeof initial === "string" ? initial : undefined,
    });
  }

  if (modelField instanceof ForeignKey || modelField instanceof OneToOneField) {
    // Accepts a raw PK (integer or string/UUID)
    return new CharField({
      ...common,
      emptyValue: modelField.options.null ? null : "",
    });
  }

  if (modelField instanceof ModelTextField) {
    return new CharField({
      ...common,
      widget: widget ?? new Textarea(),
      initial: typeof initial === "string" ? initial : undefined,
      emptyValue: modelField.options.null ? null : "",
    });
  }

  if (modelField instanceof ModelCharField) {
    return new CharField({
      ...common,
      maxLength: modelField.maxLength,
      initial: typeof initial === "string" ? initial : undefined,
      emptyValue: modelField.options.null ? null : "",
    });
  }

  // Fallback for any custom Field subclass
  return new CharField({
    ...common,
    initial: initial !== undefined ? String(initial) : undefined,
  });
}

function extractInitialFromInstance<T extends Model>(
  instance: T,
  fieldNames: string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const modelFields = instance.getFields();

  for (const name of fieldNames) {
    const field = modelFields[name];
    if (!field) continue;
    if (field instanceof ForeignKey || field instanceof OneToOneField) {
      result[name] = field.id;
    } else {
      const val = field.get();
      if (val !== null && val !== undefined) {
        result[name] = val;
      }
    }
  }

  return result;
}

// =============================================================================
// ModelForm
// =============================================================================

/**
 * Form tied to an ORM {@link Model}, mirroring `django.forms.ModelForm`.
 *
 * @example
 * ```ts
 * import { ModelForm } from "@alexi/core/forms";
 * import { ArticleModel } from "./models.ts";
 *
 * class ArticleForm extends ModelForm<ArticleModel> {
 *   static override meta = {
 *     model: ArticleModel,
 *     fields: ["title", "body", "published"],
 *   };
 * }
 *
 * const form = new ArticleForm({ data: { title: "Hello", body: "World", published: "on" } });
 * if (await form.isValid()) {
 *   const article = await form.save();
 * }
 * ```
 */
export class ModelForm<T extends Model = Model> extends Form {
  /** ModelForm configuration metadata. */
  static meta: ModelFormMeta<Model>;

  /** Target model instance being created or updated. */
  instance: T;

  private _modelMeta: ModelFormMeta<T>;

  constructor(options: ModelFormOptions<T> = {}) {
    const ctor = new.target as unknown as { meta?: ModelFormMeta<T> };
    const meta = ctor.meta;
    if (!meta || !meta.model) {
      throw new ImproperlyConfigured(
        `${new.target.name} requires a static 'meta' object with a 'model' class.`,
      );
    }
    if (meta.fields === undefined && meta.exclude === undefined) {
      throw new ImproperlyConfigured(
        `Creating a ModelForm without either 'meta.fields' or 'meta.exclude' is prohibited (${new.target.name}).`,
      );
    }

    const instance = options.instance ?? new meta.model();
    const modelFieldNames = Object.keys(instance.getFields());
    const instanceInitial = options.instance
      ? extractInitialFromInstance(instance, modelFieldNames)
      : {};

    super({
      ...options,
      initial: { ...instanceInitial, ...(options.initial ?? {}) },
    });

    this._modelMeta = meta;
    this.instance = instance;
  }

  // deno-lint-ignore no-explicit-any
  protected override buildBaseFields(): Record<string, FormField<any>> {
    const meta = this._modelMeta;
    const probe = this.instance;
    const modelFields = probe.getFields();
    const excludeSet = new Set(meta.exclude ?? []);

    const selectedNames: string[] = meta.fields === "__all__" || !meta.fields
      ? Object.keys(modelFields).filter((n) => !excludeSet.has(n))
      : meta.fields.filter((n) => !excludeSet.has(n));

    // deno-lint-ignore no-explicit-any
    const result: Record<string, FormField<any>> = {};

    for (const name of selectedNames) {
      const modelField = modelFields[name];
      if (!modelField) continue;
      const formField = ormFieldToFormField(
        name,
        modelField,
        meta as unknown as ModelFormMeta<Model>,
      );
      if (formField) {
        result[name] = formField;
      }
    }

    return result;
  }

  /**
   * Apply validated `cleanedData` values onto `this.instance`.
   */
  protected applyCleanedDataToInstance(): void {
    const modelFields = this.instance.getFields();
    const formFields = this.fields;

    for (const name of Object.keys(formFields)) {
      if (!(name in this.cleanedData)) continue;
      const modelField = modelFields[name];
      if (!modelField) continue;

      let value = this.cleanedData[name];

      if (
        modelField instanceof ForeignKey || modelField instanceof OneToOneField
      ) {
        if (value === "" || value === undefined || value === null) {
          modelField.set(null);
        } else if (typeof value === "string" && /^\d+$/.test(value)) {
          modelField.set(parseInt(value, 10) as never);
        } else {
          modelField.set(value as never);
        }
        continue;
      }

      if (
        modelField instanceof ModelIntegerField && typeof value === "string"
      ) {
        value = value === "" ? null : parseInt(value, 10);
      } else if (
        modelField instanceof ModelFloatField && typeof value === "string"
      ) {
        value = value === "" ? null : Number(value);
      }

      modelField.set(value as never);
    }
  }

  /**
   * Populate `this.instance` from `cleanedData` and invoke
   * `await this.instance.fullClean()` so model-level `clean()` and
   * `validateUnique()` errors propagate into `form.errors`.
   */
  protected override async _postClean(): Promise<void> {
    this.applyCleanedDataToInstance();

    const modelFields = this.instance.getFields();
    const included = new Set(Object.keys(this.fields));
    const failedFormFields = new Set(Object.keys(this.errors));
    const excludeFromModelClean: string[] = [];

    for (const name of Object.keys(modelFields)) {
      if (!included.has(name) || failedFormFields.has(name)) {
        excludeFromModelClean.push(name);
      }
    }

    try {
      await this.instance.fullClean({ exclude: excludeFromModelClean });
    } catch (err) {
      if (err instanceof ValidationError) {
        this.addError(null, err);
      } else {
        throw err;
      }
    }
  }

  /**
   * Save the bound model instance to the database and return it.
   *
   * Mirrors `django.forms.ModelForm.save(commit=True)`.
   *
   * @throws {Error} If the form is unbound or has validation errors.
   */
  async save(options: ModelFormSaveOptions = {}): Promise<T> {
    if (!this.isBound) {
      throw new Error(
        `Cannot save unbound ${this.constructor.name}. Pass 'data' and call isValid() first.`,
      );
    }
    if (this._errors === null) {
      await this.fullClean();
    }
    if (Object.keys(this.errors).length > 0) {
      throw new Error(
        `The ${this._modelMeta.model.name} could not be saved because the data didn't validate.`,
      );
    }

    this.applyCleanedDataToInstance();

    if (options.commit !== false) {
      await this.instance.save(
        options.using ? { using: options.using } : undefined,
      );
    }

    return this.instance;
  }
}

// =============================================================================
// modelFormFactory
// =============================================================================

/**
 * Dynamically create a {@link ModelForm} subclass for `model` with the given
 * `fields` / `exclude` / widget options.
 *
 * Mirrors `django.forms.modelform_factory()`.
 */
export function modelFormFactory<T extends Model>(
  model: ModelFormModelClass<T>,
  options: Omit<ModelFormMeta<T>, "model"> = { fields: "__all__" },
): new (formOptions?: ModelFormOptions<T>) => ModelForm<T> {
  const meta: ModelFormMeta<T> = {
    model,
    fields: options.fields ?? (options.exclude ? undefined : "__all__"),
    exclude: options.exclude,
    widgets: options.widgets,
    labels: options.labels,
    helpTexts: options.helpTexts,
    errorMessages: options.errorMessages,
  };

  return class GeneratedModelForm extends ModelForm<T> {
    static override meta = meta as unknown as ModelFormMeta<Model>;
  };
}
