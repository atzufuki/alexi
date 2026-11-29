/**
 * Alexi Views - Class-Based Views: Editing Views
 *
 * Mirrors Django's `django.views.generic.edit` module:
 * - `FormMixin` — form instantiation, validation, and success redirect
 * - `FormView` — renders and validates a standalone {@link Form}
 * - `ModelFormMixin` — wires ORM {@link Model} + {@link ModelForm}
 * - `CreateView` — creates and saves a new model instance
 * - `UpdateView` — fetches an existing model instance (`Http404` if missing)
 *   and updates it via a {@link ModelForm}
 * - `DeleteView` — renders a confirmation page on GET and deletes the object
 *   on POST/DELETE
 *
 * @module @alexi/core/views/views/edit
 */

import type { Model, QuerySet } from "../../db/mod.ts";
import { Http404, ImproperlyConfigured } from "../../exceptions/mod.ts";
import { HttpResponseRedirect } from "../../http/mod.ts";
import {
  Form,
  type FormInputData,
  type FormOptions,
  ModelForm,
  modelFormFactory,
  type ModelFormOptions,
} from "../../forms/mod.ts";
import { TemplateResponseMixin } from "./base.ts";
import { SingleObjectMixin } from "./detail_view.ts";

// =============================================================================
// Types & Helpers
// =============================================================================

export type FormClass<TForm extends Form = Form> = new (
  options?: FormOptions,
) => TForm;

export type ModelFormClass<
  TModel extends Model,
  TForm extends ModelForm<TModel> = ModelForm<TModel>,
> = new (options?: ModelFormOptions<TModel>) => TForm;

type ModelClass<TModel extends Model> = (new () => TModel) & {
  objects: {
    all(): QuerySet<TModel>;
    filter(conditions: Record<string, unknown>): QuerySet<TModel>;
  };
};

/**
 * Parse incoming POST/PUT form submission body (`FormData`,
 * `application/x-www-form-urlencoded`, or `application/json`).
 */
async function parseFormRequestBody(
  request: Request,
): Promise<{ data: FormInputData; files?: Record<string, unknown> }> {
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();

  if (contentType.includes("multipart/form-data")) {
    const fd = await request.formData();
    return { data: fd };
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const text = await request.text();
    return { data: new URLSearchParams(text) };
  }

  if (contentType.includes("application/json")) {
    const text = await request.text();
    if (!text.trim()) return { data: {} };
    const parsed = JSON.parse(text);
    return {
      data: parsed && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : {},
    };
  }

  // Default fallback: try URL-encoded form text if non-empty
  const text = await request.text();
  if (!text.trim()) return { data: {} };
  return { data: new URLSearchParams(text) };
}

/**
 * Interpolate `{field}` placeholders in `successUrl` from a model's serialized
 * data (e.g. `"/articles/{id}/"` -> `"/articles/42/"`).
 */
function interpolateSuccessUrl(
  template: string,
  obj: Model | null,
): string {
  if (!obj || !template.includes("{")) return template;
  const data = (obj as unknown as { toJSON(): Record<string, unknown> })
    .toJSON();
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const val = data[key];
    return val !== undefined && val !== null ? String(val) : match;
  });
}

// =============================================================================
// FormMixin
// =============================================================================

/**
 * Mixin providing form instantiation, request body binding, validation, and
 * redirect-on-success behavior.
 *
 * Mirrors `django.views.generic.edit.FormMixin`.
 */
