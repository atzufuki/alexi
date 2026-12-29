# Forms (`@alexi/core/forms`)

Alexi provides a Django-aligned forms framework (`django.forms` equivalent) with
declarative `Form` classes, ORM-backed `ModelForm` classes, typed field coercion
and validation, HTML-escaped widgets, template rendering helpers, and seamless
integration with class-based editing views (`FormView`, `CreateView`,
`UpdateView`).

It is 100% pure TypeScript with zero FFI/npm dependencies, working across Deno,
Deno Deploy, and Browser/Service Workers.

## Quick Start

Define a `Form` subclass by declaring `FormField` properties on the class:

```ts
import { CharField, EmailField, Form, Textarea } from "@alexi/core/forms";

export class ContactForm extends Form {
  name = new CharField({ maxLength: 100 });
  email = new EmailField();
  message = new CharField({ widget: new Textarea() });
}
```

Bind incoming request data (a plain object, `FormData`, or `URLSearchParams`),
validate with `await form.isValid()`, and read the coerced values from
`form.cleanedData`:

```ts
const form = new ContactForm({
  data: {
    name: "Ada Lovelace",
    email: "ada@example.com",
    message: "Hello from Alexi!",
  },
});

if (await form.isValid()) {
  console.log(form.cleanedData);
  // { name: "Ada Lovelace", email: "ada@example.com", message: "Hello from Alexi!" }
} else {
  console.log(form.errors);
  // e.g. { email: ["Enter a valid email address."] }
}
```

## `Form` Constructor & Options (`FormOptions`)

```ts
const form = new ContactForm({
  data, // Record<string, unknown> | FormData | URLSearchParams
  files, // Record<string, unknown> (uploaded files keyed by field name)
  initial, // Record<string, unknown> (initial values for unbound forms / change detection)
  prefix, // string (prefixes HTML names as `${prefix}-${fieldName}`)
  autoId, // string | boolean (default: "id_%s"; pass false to omit id attrs)
  labelSuffix, // string (default: ":")
  fields, // Record<string, FormField<any>> (extra programmatic fields)
});
```

- **Bound vs. unbound forms:** `form.isBound` is `true` when `data` or `files`
  is supplied. Calling `await form.isValid()` on an unbound form always returns
  `false` without populating `errors`.
- **Multiple forms on one page:** Pass `prefix` (e.g., `{ prefix: "billing" }`)
  so HTML field names become `billing-email`, `billing-name`, etc.
- **Change detection:** `form.changedData` returns the list of field names whose
  submitted values differ from `initial`, and `form.hasChanged()` returns
  `boolean`.

## Built-in Form Fields

All built-in fields extend `FormField<T>` and share common
`FormFieldOptions<T>`:

| Option          | Type                      | Default        | Description                                                        |
| --------------- | ------------------------- | -------------- | ------------------------------------------------------------------ |
| `required`      | `boolean`                 | `true`         | Rejects empty values (`null`, `undefined`, `""`, `[]`).            |
| `label`         | `string`                  | Auto-generated | Human-readable label (`prettyFieldName()` converts camel/snake).   |
| `initial`       | `T \| (() => T)`          | `undefined`    | Initial value (or factory) for unbound rendering/change detection. |
| `helpText`      | `string`                  | `""`           | Help text rendered alongside the field.                            |
| `widget`        | `Widget`                  | Per-field      | Custom widget instance overriding the field default.               |
| `disabled`      | `boolean`                 | `false`        | Disables HTML input and ignores submitted values (uses initial).   |
| `errorMessages` | `Record<string, string>`  | Per-field      | Overrides default error messages by code (`"required"`, etc.).     |
| `validators`    | `Array<FormValidator<T>>` | `[]`           | Extra validator callbacks `(value: T) => void`.                    |

### Available Field Classes

