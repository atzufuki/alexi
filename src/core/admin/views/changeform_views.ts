/**
 * Alexi Admin Change Form View
 *
 * Renders the add/change form page for a model instance.
 * Handles both GET (render form) and POST (save data).
 *
 * - GET  /admin/<model>/add/       → blank add form
 * - GET  /admin/<model>/<id>/      → edit form pre-filled with instance data
 * - POST /admin/<model>/add/       → create new instance
 * - POST /admin/<model>/<id>/      → update existing instance
 *
 * @module
 */

import type { DatabaseBackend } from "../../db/mod.ts";
import type { AdminSite } from "../site.ts";
import type { ModelAdmin } from "../model_admin.ts";
import type { FieldInfo } from "../introspection.ts";
import {
  getEditableFields,
  getModelFields,
  getModelMeta,
  getWidgetForField,
} from "../introspection.ts";
import { csrfInputHtml } from "../../middleware/mod.ts";
import { baseTemplate } from "../templates/mpa/base.ts";
import {
  enforceAdminCsrf,
  prepareAdminCsrf,
  requireAdminAuth,
} from "./auth_guard.ts";
import { getStorage, isStorageInitialized } from "../../storage/mod.ts";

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

// =============================================================================
// Helpers
// =============================================================================

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function humanize(str: string): string {
  return str
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

function buildNavItems(
  site: AdminSite,
  currentPath: string,
): Array<{ name: string; url: string; active: boolean }> {
  const items: Array<{ name: string; url: string; active: boolean }> = [
    {
      name: "Dashboard",
      url: `${site.urlPrefix}/`,
      active: currentPath === `${site.urlPrefix}/`,
    },
  ];

  for (const model of site.getRegisteredModels()) {
    const admin = site.getModelAdmin(model);
    const url = admin.getListUrl();
    items.push({
      name: admin.getVerboseNamePlural(),
      url,
      active: currentPath.startsWith(url),
    });
  }

  return items;
}

/**
 * Format a raw field value for display in an HTML form input.
 * Dates become ISO strings suitable for date/datetime-local inputs.
 */
function formatForInput(
  fieldInfo: FieldInfo,
  value: unknown,
): string {
  if (value === null || value === undefined) return "";
  if (fieldInfo.type === "DateTimeField" && value instanceof Date) {
    // datetime-local requires "YYYY-MM-DDTHH:MM"
    return value.toISOString().slice(0, 16);
  }
  if (fieldInfo.type === "DateField" && value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value);
}

// =============================================================================
// Widget rendering
// =============================================================================

function renderWidget(
  fieldInfo: FieldInfo,
  value: unknown,
  errors: string[],
  mediaUrl?: string,
): string {
  const name = fieldInfo.name;
  const label = fieldInfo.options.verboseName ?? humanize(name);
  const required = fieldInfo.isRequired;
  const helpText = fieldInfo.options.helpText ?? "";
  const widget = getWidgetForField(fieldInfo);
  const hasError = errors.length > 0;

  const errorHtml = hasError
    ? `<ul class="admin-errorlist">${
      errors.map((e) => `<li>${escapeHtml(e)}</li>`).join("")
    }</ul>`
    : "";

  const helpHtml = helpText
    ? `<p class="admin-help">${escapeHtml(helpText)}</p>`
    : "";

  let inputHtml = "";

  if (widget === "admin-checkbox") {
    // BooleanField → checkbox
    const checked = value ? " checked" : "";
    inputHtml = `<input type="checkbox" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }"${checked} class="admin-checkbox">`;
  } else if (widget === "admin-select") {
    // Field with choices → <select>
    const choices = fieldInfo.options.choices ?? [];
    const options = choices
      .map(([v, display]) => {
        const selected = String(v) === String(value) ? " selected" : "";
        return `<option value="${escapeHtml(String(v))}"${selected}>${
          escapeHtml(display)
        }</option>`;
      })
      .join("");
    const req = required ? " required" : "";
    inputHtml = `<select name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" class="admin-select"${req}>
      ${required ? "" : '<option value="">---------</option>'}
      ${options}
    </select>`;
  } else if (widget === "admin-textarea") {
    // TextField / JSONField → <textarea>
    const req = required ? " required" : "";
    inputHtml = `<textarea name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" class="admin-textarea" rows="10"${req}>${
      escapeHtml(String(value ?? ""))
    }</textarea>`;
  } else if (widget === "admin-input[readonly]") {
    // AutoField → readonly text input
    inputHtml = `<input type="text" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" value="${
      escapeHtml(String(value ?? ""))
    }" class="admin-input" readonly>`;
  } else if (widget === "admin-input[type=number]") {
    const req = required ? " required" : "";
    inputHtml = `<input type="number" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" value="${escapeHtml(String(value ?? ""))}" class="admin-input"${req}>`;
  } else if (widget === "admin-input[type=date]") {
    const req = required ? " required" : "";
    inputHtml = `<input type="date" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" value="${
      escapeHtml(formatForInput(fieldInfo, value))
    }" class="admin-input"${req}>`;
  } else if (widget === "admin-input[type=datetime-local]") {
    const req = required ? " required" : "";
    inputHtml = `<input type="datetime-local" name="${
      escapeHtml(name)
    }" id="id_${escapeHtml(name)}" value="${
      escapeHtml(formatForInput(fieldInfo, value))
    }" class="admin-input"${req}>`;
  } else if (widget === "admin-foreign-key-select") {
    // ForeignKey — render a number input (select would need related choices)
    const req = required ? " required" : "";
    const rawId =
      value && typeof value === "object" && "id" in (value as object)
        ? (value as { id: unknown }).id
        : value;
    inputHtml = `<input type="number" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" value="${
      escapeHtml(String(rawId ?? ""))
    }" class="admin-input" placeholder="ID"${req}>`;
  } else if (
    widget === "admin-input[type=file]" ||
    widget === "admin-input[type=file][accept='image/*']"
  ) {
    // FileField / ImageField → file input with optional existing value display
    const req = required ? " required" : "";
    const accept = widget.includes("accept=") ? ` accept="image/*"` : "";
    const isImage = fieldInfo.type === "ImageField";
    const existingPath = typeof value === "string" && value ? value : null;

    // Build a public URL using MEDIA_URL when available, otherwise fall back
    // to the raw stored path (legacy behaviour preserved for compatibility).
    const publicUrl = existingPath
      ? mediaUrl
        ? `${mediaUrl.replace(/\/$/, "")}/${existingPath.replace(/^\//, "")}`
        : existingPath
      : null;

    let existingHtml = "";
    if (publicUrl && existingPath) {
      if (isImage) {
        // Show thumbnail and link for ImageField
        existingHtml = `
        <div class="admin-file-current">
          <img src="${escapeHtml(publicUrl)}" alt="${
          escapeHtml(existingPath)
        }" class="admin-file-thumbnail" style="max-height:80px;max-width:200px;">
          <a href="${escapeHtml(publicUrl)}" target="_blank" rel="noopener">${
          escapeHtml(existingPath)
        }</a>
          <br><small>Change:</small>
        </div>`;
      } else {
        // Show link for FileField
        existingHtml = `
        <div class="admin-file-current">
          <a href="${escapeHtml(publicUrl)}" target="_blank" rel="noopener">${
          escapeHtml(existingPath)
        }</a>
          <br><small>Change:</small>
        </div>`;
      }
    }

    inputHtml = `${existingHtml}<input type="file" name="${
      escapeHtml(name)
    }" id="id_${escapeHtml(name)}" class="admin-input"${req}${accept}>`;
  } else {
    // Default text input
    const req = required ? " required" : "";
    const maxLen = fieldInfo.options.maxLength
      ? ` maxlength="${fieldInfo.options.maxLength}"`
      : "";
    inputHtml = `<input type="text" name="${escapeHtml(name)}" id="id_${
      escapeHtml(name)
    }" value="${
      escapeHtml(String(value ?? ""))
    }" class="admin-input"${req}${maxLen}>`;
  }

  const requiredMark = required ? ' <span class="required">*</span>' : "";

  return `
  <div class="admin-form-row${hasError ? " admin-error" : ""}">
    <label for="id_${escapeHtml(name)}" class="admin-label">
      ${escapeHtml(label)}${requiredMark}
    </label>
    <div class="admin-form-field">
      ${errorHtml}
      ${inputHtml}
      ${helpHtml}
    </div>
  </div>`;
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
      // Keep File objects for FileField/ImageField handling
      data[key] = value;
    }
  } catch {
    // Unable to parse body
  }
  return data;
}