export class FormMixin<TForm extends Form = Form>
  extends TemplateResponseMixin {
  /** Initial data passed to the form. */
  initial: Record<string, unknown> = {};

  /** Form class to instantiate. */
  formClass: FormClass<TForm> | null = null;

  /** URL to redirect to after a valid form submission. */
  successUrl: string | null = null;

  /** Optional form HTML field prefix. */
  prefix: string | null = null;

  /** Return a shallow copy of initial form values. */
  getInitial(): Record<string, unknown> {
    return { ...this.initial };
  }

  /** Return the form prefix, if configured. */
  getPrefix(): string | undefined {
    return this.prefix ?? undefined;
  }

  /** Return the form class to instantiate. */
  getFormClass(): FormClass<TForm> {
    if (!this.formClass) {
      throw new ImproperlyConfigured(
        `${this.constructor.name} requires either 'formClass' or an override of 'getFormClass()'.`,
      );
    }
    return this.formClass;
  }

  /**
   * Build constructor options for the form, binding request body data on
   * `POST` and `PUT` requests.
   */
  async getFormKwargs(): Promise<FormOptions> {
    const kwargs: FormOptions = {
      initial: this.getInitial(),
      prefix: this.getPrefix(),
    };

    const method = this.request?.method?.toUpperCase();
    if (method === "POST" || method === "PUT") {
      const parsed = await parseFormRequestBody(this.request);
      kwargs.data = parsed.data;
      if (parsed.files) {
        kwargs.files = parsed.files;
      }
    }

    return kwargs;
  }

  /** Instantiate and return the form for this request. */
  async getForm(formClass?: FormClass<TForm>): Promise<TForm> {
    const FormCtor = formClass ?? this.getFormClass();
    const kwargs = await this.getFormKwargs();
    return new FormCtor(kwargs);
  }

  /** Return the URL to redirect to after valid form processing. */
  getSuccessUrl(): string {
    if (!this.successUrl) {
      throw new ImproperlyConfigured(
        `${this.constructor.name}: No URL to redirect to. Provide a 'successUrl' or override 'getSuccessUrl()'.`,
      );
    }
    return this.successUrl;
  }

  /** Called when form validation succeeds. Defaults to HTTP 302 redirect. */
  formValid(_form: TForm): Promise<Response> | Response {
    return new HttpResponseRedirect(this.getSuccessUrl());
  }

  /**
   * Called when form validation fails. Re-renders the template with the
   * bound form (including its validation errors).
   */
  async formInvalid(form: TForm): Promise<Response> {
    const context = await this.getContextData(this.request, this.params, {
      form,
    });
    return this.renderToResponse(context);
  }

  /** Insert `form` into the template context if not already provided. */
  override async getContextData(
    request: Request,
    params: Record<string, string>,
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const base = await super.getContextData(request, params, extra);
    if (!("form" in base)) {
      base.form = await this.getForm();
    }
    return base;
  }
}

// =============================================================================
// FormView
// =============================================================================

/**
 * Displays a form on GET and validates/processes it on POST.
 *
 * Mirrors `django.views.generic.edit.FormView`.
 *
 * @example
 * ```ts
 * class ContactView extends FormView<ContactForm> {
 *   templateName = "contact.html";
 *   formClass = ContactForm;
 *   successUrl = "/thanks/";
 * }
 * ```
 */
export class FormView<TForm extends Form = Form> extends FormMixin<TForm> {
  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    const context = await this.getContextData(request, params);
    return this.renderToResponse(context);
  }

  async post(
    _request: Request,
    _params: Record<string, string>,
  ): Promise<Response> {
    const form = await this.getForm();
    if (await form.isValid()) {
      return await this.formValid(form);
    }
    return await this.formInvalid(form);
  }

  async put(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    return await this.post(request, params);
  }
}

// =============================================================================
// ModelFormMixin
// =============================================================================

/**
 * Mixin connecting {@link FormMixin} to an ORM {@link Model} and
 * {@link ModelForm}.
 *
 * Mirrors `django.views.generic.edit.ModelFormMixin`.
 */
export class ModelFormMixin<
  TModel extends Model,
  TForm extends ModelForm<TModel> = ModelForm<TModel>,