| Field                 | Coerced Type             | Default Widget   | Extra Options                                                           |
| --------------------- | ------------------------ | ---------------- | ----------------------------------------------------------------------- |
| `CharField`           | `string \| null`         | `TextInput`      | `minLength`, `maxLength`, `strip` (default `true`), `emptyValue` (`""`) |
| `EmailField`          | `string \| null`         | `EmailInput`     | Inherits `CharFieldOptions`; validates email syntax                     |
| `URLField`            | `string \| null`         | `URLInput`       | Inherits `CharFieldOptions`; requires `http:` or `https:` URL           |
| `SlugField`           | `string \| null`         | `TextInput`      | Inherits `CharFieldOptions`; matches `/^[-a-zA-Z0-9_]+$/`               |
| `UUIDField`           | `string \| null`         | `TextInput`      | Inherits `CharFieldOptions`; validates canonical UUID format            |
| `IntegerField`        | `number \| null`         | `NumberInput`    | `minValue`, `maxValue`                                                  |
| `FloatField`          | `number \| null`         | `NumberInput`    | `minValue`, `maxValue` (sets `step="any"`)                              |
| `DecimalField`        | `string \| null`         | `NumberInput`    | `maxDigits`, `decimalPlaces`, `minValue`, `maxValue`                    |
| `BooleanField`        | `boolean`                | `CheckboxInput`  | Coerces `"false"`, `"0"`, `"off"`, `"no"`, `""` to `false`              |
| `ChoiceField`         | `string \| null`         | `Select`         | `choices: ChoiceOption[]` (`[value, label][]`)                          |
| `MultipleChoiceField` | `string[]`               | `SelectMultiple` | `choices: ChoiceOption[]` (`[value, label][]`)                          |
| `DateField`           | `Date \| null`           | `DateInput`      | Parses ISO date strings into `Date`                                     |
| `DateTimeField`       | `Date \| null`           | `DateTimeInput`  | Parses ISO date/time strings into `Date`                                |
| `JSONField`           | `unknown`                | `Textarea`       | Parses JSON strings via `JSON.parse()`                                  |
| `FileField`           | `File \| string \| null` | `FileInput`      | Reads uploaded `File` from `files` / `FormData`                         |

## Validation & Cleaning Lifecycle

Calling `await form.isValid()` runs `await form.fullClean()` once and executes
four stages in order:

1. **Field cleaning (`field.clean(rawValue)`):** Runs `toValue()` (coercion),
   `validate()` (`required` and field rules), and `runValidators()` (custom
   `validators`).
2. **Per-field custom cleaners (`clean<Field>()`):** If the form defines a
   camelCase method `cleanEmail()` (or Django-style `clean_email()`) for field
   `email`, it is called after `email` passes field validation. Return the final
   cleaned value or throw `ValidationError`.
3. **Cross-field cleaning (`clean()`):** Override `clean()` to validate
   relationships between multiple fields. Throw `ValidationError` or call
   `this.addError(fieldName | null, error)`.
4. **Post-clean (`_postClean()`):** Used by `ModelForm` to apply `cleanedData`
   onto `this.instance` and run `await this.instance.fullClean()`.

### Custom Validators and Cleaning Hooks

```ts
import { CharField, EmailField, Form, PasswordInput } from "@alexi/core/forms";
import { ValidationError } from "@alexi/core/exceptions";

function noReservedUsername(value: string): void {
  if (["admin", "root", "system"].includes(value.toLowerCase())) {
    throw new ValidationError("This username is reserved.");
  }
}

export class SignupForm extends Form {
  username = new CharField({
    minLength: 3,
    maxLength: 30,
    validators: [noReservedUsername],
  });
  email = new EmailField();
  password = new CharField({ minLength: 8, widget: new PasswordInput() });
  passwordConfirm = new CharField({ widget: new PasswordInput() });

  // Per-field cleaner (camelCase `clean<Field>()` or `clean_<field>()`)
  cleanEmail(): string {
    const email = String(this.cleanedData.email ?? "").toLowerCase();
    if (email.endsWith("@blocked.example")) {
      throw new ValidationError("Registrations from this domain are blocked.");
    }
    return email;
  }

  // Cross-field cleaner (may be sync or async)
  override clean(): Record<string, unknown> {
    const { password, passwordConfirm } = this.cleanedData;
    if (password && passwordConfirm && password !== passwordConfirm) {
      this.addError("passwordConfirm", "Passwords do not match.");
    }
    return this.cleanedData;
  }
}
```

### Working with Errors

- `form.errors` — `Record<string, string[]>` mapping each invalid field name
  (and `"__all__"` for non-field errors) to an array of messages.
- `form.nonFieldErrors()` — returns `form.errors["__all__"] ?? []`.
- `form.addError(field, error)` — attaches a `string`, `string[]`, or
  `ValidationError` to a specific field (or `null` for `"__all__"`) and removes
  the field from `cleanedData`.

## Widgets & HTML Rendering

Every widget escapes all attribute names, attribute values, and text bodies via
`escapeHtml()` to prevent XSS.

### Built-in Widgets

