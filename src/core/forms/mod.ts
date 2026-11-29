/**
 * Alexi Forms (`@alexi/core/forms`)
 *
 * Django-aligned form validation, widgets, HTML rendering, and ORM
 * `ModelForm` integration. 100% pure TypeScript — works on Deno, Deno Deploy,
 * and Browser/Service Workers.
 *
 * @module @alexi/core/forms
 *
 * @example Basic Form
 * ```ts
 * import { Form, CharField, EmailField, Textarea } from "@alexi/core/forms";
 *
 * class ContactForm extends Form {
 *   name = new CharField({ maxLength: 100 });
 *   email = new EmailField();
 *   message = new CharField({ widget: new Textarea() });
 * }
 * ```
 *
 * @example ModelForm
 * ```ts
 * import { ModelForm } from "@alexi/core/forms";
 * import { ArticleModel } from "./models.ts";
 *
 * class ArticleForm extends ModelForm<ArticleModel> {
 *   static override meta = {
 *     model: ArticleModel,
 *     fields: ["title", "body"],
 *   };
 * }
 * ```
 */

// Widgets
export {
  CheckboxInput,
  DateInput,
  DateTimeInput,
  EmailInput,
  FileInput,
  formatHtmlAttrs,
  HiddenInput,
  Input,
  NumberInput,
  PasswordInput,
  RadioSelect,
  Select,
  SelectMultiple,
  Textarea,
  TextInput,
  TimeInput,
  URLInput,
  Widget,
} from "./widgets.ts";
export type {
  ChoiceOption,
  ChoiceWidgetOptions,
  PasswordInputOptions,
  WidgetAttrs,
  WidgetOptions,
} from "./widgets.ts";

// Form Fields
export {
  BooleanField,
  CharField,
  ChoiceField,
  DateField,
  DateTimeField,
  DecimalField,
  EmailField,
  FileField,
  FloatField,
  FormField,
  IntegerField,
  JSONField,
  MultipleChoiceField,
  SlugField,
  URLField,
  UUIDField,
} from "./fields.ts";
export type {
  CharFieldOptions,
  ChoiceFieldOptions,
  DecimalFieldOptions,
  FormFieldOptions,
  FormValidator,
  MultipleChoiceFieldOptions,
  NumericFieldOptions,
} from "./fields.ts";

// BoundField
export { BoundField, prettyFieldName } from "./bound_field.ts";
export type { BoundFieldFormLike } from "./bound_field.ts";

// Form & ModelForm
export { Form } from "./form.ts";
export type { FormInputData, FormOptions } from "./form.ts";

export { ModelForm, modelFormFactory } from "./model_form.ts";
export type {
  ModelFormMeta,
  ModelFormModelClass,
  ModelFormOptions,
  ModelFormSaveOptions,
} from "./model_form.ts";