> extends FormMixin<TForm> {
  /** Target ORM model class. Required unless `formClass` provides it. */
  model: ModelClass<TModel> | null = null;

  /**
   * Fields to include when auto-generating a `ModelForm` via
   * {@link modelFormFactory} (when `formClass` is not set).
   */
  fields: string[] | "__all__" | null = null;

  /** Current model instance (null on CreateView GET, populated on UpdateView / after save). */
  object: TModel | null = null;

  override getFormClass(): ModelFormClass<TModel, TForm> {
    if (this.formClass) {
      return this.formClass as unknown as ModelFormClass<TModel, TForm>;
    }
    if (!this.model) {
      throw new ImproperlyConfigured(
        `${this.constructor.name} requires either 'formClass' or 'model'.`,
      );
    }
    if (this.fields === null) {
      throw new ImproperlyConfigured(
        `Using ${this.constructor.name} without the 'fields' attribute or a custom 'formClass' is prohibited.`,
      );
    }
    return modelFormFactory<TModel>(this.model, {
      fields: this.fields,
    }) as unknown as ModelFormClass<TModel, TForm>;
  }

  override async getFormKwargs(): Promise<ModelFormOptions<TModel>> {
    const kwargs = (await super.getFormKwargs()) as ModelFormOptions<TModel>;
    if (this.object) {
      kwargs.instance = this.object;
    }
    return kwargs;
  }

  override getSuccessUrl(): string {
    if (this.successUrl) {
      return interpolateSuccessUrl(this.successUrl, this.object);
    }
    if (this.object) {
      const withUrl = this.object as unknown as {
        getAbsoluteUrl?: () => string;
      };
      if (typeof withUrl.getAbsoluteUrl === "function") {
        return withUrl.getAbsoluteUrl();
      }
    }
    throw new ImproperlyConfigured(
      `${this.constructor.name}: No URL to redirect to. Either provide a 'successUrl' or define 'getAbsoluteUrl()' on the model.`,
    );
  }

  override async formValid(form: TForm): Promise<Response> {
    this.object = await form.save();
    return await super.formValid(form);
  }

  override async getContextData(
    request: Request,
    params: Record<string, string>,
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const context = await super.getContextData(request, params, extra);
    if (this.object) {
      const objData = (
        this.object as unknown as { toJSON(): Record<string, unknown> }
      ).toJSON();
      context.object = objData;
      context.object_instance = this.object;
      if (this.model) {
        const modelName = this.model.name.replace(/Model$/, "").toLowerCase();
        context[modelName] = objData;
      }
    }
    return context;
  }
}

// =============================================================================
// CreateView
// =============================================================================

/**
 * View for creating a new ORM model instance via a {@link ModelForm}.
 *
 * Mirrors `django.views.generic.edit.CreateView`.
 *
 * @example
 * ```ts
 * class NoteCreateView extends CreateView<NoteModel> {
 *   model = NoteModel;
 *   fields = ["title", "priority"];
 *   templateName = "notes/note_form.html";
 *   successUrl = "/notes/{id}/";
 * }
 * ```
 */
export class CreateView<
  TModel extends Model,
  TForm extends ModelForm<TModel> = ModelForm<TModel>,
> extends ModelFormMixin<TModel, TForm> {
  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    this.object = null;
    const context = await this.getContextData(request, params);
    return this.renderToResponse(context);
  }

  async post(
    _request: Request,
    _params: Record<string, string>,
  ): Promise<Response> {
    this.object = null;
    const form = await this.getForm();
    if (await form.isValid()) {
      return await this.formValid(form);
    }
    return await this.formInvalid(form);
  }
}

// =============================================================================
// UpdateView
// =============================================================================

/**
 * View for editing an existing ORM model instance via a {@link ModelForm}.
 * Throws {@link Http404} when the target object does not exist.
 *
 * Mirrors `django.views.generic.edit.UpdateView`.
 */
export class UpdateView<
  TModel extends Model,
  TForm extends ModelForm<TModel> = ModelForm<TModel>,
