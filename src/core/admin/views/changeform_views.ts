/**
 * Alexi Admin Change Form View
 *
 * Renders the add/change form page for a model instance using `@alexi/core/views`
 * (`admin/changeform.html`).
 *
 * Wires:
 * - `modelAdmin.getQueryset(request, backend)` for existing object lookup
 * - `modelAdmin.hasAddPermission` / `hasChangePermission` / `hasViewPermission` / `hasDeletePermission`
 * - `modelAdmin.fieldsets` (grouped `<fieldset>`, `<legend>`, `description`, `classes`, `collapsed`)
 * - `modelAdmin.readonlyFields` (displayed read-only, ignored on POST)
 * - `modelAdmin.validateForm(data, request, obj)`
 * - `modelAdmin.saveModel(request, obj, form, change)`
 * - `modelAdmin.saveContinue` (`_continue` redirects to detail page)
 * - `modelAdmin.saveAsNew` (`_saveasnew` saves as new instance)
 *
 * @module
 */

import { atomic, type DatabaseBackend, type Model } from "../../db/mod.ts";
import type { AdminSite } from "../site.ts";
import {
  coercePrimaryKey,
  encodeObjectPk,
  type ModelAdmin,
  normalizeQueryset,
} from "../model_admin.ts";
import type { FieldInfo } from "../introspection.ts";
import {
  getEditableFields,
  getModelFields,
  getModelMeta,
  getWidgetForField,
} from "../introspection.ts";
import {
  buildNavItems,
  normalizeAdminPrefix,
  renderAdminTemplate,
} from "../templates/render.ts";
import {
  enforceAdminCsrf,
  prepareAdminCsrf,
  requireAdminAuth,
} from "./auth_guard.ts";
import { getStorage, isStorageInitialized } from "../../storage/mod.ts";
import {
  buildInlineGroupsForGet,
  buildInlineGroupsFromPlans,
  inlinesHaveFileFields,
  parseAndValidateInlines,
  renderInlineRowFragment,
  resolveInlineEntries,
  saveInlinePlans,
} from "./inline_helpers.ts";

// =============================================================================
// Types
// =============================================================================

export interface ChangeFormViewContext {
  request: Request;
  params: Record<string, string>;
  adminSite: AdminSite;
  backend: DatabaseBackend;
  settings?: Record<string, unknown>;
}

interface FieldRowContext {
  name: string;
  label: string;
  required: boolean;
  showRequiredMark: boolean;
  isReadonly: boolean;
  displayValue: string;
  helpText: string;
  hasError: boolean;
  errors: string[];
  widgetType:
    | "checkbox"
    | "select"
    | "textarea"
    | "readonly_input"
    | "number"
    | "date"
    | "datetime"
    | "fk"
    | "file"
    | "text";
  value: string;
  checked: boolean;
  choices: Array<{ value: string; label: string; selected: boolean }>;
  maxLength: number | null;
  accept: string | null;
  isImage: boolean;
  existingPath: string | null;
  existingUrl: string | null;
}

interface FieldsetContext {
  isNamedFieldset: boolean;
  name: string;
  description: string;
  collapsed: boolean;
  extraClasses: string;
  fields: FieldRowContext[];
}

// =============================================================================
// Helpers
// =============================================================================