| Widget           | Rendered HTML                                                       | Notes                                                     |
| ---------------- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| `TextInput`      | `<input type="text">`                                               | Base input subclasses inherit `Input`                     |
| `NumberInput`    | `<input type="number">`                                             | Automatically receives `min`/`max`/`step` from fields     |
| `EmailInput`     | `<input type="email">`                                              | Default for `EmailField`                                  |
| `URLInput`       | `<input type="url">`                                                | Default for `URLField`                                    |
| `PasswordInput`  | `<input type="password">`                                           | Accepts `{ renderValue?: boolean }` (default `false`)     |
| `HiddenInput`    | `<input type="hidden">`                                             | `isHidden = true`; rendered outside visible field rows    |
| `DateInput`      | `<input type="date">`                                               | Formats `Date` values as `YYYY-MM-DD`                     |
| `DateTimeInput`  | `<input type="datetime-local">`                                     | Formats `Date` values as `YYYY-MM-DDTHH:MM`               |
| `TimeInput`      | `<input type="time">`                                               | Time input                                                |
| `FileInput`      | `<input type="file">`                                               | Never echoes `value` attribute; reads from `files` first  |
| `Textarea`       | `<textarea cols="40" rows="10">...</textarea>`                      | Pass `{ attrs: { rows: 5, class: "input" } }` to override |
| `CheckboxInput`  | `<input type="checkbox">`                                           | Default for `BooleanField`                                |
| `Select`         | `<select><option ...></option></select>`                            | Accepts `{ choices, attrs }`                              |
| `SelectMultiple` | `<select multiple><option ...></option></select>`                   | Default for `MultipleChoiceField`                         |
| `RadioSelect`    | `<ul id="..."><li><label><input type="radio">...</label></li></ul>` | Radio button list                                         |

Customize HTML attributes via `attrs`:

```ts
import { CharField, TextInput } from "@alexi/core/forms";

const title = new CharField({
  maxLength: 200,
  widget: new TextInput({
    attrs: { class: "form-control", placeholder: "Enter a title" },
  }),
});
```

### Rendering Forms in DTL Templates

Both `Form` and `BoundField` are branded as HTML-safe for the DTL engine, so
rendering them in templates outputs properly escaped HTML without
double-escaping the tags:

- `{{ form }}` — calls `form.toString()` (same as `form.asDiv()`).
- `{{ form.asDiv }}`, `{{ form.asP }}`, `{{ form.asTable }}`, `{{ form.asUl }}`
  — structured layout helpers (`SafeString`).
- **Manual field iteration (`BoundField`):** `Form` implements
  `[Symbol.iterator]()` and `boundFields()` / `getBoundField(name)`:

```html
<form method="post">
  {% csrf_token %}

  {% if form.nonFieldErrors %}
    <ul class="errorlist nonfield">
      {% for error in form.nonFieldErrors %}
        <li>{{ error }}</li>
      {% endfor %}
    </ul>
  {% endif %}

  {% for field in form %}
    <div class="field">
      {{ field.labelTag }}
      {{ field }}
      {% if field.helpText %}
        <small class="helptext">{{ field.helpText }}</small>
      {% endif %}
      {{ field.renderErrors }}
    </div>
  {% endfor %}

  <button type="submit">Submit</button>
</form>
```

Each `BoundField` exposes `name`, `htmlName`, `label`, `helpText`, `isHidden`,
`idForLabel`, `errors`, `value()`, `labelTag(contents?, attrs?, labelSuffix?)`,
`asWidget(attrs?)`, and `renderErrors()`.

## `ModelForm` & `modelFormFactory`

`ModelForm<T>` derives form fields, widgets, required flags, and `maxLength`
constraints directly from an ORM `Model`, runs `instance.fullClean()` during
validation, and persists changes via `await form.save()`.

```ts
import { ModelForm, Textarea } from "@alexi/core/forms";
import { ArticleModel } from "./models.ts";

export class ArticleForm extends ModelForm<ArticleModel> {
  static override meta = {
    model: ArticleModel,
    fields: ["title", "body", "published"],
    widgets: {
      body: new Textarea({ attrs: { rows: 8 } }),
    },
    labels: {
      body: "Article content",
    },
    helpTexts: {
      published: "Make this article visible to readers immediately.",
    },
  };
}
```

### `ModelFormMeta<T>` Options

| Option          | Type                                     | Description                                                           |
| --------------- | ---------------------------------------- | --------------------------------------------------------------------- |
| `model`         | `ModelFormModelClass<T>`                 | Required ORM `Model` class.                                           |
| `fields`        | `string[] \| "__all__"`                  | Explicit field names to include (or `"__all__"`).                     |
| `exclude`       | `string[]`                               | Field names to omit (either `fields` or `exclude` must be specified). |
| `widgets`       | `Record<string, Widget>`                 | Per-field widget overrides.                                           |
| `labels`        | `Record<string, string>`                 | Per-field label overrides.                                            |
| `helpTexts`     | `Record<string, string>`                 | Per-field help text overrides.                                        |
| `errorMessages` | `Record<string, Record<string, string>>` | Per-field error message overrides.                                    |

> **Note:** Like Django, creating a `ModelForm` without setting either
> `meta.fields` or `meta.exclude` throws `ImproperlyConfigured`. `AutoField`,
> `editable: false`, and `autoNow`/`autoNowAdd` date fields are skipped
> automatically.

### Creating, Updating, and `save()`