> extends ModelFormMixin<TModel, TForm> {
  /** URL parameter name for PK lookup. @default "id" */
  pkUrlKwarg = "id";

  /** Optional URL parameter name for slug lookup. */
  slugUrlKwarg: string | null = null;

  /** Model field name used for slug lookups. @default "slug" */
  slugField = "slug";

  /** Return the base QuerySet for locating the object to update. */
  getQueryset(): QuerySet<TModel> {
    if (!this.model) {
      throw new ImproperlyConfigured(
        `${this.constructor.name} requires either a definition of 'model' or an override of 'getQueryset()'.`,
      );
    }
    return this.model.objects.all();
  }

  /** Fetch the single object by `pkUrlKwarg` or `slugUrlKwarg`, or throw {@link Http404}. */
  async getObject(queryset?: QuerySet<TModel>): Promise<TModel> {
    const params = this.params ?? {};
    const qs = queryset ?? this.getQueryset();
    const modelLabel = this.model?.name ?? qs.model?.name ?? "Object";

    const pk = params[this.pkUrlKwarg];
    if (pk !== undefined) {
      let pkFieldName = "id";
      const modelCtor = this.model ?? qs.model;
      if (modelCtor) {
        try {
          const probe = new modelCtor();
          const pkField = probe.getPrimaryKeyField();
          if (pkField && pkField.name) {
            pkFieldName = pkField.name;
          }
        } catch {
          // fallback to "id"
        }
      }
      const pkValue: string | number = /^\d+$/.test(pk) ? parseInt(pk, 10) : pk;
      const obj = await qs.filter({ [pkFieldName]: pkValue }).first();
      if (!obj) {
        throw new Http404(
          `No ${modelLabel} found matching ${pkFieldName}=${pk}`,
        );
      }
      return obj;
    }

    if (this.slugUrlKwarg) {
      const slug = params[this.slugUrlKwarg];
      if (slug !== undefined) {
        const obj = await qs.filter({ [this.slugField]: slug }).first();
        if (!obj) {
          throw new Http404(
            `No ${modelLabel} found matching ${this.slugField}=${slug}`,
          );
        }
        return obj;
      }
    }

    throw new Error(
      `${this.constructor.name}: URL params must include '${this.pkUrlKwarg}'` +
        (this.slugUrlKwarg ? ` or '${this.slugUrlKwarg}'` : ""),
    );
  }

  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    this.object = await this.getObject();
    const context = await this.getContextData(request, params);
    return this.renderToResponse(context);
  }

  async post(
    _request: Request,
    _params: Record<string, string>,
  ): Promise<Response> {
    this.object = await this.getObject();
    const form = await this.getForm();
    if (await form.isValid()) {
      return await this.formValid(form);
    }
    return await this.formInvalid(form);
  }

  async put(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    return await this.post(request, params);
  }
}

// =============================================================================
// DeleteView
// =============================================================================

/**
 * View for deleting an existing ORM model instance.
 *
 * - `GET`: fetches the object (`Http404` if missing) and renders a confirmation
 *   template with `object` in context.
 * - `POST` / `DELETE`: deletes the object and redirects to `successUrl`.
 *
 * Mirrors `django.views.generic.edit.DeleteView`.
 */
export class DeleteView<TModel extends Model>
  extends SingleObjectMixin<TModel> {
  /** URL to redirect to after deletion. */
  successUrl: string | null = null;

  /** Return the URL to redirect to after deleting the object. */
  getSuccessUrl(): string {
    if (!this.successUrl) {
      throw new ImproperlyConfigured(
        `${this.constructor.name}: No URL to redirect to. Provide a 'successUrl' or override 'getSuccessUrl()'.`,
      );
    }
    return interpolateSuccessUrl(this.successUrl, this.object);
  }

  /** Handle GET requests by rendering the delete confirmation template. */
  async get(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    this.object = await this.getObject();
    const context = await this.getContextData(request, params);
    return this.renderToResponse(context);
  }

  /** Delete `this.object` and redirect to `getSuccessUrl()`. */
  async formValid(): Promise<Response> {
    const successUrl = this.getSuccessUrl();
    if (this.object) {
      await this.object.delete();
    }
    return new HttpResponseRedirect(successUrl);
  }

  /** Handle POST confirmation to delete the object. */
  async post(
    _request: Request,
    _params: Record<string, string>,
  ): Promise<Response> {
    this.object = await this.getObject();
    return await this.formValid();
  }

  /** Handle HTTP DELETE requests. */
  async delete(
    request: Request,
    params: Record<string, string>,
  ): Promise<Response> {
    return await this.post(request, params);
  }
}