// =============================================================================
// Validate and coerce form data to model values
// =============================================================================

interface ValidationResult {
  data: Record<string, unknown>;
  errors: Record<string, string[]>;
  isValid: boolean;
}

async function validateFormData(
  fields: FieldInfo[],
  formData: Record<string, string | File>,
  readonlyFields: string[] = [],
): Promise<ValidationResult> {
  const data: Record<string, unknown> = {};
  const errors: Record<string, string[]> = {};

  for (const field of fields) {
    if (!field.isEditable || field.isPrimaryKey) continue;
    if (readonlyFields.includes(field.name)) continue;

    const raw = formData[field.name];
    const fieldErrors: string[] = [];

    // BooleanField — checkbox is absent when unchecked
    if (field.type === "BooleanField") {
      data[field.name] = raw === "on" || raw === "true" || raw === "1";
      continue;
    }

    // FileField / ImageField — upload via storage backend
    if (field.type === "FileField" || field.type === "ImageField") {
      if (raw instanceof File && raw.size > 0) {
        // Upload file and store the returned path
        if (isStorageInitialized()) {
          try {
            const path = await getStorage().save(raw.name, raw);
            data[field.name] = path;
          } catch (err) {
            fieldErrors.push(`Failed to upload file: ${String(err)}`);
            errors[field.name] = fieldErrors;
          }
        } else {
          // No storage configured: store raw file name as fallback
          data[field.name] = raw.name;
        }
      } else if (typeof raw === "string" && raw !== "") {
        // Existing path submitted as string (e.g. hidden field retention)
        data[field.name] = raw;
      } else {
        // No file uploaded
        if (field.isRequired) {
          fieldErrors.push("This field is required.");
          errors[field.name] = fieldErrors;
        } else {
          data[field.name] = field.options.null
            ? null
            : (field.options.default ?? "");
        }
      }
      continue;
    }

    // For all other fields, only string values are valid at this point
    const rawStr = typeof raw === "string" ? raw : undefined;

    // Empty value handling
    if (rawStr === undefined || rawStr === "") {
      if (field.isRequired) {
        fieldErrors.push("This field is required.");
        errors[field.name] = fieldErrors;
        continue;
      }
      // Allow null/blank
      data[field.name] = field.options.null
        ? null
        : (field.options.default ?? "");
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
        continue;
      }
      data[field.name] = num;
    } else if (field.type === "FloatField" || field.type === "DecimalField") {
      const num = parseFloat(rawStr);
      if (isNaN(num)) {
        fieldErrors.push("Enter a number.");
        errors[field.name] = fieldErrors;
        continue;
      }
      data[field.name] = num;
    } else if (
      field.type === "DateTimeField" ||
      field.type === "DateField"
    ) {
      const d = new Date(rawStr);
      if (isNaN(d.getTime())) {
        fieldErrors.push("Enter a valid date/time.");
        errors[field.name] = fieldErrors;
        continue;
      }
      data[field.name] = d;
    } else if (field.type === "JSONField") {
      try {
        data[field.name] = JSON.parse(rawStr);
      } catch {
        fieldErrors.push("Enter valid JSON.");
        errors[field.name] = fieldErrors;
        continue;
      }
    } else {
      // CharField, TextField, UUIDField, etc.
      if (
        field.options.maxLength !== undefined &&
        rawStr.length > field.options.maxLength
      ) {
        fieldErrors.push(
          `Ensure this value has at most ${field.options.maxLength} characters.`,
        );
        errors[field.name] = fieldErrors;
        continue;
      }
      data[field.name] = rawStr;
    }
  }

  return {
    data,
    errors,
    isValid: Object.keys(errors).length === 0,
  };
}