function humanize(str: string): string {
  return str
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

function formatForInput(fieldInfo: FieldInfo, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (fieldInfo.type === "DateTimeField" && value instanceof Date) {
    return value.toISOString().slice(0, 16);
  }
  if (fieldInfo.type === "DateField" && value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (
    fieldInfo.type === "JSONField" && typeof value === "object" &&
    !(value instanceof Date)
  ) {
    return JSON.stringify(value);
  }
  return String(value);
}

function formatReadonlyDisplay(
  fieldInfo: FieldInfo,
  value: unknown,
  emptyDisplay: string,
): string {
  if (value === null || value === undefined || value === "") {
    return emptyDisplay;
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if ("id" in (value as object)) {
      const id = (value as { id: unknown }).id;
      return id === null || id === undefined ? emptyDisplay : String(id);
    }
    return JSON.stringify(value);
  }
  if (fieldInfo.options.choices && fieldInfo.options.choices.length > 0) {
    const match = fieldInfo.options.choices.find(
      ([v]) => String(v) === String(value),
    );
    if (match) return match[1];
  }
  return String(value);
}

function serializeInstance(
  instance: Model,
  fields: FieldInfo[],
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  const r = instance as unknown as Record<string, unknown>;
  for (const f of fields) {
    const v = r[f.name];
    if (v && typeof v === "object") {
      if ("isLoaded" in v) {
        obj[f.name] = (v as unknown as { id: unknown }).id;
      } else if ("get" in v) {
        obj[f.name] = (v as { get(): unknown }).get();
      } else {
        obj[f.name] = v;
      }
    } else {
      obj[f.name] = v;
    }
  }
  return obj;
}

function readPrimaryKey(
  model: ModelAdmin["model"],
  instance: Model,
  pkName: string,
): unknown {
  const meta = getModelMeta(model);
  if (meta.isCompositePrimaryKey) {
    return encodeObjectPk(model, instance);
  }
  const r = instance as unknown as Record<string, unknown>;
  const field = r[pkName];
  if (field && typeof field === "object" && "get" in field) {
    return (field as { get(): unknown }).get();
  }
  return (instance as unknown as { pk?: unknown }).pk ?? field;
}

// =============================================================================
// Field & Fieldset Template Context Builders
// =============================================================================

function buildFieldRowContext(
  fieldInfo: FieldInfo,
  value: unknown,
  errors: string[],
  isReadonly: boolean,
  emptyDisplay: string,
  mediaUrl?: string,
): FieldRowContext {
  const name = fieldInfo.name;
  const label = fieldInfo.options.verboseName ?? humanize(name);
  const required = !isReadonly && fieldInfo.isRequired;
  const helpText = fieldInfo.options.helpText ?? "";
  const widget = getWidgetForField(fieldInfo);

  let widgetType: FieldRowContext["widgetType"] = "text";
  let formattedValue = formatForInput(fieldInfo, value);
  let checked = false;
  let choices: FieldRowContext["choices"] = [];
  let accept: string | null = null;
  let isImage = false;
  let existingPath: string | null = null;
  let existingUrl: string | null = null;

  if (widget === "checkbox") {
    widgetType = "checkbox";
    checked = Boolean(value) && value !== "false" && value !== "0";
  } else if (widget === "select") {
    widgetType = "select";
    choices = (fieldInfo.options.choices ?? []).map(([v, display]) => ({
      value: String(v),
      label: display,
      selected: String(v) === String(value),
    }));
  } else if (widget === "textarea") {
    widgetType = "textarea";
  } else if (widget === "readonly") {
    widgetType = "readonly_input";
  } else if (widget === "number") {
    widgetType = "number";
  } else if (widget === "date") {
    widgetType = "date";
  } else if (widget === "datetime") {
    widgetType = "datetime";
  } else if (widget === "foreignKey") {
    widgetType = "fk";
    const rawId =
      value && typeof value === "object" && "id" in (value as object)
        ? (value as { id: unknown }).id
        : value;
    formattedValue = rawId === null || rawId === undefined ? "" : String(rawId);
  } else if (widget === "file" || widget === "image") {
    widgetType = "file";
    accept = widget === "image" ? "image/*" : null;
    isImage = widget === "image";
    existingPath = typeof value === "string" && value ? value : null;
    existingUrl = existingPath
      ? mediaUrl
        ? `${mediaUrl.replace(/\/$/, "")}/${existingPath.replace(/^\//, "")}`
        : existingPath
      : null;
  }

  return {
    name,
    label,
    required,
    showRequiredMark: required,
    isReadonly,
    displayValue: formatReadonlyDisplay(fieldInfo, value, emptyDisplay),
    helpText,
    hasError: errors.length > 0,
    errors,
    widgetType,
    value: formattedValue,
    checked,
    choices,
    maxLength: typeof fieldInfo.options.maxLength === "number"
      ? fieldInfo.options.maxLength
      : null,
    accept,
    isImage,
    existingPath,
    existingUrl,
  };
}

function buildFieldsetsContext(
  modelAdmin: ModelAdmin,
  allFields: FieldInfo[],
  values: Record<string, unknown>,
  errors: Record<string, string[]>,
  isAdd: boolean,
  isViewOnly: boolean,
  mediaUrl?: string,
): FieldsetContext[] {
  const meta = getModelMeta(modelAdmin.model);
  const compositePkReadonly = !isAdd && meta.isCompositePrimaryKey
    ? meta.primaryKeyFields
    : [];
  const readonlyFields = [
    ...(modelAdmin.readonlyFields ?? []),
    ...compositePkReadonly,
  ];
  const emptyDisplay = modelAdmin.emptyValueDisplay ?? "-";
  const fieldByName = new Map(allFields.map((f) => [f.name, f]));

  const toRow = (fieldInfo: FieldInfo): FieldRowContext => {
    const isReadonly = isViewOnly ||
      readonlyFields.includes(fieldInfo.name) ||
      !fieldInfo.isEditable ||
      fieldInfo.isPrimaryKey;
    return buildFieldRowContext(
      fieldInfo,
      values[fieldInfo.name],
      errors[fieldInfo.name] ?? [],
      isReadonly,
      emptyDisplay,
      mediaUrl,
    );
  };

  // Explicit fieldsets configured on ModelAdmin
  if (modelAdmin.fieldsets && modelAdmin.fieldsets.length > 0) {
    return modelAdmin.fieldsets.map((fs) => {
      const fsFields: FieldRowContext[] = [];
      for (const fieldName of fs.fields) {
        const info = fieldByName.get(fieldName);
        if (!info) continue;
        fsFields.push(toRow(info));
      }
      return {
        isNamedFieldset: true,
        name: fs.name ?? "",
        description: fs.description ?? "",
        collapsed: fs.collapsed === true,
        extraClasses: (fs.classes ?? []).join(" "),
        fields: fsFields,
      };
    });
  }

  // Explicit `fields` list configured on ModelAdmin
  if (modelAdmin.fields && modelAdmin.fields.length > 0) {
    const rows: FieldRowContext[] = [];
    for (const fieldName of modelAdmin.fields) {
      const info = fieldByName.get(fieldName);
      if (!info) continue;
      rows.push(toRow(info));
    }
    return [{
      isNamedFieldset: false,
      name: "",
      description: "",
      collapsed: false,
      extraClasses: "",
      fields: rows,
    }];
  }

  // Default: all editable fields (with readonlyFields rendered read-only)
  // plus any non-editable readonlyFields on change view
  const rows: FieldRowContext[] = [];
  const seen = new Set<string>();

  for (const fieldInfo of getEditableFields(modelAdmin.model)) {
    seen.add(fieldInfo.name);
    rows.push(toRow(fieldInfo));
  }

  if (!isAdd) {
    for (const roName of readonlyFields) {
      if (seen.has(roName)) continue;
      const info = fieldByName.get(roName);
      if (!info) continue;
      seen.add(roName);
      rows.push(toRow(info));
    }
  }

  return [{
    isNamedFieldset: false,
    name: "",
    description: "",
    collapsed: false,
    extraClasses: "",
    fields: rows,
  }];
}

// =============================================================================
// Parse POST body → flat record
// =============================================================================

async function parseFormData(
  request: Request,
): Promise<Record<string, string | File>> {
  const data: Record<string, string | File> = {};
  try {
    const formData = await request.formData();
    for (const [key, value] of formData.entries()) {
      data[key] = value;
    }
  } catch {
    // Unable to parse body
  }
  return data;
}

// =============================================================================
// Coerce, upload files & validate via ModelAdmin.validateForm()
// =============================================================================

interface FormProcessingResult {
  data: Record<string, unknown>;
  errors: Record<string, string[]>;
  nonFieldErrors: string[];
  isValid: boolean;
}

async function processAndValidateForm(
  modelAdmin: ModelAdmin,
  fields: FieldInfo[],
  formData: Record<string, string | File>,
  request: Request,
  existingInstance: Model | null,
): Promise<FormProcessingResult> {
  const meta = getModelMeta(modelAdmin.model);
  const compositePkReadonly = existingInstance !== null &&
      meta.isCompositePrimaryKey
    ? meta.primaryKeyFields
    : [];
  const readonlyFields = [
    ...(modelAdmin.readonlyFields ?? []),
    ...compositePkReadonly,
  ];
  const data: Record<string, unknown> = {};
  const validationInput: Record<string, unknown> = {};
  const errors: Record<string, string[]> = {};

  for (const field of fields) {
    if (!field.isEditable || field.isPrimaryKey) continue;
    if (readonlyFields.includes(field.name)) continue;

    const raw = formData[field.name];
    const fieldErrors: string[] = [];

    // BooleanField — checkbox is absent when unchecked
    if (field.type === "BooleanField") {
      const boolVal = raw === "on" || raw === "true" || raw === "1";
      data[field.name] = boolVal;
      validationInput[field.name] = boolVal;
      continue;
    }

    // FileField / ImageField — upload via storage backend
    if (field.type === "FileField" || field.type === "ImageField") {
      if (raw instanceof File && raw.size > 0) {
        if (isStorageInitialized()) {
          try {
            const path = await getStorage().save(raw.name, raw);
            data[field.name] = path;
            validationInput[field.name] = path;
          } catch (err) {
            fieldErrors.push(`Failed to upload file: ${String(err)}`);
            errors[field.name] = fieldErrors;
          }
        } else {
          data[field.name] = raw.name;
          validationInput[field.name] = raw.name;
        }
      } else if (typeof raw === "string" && raw !== "") {
        data[field.name] = raw;
        validationInput[field.name] = raw;
      } else {
        if (field.isRequired) {
          fieldErrors.push("This field is required.");
          errors[field.name] = fieldErrors;
          validationInput[field.name] = "";
        } else {
          const fallback = field.options.null
            ? null
            : (field.options.default ?? "");
          data[field.name] = fallback;
          validationInput[field.name] = fallback;
        }
      }
      continue;
    }

    const rawStr = typeof raw === "string" ? raw : undefined;

    if (rawStr === undefined || rawStr === "") {
      if (field.isRequired) {
        fieldErrors.push("This field is required.");
        errors[field.name] = fieldErrors;
        validationInput[field.name] = "";
        continue;
      }
      const fallback = field.options.null
        ? null
        : (field.options.default ?? "");
      data[field.name] = fallback;
      validationInput[field.name] = fallback;
      continue;
    }

    // Type coercion
    if (
      field.type === "IntegerField" ||
      field.type === "AutoField" ||
      field.type === "ForeignKey" ||
      field.type === "OneToOneField"
    ) {
      const num = parseInt(rawStr, 10);
      if (isNaN(num)) {
        fieldErrors.push("Enter a whole number.");
        errors[field.name] = fieldErrors;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = num;
      validationInput[field.name] = num;
    } else if (field.type === "FloatField" || field.type === "DecimalField") {
      const num = parseFloat(rawStr);
      if (isNaN(num)) {
        fieldErrors.push("Enter a number.");
        errors[field.name] = fieldErrors;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = num;
      validationInput[field.name] = num;
    } else if (
      field.type === "DateTimeField" ||
      field.type === "DateField"
    ) {
      const d = new Date(rawStr);
      if (isNaN(d.getTime())) {
        fieldErrors.push("Enter a valid date/time.");
        errors[field.name] = fieldErrors;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = d;
      validationInput[field.name] = d;
    } else if (field.type === "JSONField") {
      try {
        const parsed = JSON.parse(rawStr);
        data[field.name] = parsed;
        validationInput[field.name] = parsed;
      } catch {
        fieldErrors.push("Enter valid JSON.");
        errors[field.name] = fieldErrors;
        validationInput[field.name] = rawStr;
        continue;
      }
    } else {
      if (
        field.options.maxLength !== undefined &&
        rawStr.length > field.options.maxLength
      ) {
        fieldErrors.push(
          `Ensure this value has at most ${field.options.maxLength} characters.`,
        );
        errors[field.name] = fieldErrors;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = rawStr;
      validationInput[field.name] = rawStr;
    }
  }

  // Invoke ModelAdmin.validateForm() hook (supports sync & async subclass overrides)
  const hookResult = await modelAdmin.validateForm(
    validationInput,
    request,
    existingInstance,
  );
  const nonFieldErrors: string[] = [];

  if (hookResult && hookResult.errors) {
    for (const [key, messages] of Object.entries(hookResult.errors)) {
      if (!Array.isArray(messages) || messages.length === 0) continue;
      if (key === "__all__") {
        for (const msg of messages) {
          if (!nonFieldErrors.includes(msg)) {
            nonFieldErrors.push(msg);
          }
        }
        continue;
      }
      const existing = errors[key] ?? [];
      for (const msg of messages) {
        if (!existing.includes(msg)) {
          existing.push(msg);
        }
      }
      errors[key] = existing;
    }
  }

  const isValid = (hookResult ? hookResult.valid : true) &&
    Object.keys(errors).length === 0 &&
    nonFieldErrors.length === 0;

  return { data, errors, nonFieldErrors, isValid };
}

// =============================================================================
// Fetch instance via ModelAdmin.getQueryset()
// =============================================================================

async function fetchModelInstance(
  modelAdmin: ModelAdmin,
  request: Request,
  backend: DatabaseBackend,
  id: string,
): Promise<Model | null> {
  try {
    const meta = getModelMeta(modelAdmin.model);
    const pkName = meta.primaryKey ?? "id";
    const pkValue = coercePrimaryKey(modelAdmin.model, id);
    const qs = normalizeQueryset(
      modelAdmin.getQueryset(request, backend),
      backend,
    );
    const fetched = await qs.filter({ [pkName]: pkValue }).limit(1).fetch();
    const items = fetched.array() as Model[];
    return items[0] ?? null;
  } catch (err) {
    console.error("[admin] fetchModelInstance error:", err);
    return null;
  }
}

// =============================================================================
// Save instance via ModelAdmin.saveModel()
// =============================================================================

async function saveViaModelAdmin(
  modelAdmin: ModelAdmin,
  request: Request,
  backend: DatabaseBackend,
  data: Record<string, unknown>,
  existingInstance: Model | null,
): Promise<{ success: boolean; id?: unknown; error?: string }> {
  try {
    const meta = getModelMeta(modelAdmin.model);
    const pkName = meta.primaryKey ?? "id";

    if (existingInstance) {
      const r = existingInstance as unknown as Record<
        string,
        { set?(v: unknown): void }
      >;
      for (const [key, value] of Object.entries(data)) {
        if (r[key] && typeof r[key].set === "function") {
          r[key].set(value);
        }
      }

      await modelAdmin.saveModel(request, existingInstance, data, true);
      const id = readPrimaryKey(modelAdmin.model, existingInstance, pkName);
      return { success: true, id };
    } else {
      const instance = new modelAdmin.model();
      if (
        typeof (instance as unknown as {
          setBackend?: (b: DatabaseBackend) => void;
        }).setBackend === "function"
      ) {
        (instance as unknown as { setBackend(b: DatabaseBackend): void })
          .setBackend(backend);
      }

      const r = instance as unknown as Record<
        string,
        { set?(v: unknown): void }
      >;
      for (const [key, value] of Object.entries(data)) {
        if (r[key] && typeof r[key].set === "function") {
          r[key].set(value);
        }
      }

      await modelAdmin.saveModel(request, instance, data, false);
      const id = readPrimaryKey(modelAdmin.model, instance, pkName);
      return { success: true, id };
    }
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

// =============================================================================
// Change Form View (GET + POST)
// =============================================================================

/**
 * Render the add/change form for a model instance.
 *
 * @param context   - View context
 * @param modelName - Lowercase model name from the URL
 * @param objectId  - Object PK for edit, undefined for add
 */
export async function renderChangeForm(
  context: ChangeFormViewContext,
  modelName: string,
  objectId?: string,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);

  const mediaUrl = typeof settings?.MEDIA_URL === "string"
    ? settings.MEDIA_URL
    : undefined;

  // --- Auth guard (requires valid @alexi/core/auth user + isAdmin === true) ---
  const access = await requireAdminAuth(request, urlPrefix, settings, backend);
  if (!access.allowed) {
    return access.response;
  }

  const userEmail = access.authResult.email;

  // --- Find model admin ---
  const modelAdmin = adminSite.getModelAdminByName(modelName);
  if (!modelAdmin) {
    return new Response("Model not found", { status: 404 });
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const meta = getModelMeta(modelAdmin.model);
  const allFields = getModelFields(modelAdmin.model);
  const readonlyFields = modelAdmin.readonlyFields ?? [];

  // Determine which editable fields are active in this form
  let formFieldNames: string[] | null = null;
  if (modelAdmin.fieldsets && modelAdmin.fieldsets.length > 0) {
    formFieldNames = modelAdmin.fieldsets.flatMap((fs) => fs.fields);
  } else if (modelAdmin.fields && modelAdmin.fields.length > 0) {
    formFieldNames = modelAdmin.fields;
  }

  const editableFields = getEditableFields(modelAdmin.model).filter((f) => {
    if (formFieldNames !== null) {
      return formFieldNames.includes(f.name);
    }
    return true;
  });

  const hasFileFields = editableFields.some(
    (f) =>
      !readonlyFields.includes(f.name) &&
      (f.type === "FileField" || f.type === "ImageField"),
  );

  const isAdd = !objectId;
  const listUrl = modelAdmin.getListUrl();
  const formAction = isAdd
    ? modelAdmin.getAddUrl()
    : modelAdmin.getDetailUrl(objectId);
  const url = new URL(request.url);
  const navItems = buildNavItems(adminSite, url.pathname, request);

  // =========================================================================
  // GET: Render form
  // =========================================================================

  if (request.method === "GET") {
    let values: Record<string, unknown> = {};
    let existingInstance: Model | null = null;
    let isViewOnly = false;

    if (isAdd) {
      if (!modelAdmin.hasAddPermission(request)) {
        return new Response("Forbidden: add permission required.", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      for (const f of allFields) {
        if (f.options.default !== undefined) {
          values[f.name] = f.options.default;
        }
      }
    } else if (objectId) {
      existingInstance = await fetchModelInstance(
        modelAdmin,
        request,
        backend,
        objectId,
      );
      if (!existingInstance) {
        return new Response("Object not found", { status: 404 });
      }

      const canChange = modelAdmin.hasChangePermission(
        request,
        existingInstance,
      );
      const canView = modelAdmin.hasViewPermission(request, existingInstance);
      if (!canChange && !canView) {
        return new Response("Forbidden: view or change permission required.", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      isViewOnly = !canChange;
      values = serializeInstance(existingInstance, allFields);
    }

    const title = isAdd
      ? `Add ${meta.verboseName}`
      : isViewOnly
      ? `View ${meta.verboseName}`
      : `Change ${meta.verboseName}`;

    const fieldsets = buildFieldsetsContext(
      modelAdmin,
      allFields,
      values,
      {},
      isAdd,
      isViewOnly,
      mediaUrl,
    );

    const inlineEntries = await resolveInlineEntries(
      modelAdmin,
      request,
      backend,
      existingInstance,
    );
    const inlines = await buildInlineGroupsForGet({
      modelAdmin,
      entries: inlineEntries,
      request,
      parentInstance: existingInstance,
      parentId: objectId,
      isParentViewOnly: isViewOnly,
      mediaUrl,
    });
    const effectiveHasFileFields = hasFileFields ||
      inlinesHaveFileFields(inlineEntries);

    const { csrfToken, csrfCookieHeader } = prepareAdminCsrf(
      request,
      urlPrefix,
    );

    const canSubmit = !isViewOnly;
    const showDelete = !isAdd && Boolean(objectId) && !isViewOnly &&
      modelAdmin.hasDeletePermission(request, existingInstance ?? undefined);
    const showSaveAsNew = !isAdd && !isViewOnly && modelAdmin.saveAsNew &&
      modelAdmin.hasAddPermission(request);
    const showSaveContinue = !isViewOnly && modelAdmin.saveContinue;

    const html = await renderAdminTemplate("admin/changeform.html", {
      title,
      pageTitle: title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      listUrl,
      formAction,
      verboseName: meta.verboseName,
      verboseNamePlural: meta.verboseNamePlural,
      breadcrumbCurrent: isAdd ? `Add ${meta.verboseName}` : meta.verboseName,
      hasFileFields: effectiveHasFileFields && !isViewOnly,
      fieldsets,
      inlines,
      canSubmit,
      showSaveContinue,
      showSaveAsNew,
      showDelete,
      deleteUrl: objectId ? modelAdmin.getDeleteUrl(objectId) : "",
      csrf_token: csrfToken,
      csrfToken,
    });

    const headers = new Headers({ "Content-Type": "text/html; charset=utf-8" });
    if (csrfCookieHeader) {
      headers.append("Set-Cookie", csrfCookieHeader);
    }

    return new Response(html, {
      status: 200,
      headers,
    });
  }

  // =========================================================================
  // POST: Validate, save via ModelAdmin.saveModel(), and redirect
  // =========================================================================

  const formData = await parseFormData(request);
  const csrfVal = formData["csrfmiddlewaretoken"];
  const csrfError = await enforceAdminCsrf(
    request,
    typeof csrfVal === "string" ? csrfVal : null,
  );
  if (csrfError) {
    return csrfError;
  }

  const isSaveAsNew = !isAdd && modelAdmin.saveAsNew &&
    "_saveasnew" in formData;
  const isSaveContinue = modelAdmin.saveContinue && "_continue" in formData;

  let existingInstance: Model | null = null;
  if (isAdd) {
    if (!modelAdmin.hasAddPermission(request)) {
      return new Response("Forbidden: add permission required.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  } else if (objectId) {
    existingInstance = await fetchModelInstance(
      modelAdmin,
      request,
      backend,
      objectId,
    );
    if (!existingInstance) {
      return new Response("Object not found", { status: 404 });
    }
    if (isSaveAsNew) {
      if (!modelAdmin.hasAddPermission(request)) {
        return new Response("Forbidden: add permission required.", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    } else if (!modelAdmin.hasChangePermission(request, existingInstance)) {
      return new Response("Forbidden: change permission required.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  }

  const { csrfToken } = prepareAdminCsrf(request, urlPrefix);
  const targetParentForInlines = isSaveAsNew ? null : existingInstance;

  const inlineEntries = await resolveInlineEntries(
    modelAdmin,
    request,
    backend,
    targetParentForInlines,
  );
  const effectiveHasFileFields = hasFileFields ||
    inlinesHaveFileFields(inlineEntries);

  // When saving as new, clear submitted inline PKs so rows become new children
  const inlineFormData: Record<string, string | File> = isSaveAsNew &&
      inlineEntries.length > 0
    ? (() => {
      const cloned: Record<string, string | File> = { ...formData };
      for (const entry of inlineEntries) {
        const total = parseInt(
          String(cloned[`${entry.prefix}-TOTAL_FORMS`] ?? "0"),
          10,
        ) || 0;
        for (let i = 0; i < total; i++) {
          cloned[`${entry.prefix}-${i}-${entry.pkName}`] = "";
        }
      }
      return cloned;
    })()
    : formData;

  const validation = await processAndValidateForm(
    modelAdmin,
    editableFields,
    formData,
    request,
    isSaveAsNew ? null : existingInstance,
  );

  const inlineValidation = await parseAndValidateInlines({
    entries: inlineEntries,
    formData: inlineFormData,
    request,
    parentInstance: targetParentForInlines,
    mediaUrl,
  });

  if (inlineValidation.forbiddenResponse) {
    return inlineValidation.forbiddenResponse;
  }

  const title = isAdd
    ? `Add ${meta.verboseName}`
    : `Change ${meta.verboseName}`;
  const showDelete = !isAdd && Boolean(objectId) &&
    modelAdmin.hasDeletePermission(request, existingInstance ?? undefined);
  const showSaveAsNew = !isAdd && modelAdmin.saveAsNew &&
    modelAdmin.hasAddPermission(request);
  const showSaveContinue = modelAdmin.saveContinue;

  if (!validation.isValid || !inlineValidation.isValid) {
    const existingValues = existingInstance
      ? serializeInstance(existingInstance, allFields)
      : {};
    const displayValues: Record<string, unknown> = {
      ...existingValues,
      ...formData,
    };
    const fieldsets = buildFieldsetsContext(
      modelAdmin,
      allFields,
      displayValues,
      validation.errors,
      isAdd,
      false,
      mediaUrl,
    );
    const inlines = await buildInlineGroupsFromPlans({
      modelAdmin,
      plans: inlineValidation.plans,
      request,
      parentInstance: targetParentForInlines,
      parentId: isSaveAsNew ? undefined : objectId,
    });

    const html = await renderAdminTemplate("admin/changeform.html", {
      title,
      pageTitle: title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      listUrl,
      formAction,
      verboseName: meta.verboseName,
      verboseNamePlural: meta.verboseNamePlural,
      breadcrumbCurrent: isAdd ? `Add ${meta.verboseName}` : meta.verboseName,
      globalError: "Please correct the errors below.",
      nonFieldErrors: validation.nonFieldErrors,
      hasFileFields: effectiveHasFileFields,
      fieldsets,
      inlines,
      canSubmit: true,
      showSaveContinue,
      showSaveAsNew,
      showDelete,
      deleteUrl: objectId ? modelAdmin.getDeleteUrl(objectId) : "",
      csrf_token: csrfToken,
      csrfToken,
    });

    return new Response(html, {
      status: 422,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  // Save as new creates a brand new record (change = false)
  const targetInstance = isAdd || isSaveAsNew ? null : existingInstance;
  let result: { success: boolean; id?: unknown; error?: string };

  if (inlineValidation.plans.length > 0) {
    try {
      const savedParentId = await atomic(async () => {
        const parentRes = await saveViaModelAdmin(
          modelAdmin,
          request,
          backend,
          validation.data,
          targetInstance,
        );
        if (!parentRes.success) {
          throw new Error(parentRes.error ?? "Failed to save parent model.");
        }
        const parentPk = parentRes.id ?? objectId;
        await saveInlinePlans({
          plans: inlineValidation.plans,
          parentId: parentPk,
          request,
          backend,
        });
        return parentPk;
      }, { using: backend });
      result = { success: true, id: savedParentId };
    } catch (err) {
      result = {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  } else {
    result = await saveViaModelAdmin(
      modelAdmin,
      request,
      backend,
      validation.data,
      targetInstance,
    );
  }

  if (!result.success) {
    const existingValues = existingInstance
      ? serializeInstance(existingInstance, allFields)
      : {};
    const displayValues: Record<string, unknown> = {
      ...existingValues,
      ...formData,
    };
    const fieldsets = buildFieldsetsContext(
      modelAdmin,
      allFields,
      displayValues,
      {},
      isAdd,
      false,
      mediaUrl,
    );
    const inlines = await buildInlineGroupsFromPlans({
      modelAdmin,
      plans: inlineValidation.plans,
      request,
      parentInstance: targetParentForInlines,
      parentId: isSaveAsNew ? undefined : objectId,
    });

    const html = await renderAdminTemplate("admin/changeform.html", {
      title,
      pageTitle: title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      listUrl,
      formAction,
      verboseName: meta.verboseName,
      verboseNamePlural: meta.verboseNamePlural,
      breadcrumbCurrent: isAdd ? `Add ${meta.verboseName}` : meta.verboseName,
      globalError: result.error ?? "An error occurred while saving.",
      hasFileFields: effectiveHasFileFields,
      fieldsets,
      inlines,
      canSubmit: true,
      showSaveContinue,
      showSaveAsNew,
      showDelete,
      deleteUrl: objectId ? modelAdmin.getDeleteUrl(objectId) : "",
      csrf_token: csrfToken,
      csrfToken,
    });

    return new Response(html, {
      status: 500,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  // Determine redirect target based on _continue / _saveasnew / _save
  const savedId = result.id ?? objectId;
  let redirectUrl = listUrl;
  if (
    (isSaveContinue || (isSaveAsNew && modelAdmin.saveContinue)) &&
    savedId !== undefined &&
    savedId !== null
  ) {
    redirectUrl = modelAdmin.getDetailUrl(String(savedId));
  }

  return new Response(null, {
    status: 302,
    headers: { Location: redirectUrl, "HX-Redirect": redirectUrl },
  });
}

// =============================================================================
// HTMX Inline Row Endpoint (GET /admin/<model>/inline-row/)
// =============================================================================

/**
 * Render a single new inline row HTML fragment (plus HTMX `hx-swap-oob`
 * updates for `TOTAL_FORMS` and the "Add another" button).
 *
 * Query parameters:
 * - `prefix`: inline formset prefix (required)
 * - `index`: 0-based row index for the new row (required, non-negative integer)
 * - `parentId`: optional parent object primary key when editing an existing object
 */
export async function renderInlineRow(
  context: ChangeFormViewContext,
  modelName: string,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  const urlPrefix = normalizeAdminPrefix(adminSite.urlPrefix);
  const mediaUrl = typeof settings?.MEDIA_URL === "string"
    ? settings.MEDIA_URL
    : undefined;

  const access = await requireAdminAuth(request, urlPrefix, settings, backend);
  if (!access.allowed) {
    return access.response;
  }

  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  const modelAdmin = adminSite.getModelAdminByName(modelName);
  if (!modelAdmin) {
    return new Response("Model not found", { status: 404 });
  }

  const url = new URL(request.url);
  const prefix = url.searchParams.get("prefix") ?? "";
  const indexRaw = url.searchParams.get("index");
  const parentId = url.searchParams.get("parentId") ?? undefined;

  if (!prefix || indexRaw === null || !/^\d+$/.test(indexRaw)) {
    return new Response("Invalid inline row parameters.", { status: 400 });
  }
  const index = parseInt(indexRaw, 10);

  let parentInstance: Model | null = null;
  if (parentId) {
    parentInstance = await fetchModelInstance(
      modelAdmin,
      request,
      backend,
      parentId,
    );
    if (!parentInstance) {
      return new Response("Object not found", { status: 404 });
    }
    if (!modelAdmin.hasChangePermission(request, parentInstance)) {
      return new Response("Forbidden: change permission required.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  } else if (!modelAdmin.hasAddPermission(request)) {
    return new Response("Forbidden: add permission required.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const entries = await resolveInlineEntries(
    modelAdmin,
    request,
    backend,
    parentInstance,
  );
  const entry = entries.find((e) => e.prefix === prefix);
  if (!entry) {
    return new Response("Inline not found", { status: 404 });
  }

  return await renderInlineRowFragment({
    modelAdmin,
    entry,
    index,
    request,
    parentInstance,
    parentId,
    mediaUrl,
  });
}