```ts
// Create a new record
const createForm = new ArticleForm({ data: requestData });
if (await createForm.isValid()) {
  const article = await createForm.save();
}

// Edit an existing record (initial values are populated from `instance`)
const editForm = new ArticleForm({
  data: requestData,
  instance: existingArticle,
});
if (await editForm.isValid()) {
  const updated = await editForm.save();
}

// Populate fields without hitting the database yet (`commit: false`)
if (await createForm.isValid()) {
  const draft = await createForm.save({ commit: false });
  draft.author.set(currentUser);
  await draft.save();
}

// Target a specific database alias
await createForm.save({ using: "replica" });
```

### Dynamic Forms with `modelFormFactory()`

When you do not need a dedicated subclass, generate a `ModelForm` class
programmatically:

```ts
import { modelFormFactory } from "@alexi/core/forms";
import { ArticleModel } from "./models.ts";

const QuickArticleForm = modelFormFactory(ArticleModel, {
  fields: ["title", "published"],
});

const form = new QuickArticleForm({
  data: { title: "Quick post", published: "on" },
});
```

## Integration with Class-Based Views & CSRF Protection

`@alexi/core/views` ships `FormView`, `CreateView`, `UpdateView`, and
`DeleteView`, which automatically parse `multipart/form-data`,
`application/x-www-form-urlencoded`, and `application/json` request bodies, bind
them to your form, re-render on invalid submissions, and redirect on success.

### `FormView`

```ts
// src/myapp/views.ts
import { FormView } from "@alexi/core/views";
import { sendMail } from "@alexi/core/mail";
import { ContactForm } from "./forms.ts";

export class ContactView extends FormView<ContactForm> {
  override templateName = "myapp/contact.html";
  override formClass = ContactForm;
  override successUrl = "/contact/thanks/";

  override async formValid(form: ContactForm): Promise<Response> {
    await sendMail(
      `Contact from ${form.cleanedData.name}`,
      String(form.cleanedData.message),
      null,
      ["support@example.com"],
    );
    return await super.formValid(form);
  }
}
```

### `CreateView` and `UpdateView`

Provide either a custom `formClass` or `model` + `fields` (which auto-builds a
`ModelForm` via `modelFormFactory()`). `successUrl` supports `{field}`
interpolation from the saved object (e.g., `"/articles/{id}/"`), or falls back
to `model.getAbsoluteUrl()`.

```ts
// src/myapp/views.ts
import { CreateView, UpdateView } from "@alexi/core/views";
import { ArticleModel } from "./models.ts";
import { ArticleForm } from "./forms.ts";

export class ArticleCreateView extends CreateView<ArticleModel, ArticleForm> {
  override model = ArticleModel;
  override formClass = ArticleForm;
  override templateName = "myapp/article_form.html";
  override successUrl = "/articles/{id}/";
}

export class ArticleUpdateView extends UpdateView<ArticleModel> {
  override model = ArticleModel;
  override fields = ["title", "body", "published"];
  override templateName = "myapp/article_form.html";
  override successUrl = "/articles/{id}/";
}
```

```ts
// src/myapp/urls.ts
import { path } from "@alexi/core/urls";
import { ArticleCreateView, ArticleUpdateView, ContactView } from "./views.ts";

export const urlpatterns = [
  path("contact/", ContactView.asView(), { name: "contact" }),
  path("articles/new/", ArticleCreateView.asView(), { name: "article-create" }),
  path("articles/:id/edit/", ArticleUpdateView.asView(), {
    name: "article-edit",
  }),
];
```

### CSRF Protection (`{% csrf_token %}`)

Enable `CsrfViewMiddleware` (or `csrfMiddleware(options)`) in `MIDDLEWARE` and
include `{% csrf_token %}` inside every HTML `<form method="post">`:

```ts
// project/settings.ts
import { csrfMiddleware } from "@alexi/core/middleware";

export const MIDDLEWARE = [
  csrfMiddleware({
    trustedOrigins: ["https://app.example.com"],
    exemptPaths: [/^\/api\//],
  }),
];
```

```html
<!-- templates/myapp/article_form.html -->
<form method="post">
  {% csrf_token %}
  {{ form.asDiv }}
  <button type="submit">Save</button>
</form>
```

`CsrfViewMiddleware` sets the `csrftoken` cookie on responses, attaches the
request's CSRF token so `{% csrf_token %}` renders
`<input type="hidden" name="csrfmiddlewaretoken" value="...">`, and validates
matching double-submit tokens on unsafe HTTP methods (`POST`, `PUT`, `PATCH`,
`DELETE`).

## Related Guides

- [Views & Templates](../views.md)
- [Middleware & CSRF](../middleware/middleware.md)
- [ORM Models](../db/models.md)
- [Testing & `TestClient`](./testing.md)