// =============================================================================
// Fetch instance data from backend
// =============================================================================

async function fetchInstance(
  modelAdmin: ModelAdmin,
  backend: DatabaseBackend,
  id: string,
): Promise<Record<string, unknown> | null> {
  try {
    const manager = (modelAdmin.model as unknown as {
      objects: {
        using: (b: DatabaseBackend) => {
          get(q: Record<string, unknown>): Promise<unknown>;
        };
      };
    }).objects;

    // Find the primary key field name and coerce the id to the right type
    const fields = getModelFields(modelAdmin.model);
    const pkField = fields.find((f) => f.isPrimaryKey);
    const pkName = pkField?.name ?? "id";
    const isIntegerPk = pkField?.type === "AutoField" ||
      pkField?.type === "IntegerField";
    const pkValue = isIntegerPk ? parseInt(id, 10) : id;

    const instance = await manager.using(backend).get({ [pkName]: pkValue });
    if (!instance) return null;

    // Serialize to plain object
    const obj: Record<string, unknown> = {};
    const r = instance as Record<string, unknown>;
    for (const f of fields) {
      const v = r[f.name];
      if (v && typeof v === "object") {
        if ("isLoaded" in v) {
          // ForeignKey field — use raw .id to avoid requiring selectRelated().
          // The admin FK widget only needs the raw integer ID.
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
  } catch (err) {
    console.error("[admin] fetchInstance error:", err);
    return null;
  }
}

// =============================================================================
// Save instance to backend
// =============================================================================

async function saveInstance(
  modelAdmin: ModelAdmin,
  backend: DatabaseBackend,
  data: Record<string, unknown>,
  existingId?: string,
): Promise<{ success: boolean; id?: unknown; error?: string }> {
  try {
    const manager = (modelAdmin.model as unknown as {
      objects: {
        using: (b: DatabaseBackend) => {
          create(data: Record<string, unknown>): Promise<unknown>;
          get(q: Record<string, unknown>): Promise<unknown>;
        };
      };
    }).objects;

    if (existingId) {
      // Update existing — fetch then mutate and save
      // Resolve the PK field name and coerce the id to the correct type
      const fields = getModelFields(modelAdmin.model);
      const pkField = fields.find((f) => f.isPrimaryKey);
      const pkName = pkField?.name ?? "id";
      const isIntegerPk = pkField?.type === "AutoField" ||
        pkField?.type === "IntegerField";
      const pkValue = isIntegerPk ? parseInt(existingId, 10) : existingId;

      const instance = await manager.using(backend).get({
        [pkName]: pkValue,
      });
      if (!instance) {
        return { success: false, error: "Instance not found" };
      }

      const r = instance as Record<string, { set(v: unknown): void }>;
      for (const [key, value] of Object.entries(data)) {
        if (r[key] && typeof r[key].set === "function") {
          r[key].set(value);
        }
      }

      // Use updateFields to perform a partial update (PATCH-style). This
      // avoids calling toDB() on ForeignKey fields that were not submitted
      // (e.g. readonlyFields or unloaded relations), which would cause a
      // runtime error. See: https://github.com/atzufuki/alexi/issues/451
      await (instance as {
        save(opts: { updateFields: string[] }): Promise<void>;
      }).save({ updateFields: Object.keys(data) });
      const id = (instance as Record<string, { get(): unknown }>).id?.get();
      return { success: true, id };
    } else {
      // Create new
      const instance = await manager.using(backend).create(data);
      const id = (instance as Record<string, { get(): unknown }>).id?.get();
      return { success: true, id };
    }
  } catch (err) {
    return { success: false, error: String(err) };
  }
}

// =============================================================================
// Render the form HTML
// =============================================================================

function renderFormHtml(
  fields: FieldInfo[],
  values: Record<string, unknown>,
  errors: Record<string, string[]>,
  readonlyFields: string[] = [],
  mediaUrl?: string,
): string {
  return fields
    .filter((f) => f.isEditable && !readonlyFields.includes(f.name))
    .map((f) => renderWidget(f, values[f.name], errors[f.name] ?? [], mediaUrl))
    .join("\n");
}

// =============================================================================
// Change Form View (GET + POST)
// =============================================================================

/**
 * Render the add/change form for a model instance.
 *
 * @param context  - View context
 * @param modelName - Lowercase model name from the URL
 * @param objectId  - Object PK for edit, undefined for add
 */
export async function renderChangeForm(
  context: ChangeFormViewContext,
  modelName: string,
  objectId?: string,
): Promise<Response> {
  const { request, adminSite, backend, settings } = context;
  let urlPrefix = adminSite.urlPrefix.replace(/\/$/, "");
  if (!urlPrefix.startsWith("/")) urlPrefix = `/${urlPrefix}`;

  const mediaUrl = typeof settings?.MEDIA_URL === "string"
    ? settings.MEDIA_URL
    : undefined;

  // --- Auth guard (requires valid JWT + isAdmin === true) ---
  const access = await requireAdminAuth(request, urlPrefix, settings);
  if (!access.allowed) {
    return access.response;
  }

  const userEmail = access.authResult.email;

  // --- Find model admin ---
  const modelAdmin = adminSite.getModelAdminByName(modelName);
  if (!modelAdmin) {
    return new Response("Model not found", { status: 404 });
  }

  const meta = getModelMeta(modelAdmin.model);
  const allFields = getModelFields(modelAdmin.model);
  const readonlyFields = modelAdmin.readonlyFields ?? [];

  // Determine which fields to show in the form:
  // If ModelAdmin has `fieldsets`, collect fields from all fieldsets.
  // If ModelAdmin has `fields`, use that list.
  // Otherwise fall back to all editable fields.
  let formFieldNames: string[] | null = null;
  if (modelAdmin.fieldsets && modelAdmin.fieldsets.length > 0) {
    formFieldNames = modelAdmin.fieldsets.flatMap((fs) => fs.fields);
  } else if (modelAdmin.fields && modelAdmin.fields.length > 0) {
    formFieldNames = modelAdmin.fields;
  }

  const editableFields = getEditableFields(modelAdmin.model).filter((f) => {
    // If an explicit field list is configured, only include those fields
    if (formFieldNames !== null) {
      return formFieldNames.includes(f.name);
    }
    // Otherwise include all editable fields that are not readonly
    return true;
  });

  // Whether the form needs multipart/form-data encoding
  const hasFileFields = editableFields.some(
    (f) => f.type === "FileField" || f.type === "ImageField",
  );

  const isAdd = !objectId;
  const listUrl = modelAdmin.getListUrl();
  const formAction = isAdd
    ? modelAdmin.getAddUrl()
    : modelAdmin.getDetailUrl(objectId);

  const url = new URL(request.url);
  const currentPath = url.pathname;
  const navItems = buildNavItems(adminSite, currentPath);

  // --- Breadcrumbs ---
  const breadcrumbs = `
  <div class="admin-breadcrumbs">
    <a href="${escapeHtml(urlPrefix)}/">Home</a> ›
    <a href="${escapeHtml(listUrl)}">${escapeHtml(meta.verboseNamePlural)}</a> ›
    ${
    isAdd ? `Add ${escapeHtml(meta.verboseName)}` : escapeHtml(meta.verboseName)
  }
  </div>`;

  // =========================================================================
  // GET: Render form
  // =========================================================================

  if (request.method === "GET") {
    let values: Record<string, unknown> = {};

    if (!isAdd && objectId) {
      const instance = await fetchInstance(modelAdmin, backend, objectId);
      if (!instance) {
        return new Response("Object not found", { status: 404 });
      }
      values = instance;
    } else {
      // Populate defaults
      for (const f of allFields) {
        if (f.options.default !== undefined) {
          values[f.name] = f.options.default;
        }
      }
    }

    const formHtml = renderFormHtml(
      editableFields,
      values,
      {},
      readonlyFields,
      mediaUrl,
    );
    const title = isAdd
      ? `Add ${meta.verboseName}`
      : `Change ${meta.verboseName}`;

    const { csrfToken, csrfCookieHeader } = prepareAdminCsrf(
      request,
      urlPrefix,
    );

    const content = buildPageContent({
      breadcrumbs,
      title,
      formAction,
      formHtml,
      isAdd,
      objectId,
      modelAdmin,
      modelName,
      urlPrefix,
      hasFileFields,
      csrfToken,
    });

    const html = baseTemplate({
      title,
      siteTitle: adminSite.title,
      urlPrefix,
      userEmail,
      navItems,
      content,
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
  // POST: Save and redirect
  // =========================================================================

  if (request.method === "POST") {
    const formData = await parseFormData(request);
    const csrfVal = formData["csrfmiddlewaretoken"];
    const csrfError = await enforceAdminCsrf(
      request,
      typeof csrfVal === "string" ? csrfVal : null,
    );
    if (csrfError) {
      return csrfError;
    }

    const { csrfToken } = prepareAdminCsrf(request, urlPrefix);

    const validation = await validateFormData(
      editableFields,
      formData,
      readonlyFields,
    );

    if (!validation.isValid) {
      // Re-render form with errors
      const displayValues: Record<string, unknown> = { ...formData };
      const formHtml = renderFormHtml(
        editableFields,
        displayValues,
        validation.errors,
        readonlyFields,
        mediaUrl,
      );
      const title = isAdd
        ? `Add ${meta.verboseName}`
        : `Change ${meta.verboseName}`;

      const content = buildPageContent({
        breadcrumbs,
        title,
        formAction,
        formHtml,
        isAdd,
        objectId,
        modelAdmin,
        modelName,
        urlPrefix,
        globalError: "Please correct the errors below.",
        hasFileFields,
        csrfToken,
      });

      const html = baseTemplate({
        title,
        siteTitle: adminSite.title,
        urlPrefix,
        userEmail,
        navItems,
        content,
        csrfToken,
      });

      return new Response(html, {
        status: 422,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    const result = await saveInstance(
      modelAdmin,
      backend,
      validation.data,
      isAdd ? undefined : objectId,
    );

    if (!result.success) {
      const displayValues: Record<string, unknown> = { ...formData };
      const formHtml = renderFormHtml(
        editableFields,
        displayValues,
        {},
        readonlyFields,
        mediaUrl,
      );
      const title = isAdd
        ? `Add ${meta.verboseName}`
        : `Change ${meta.verboseName}`;

      const content = buildPageContent({
        breadcrumbs,
        title,
        formAction,
        formHtml,
        isAdd,
        objectId,
        modelAdmin,
        modelName,
        urlPrefix,
        globalError: result.error ?? "An error occurred while saving.",
        hasFileFields,
        csrfToken,
      });

      const html = baseTemplate({
        title,
        siteTitle: adminSite.title,
        urlPrefix,
        userEmail,
        navItems,
        content,
        csrfToken,
      });

      return new Response(html, {
        status: 500,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Redirect to change list on success
    const redirectUrl = listUrl;
    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl, "HX-Redirect": redirectUrl },
    });
  }

  return new Response("Method not allowed", { status: 405 });
}

// =============================================================================
// Page content builder
// =============================================================================

interface PageContentOptions {
  breadcrumbs: string;
  title: string;
  formAction: string;
  formHtml: string;
  isAdd: boolean;
  objectId?: string;
  modelAdmin: ModelAdmin;
  modelName: string;
  urlPrefix: string;
  globalError?: string;
  /** Whether the form contains FileField or ImageField widgets */
  hasFileFields?: boolean;
  /** CSRF token to embed as a hidden form input */
  csrfToken?: string;
}

function buildPageContent(opts: PageContentOptions): string {
  const {
    breadcrumbs,
    title,
    formAction,
    formHtml,
    isAdd,
    objectId,
    modelAdmin,
    modelName,
    urlPrefix,
    globalError,
    hasFileFields,
    csrfToken,
  } = opts;

  const globalErrorHtml = globalError
    ? `<p class="admin-error-message">${escapeHtml(globalError)}</p>`
    : "";

  const deleteBtn = !isAdd && objectId
    ? `<a href="${
      escapeHtml(`${urlPrefix}/${modelName}/${objectId}/delete/`)
    }" class="admin-btn admin-btn-danger admin-delete-btn">Delete</a>`
    : "";

  const saveContinue = modelAdmin.saveContinue
    ? `<input type="submit" name="_continue" value="Save and continue editing" class="admin-btn admin-btn-default">`
    : "";

  const saveAsNew = !isAdd && modelAdmin.saveAsNew
    ? `<input type="submit" name="_saveasnew" value="Save as new" class="admin-btn admin-btn-default">`
    : "";

  const enctype = hasFileFields ? ` enctype="multipart/form-data"` : "";

  return `
  ${breadcrumbs}
  <div class="admin-changeform">
    <div class="admin-content-title">
      <h1>${escapeHtml(title)}</h1>
    </div>

    ${globalErrorHtml}

    <form method="post" action="${
    escapeHtml(formAction)
  }" id="changeform"${enctype}>
      ${csrfToken ? csrfInputHtml(csrfToken) : ""}
      <div class="admin-form-fields">
        ${formHtml}
      </div>

      <div class="admin-submit-row">
        <input type="submit" name="_save" value="Save" class="admin-btn admin-btn-primary admin-save-btn">
        ${saveContinue}
        ${saveAsNew}
        ${deleteBtn}
      </div>
    </form>
  </div>`;
}
