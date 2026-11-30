/**
 * Inline formset rendering, parsing, validation, and persistence helpers
 * for Alexi Admin's change form views.
 *
 * @module
 */

import type { DatabaseBackend, Model } from "../../db/mod.ts";
import { markSafe, type SafeString } from "../../views/mod.ts";
import { getStorage, isStorageInitialized } from "../../storage/mod.ts";
import { type InlineModelAdmin, resolveInlinePrefixes } from "../inline.ts";
import { type ModelAdmin, normalizeQueryset } from "../model_admin.ts";
import {
  type FieldInfo,
  getModelFields,
  getModelMeta,
  getWidgetForField,
} from "../introspection.ts";
import { renderAdminTemplate } from "../templates/render.ts";

// =============================================================================
// Types
// =============================================================================

export interface InlineFieldContext {
  /** Prefixed HTML input name, e.g. `"commentmodel_set-0-body"` */
  name: string;
  /** Raw model field name, e.g. `"body"` */
  fieldName: string;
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

export interface InlineRowContext {
  prefix: string;
  index: number;
  displayIndex: number;
  pkName: string;
  pkValue: string;
  isExisting: boolean;
  isDeleted: boolean;
  canDelete: boolean;
  showDeleteCell: boolean;
  hasRowErrors: boolean;
  rowErrors: string[];
  labelTitle: string;
  fields: InlineFieldContext[];
}

export interface InlineGroupContext {
  prefix: string;
  verboseName: string;
  verboseNamePlural: string;
  isTabular: boolean;
  extraClasses: string;
  totalForms: number;
  initialForms: number;
  minNum: number;
  maxNum: string;
  showDeleteColumn: boolean;
  canAddMore: boolean;
  addRowUrl: string;
  nonFormErrors: string[];
  headers: Array<{
    name: string;
    label: string;
    required: boolean;
    helpText: string;
  }>;
  rows: InlineRowContext[];
  renderedHtml?: SafeString;
}

export interface ResolvedInlineEntry {
  inline: InlineModelAdmin;
  prefix: string;
  fkField: FieldInfo;
  pkName: string;
  formFields: FieldInfo[];
  allChildFields: FieldInfo[];
  existingChildren: Model[];
  existingById: Map<string, Model>;
}

export interface ParsedInlinePlan {
  entry: ResolvedInlineEntry;
  toCreate: Array<{ data: Record<string, unknown> }>;
  toUpdate: Array<{ instance: Model; data: Record<string, unknown> }>;
  toDelete: Model[];
  nonFormErrors: string[];
  rowContexts: InlineRowContext[];
  totalForms: number;
  initialForms: number;
  hasErrors: boolean;
  forbiddenMessage?: string;
}

// =============================================================================
// Internal Value / Formatting Helpers
// =============================================================================

function humanize(str: string): string {
  return str
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

function readPrimaryKey(instance: Model, pkName: string): unknown {
  const r = instance as unknown as Record<string, unknown>;
  const field = r[pkName];
  if (field && typeof field === "object" && "get" in field) {
    return (field as { get(): unknown }).get();
  }
  return (instance as unknown as { pk?: unknown }).pk ?? field;
}

function serializeChildInstance(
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

function buildDefaultChildValues(fields: FieldInfo[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.options.default !== undefined) {
      values[f.name] = typeof f.options.default === "function"
        ? (f.options.default as () => unknown)()
        : f.options.default;
    }
  }
  return values;
}

function buildAddRowUrl(
  baseUrl: string,
  prefix: string,
  index: number,
  parentId?: string,
): string {
  const params = new URLSearchParams({
    prefix,
    index: String(index),
  });
  if (parentId) {
    params.set("parentId", parentId);
  }
  return `${baseUrl}?${params.toString()}`;
}

export function getInlineRowEndpointUrl(modelAdmin: ModelAdmin): string {
  return `${modelAdmin.getListUrl()}inline-row/`;
}

// =============================================================================
// Inline Resolution & Child Fetching
// =============================================================================

export async function resolveInlineEntries(
  modelAdmin: ModelAdmin,
  request: Request,
  backend: DatabaseBackend,
  parentInstance: Model | null,
): Promise<ResolvedInlineEntry[]> {
  const inlineInstances = modelAdmin.getInlineInstances(
    request,
    parentInstance,
  );
  if (inlineInstances.length === 0) {
    return [];
  }

  const prefixed = resolveInlinePrefixes(inlineInstances);
  const parentMeta = getModelMeta(modelAdmin.model);
  const parentPk = parentInstance
    ? readPrimaryKey(parentInstance, parentMeta.primaryKey ?? "id")
    : null;

  const entries: ResolvedInlineEntry[] = [];

  for (const { inline, prefix } of prefixed) {
    const fkField = inline.getFkField();
    const childMeta = getModelMeta(inline.model);
    const pkName = childMeta.primaryKey ?? "id";
    const allChildFields = getModelFields(inline.model);
    const formFields = inline.getFormFields();

    let existingChildren: Model[] = [];
    const existingById = new Map<string, Model>();

    if (parentInstance && parentPk !== null && parentPk !== undefined) {
      let qs = normalizeQueryset(
        inline.getQueryset(request, backend),
        backend,
      ).filter({ [fkField.name]: parentPk });

      if (inline.ordering && inline.ordering.length > 0) {
        qs = qs.orderBy(...inline.ordering);
      }

      const fetched = await qs.fetch();
      existingChildren = fetched.array() as Model[];
      for (const child of existingChildren) {
        const pk = readPrimaryKey(child, pkName);
        if (pk !== null && pk !== undefined) {
          existingById.set(String(pk), child);
        }
      }
    }

    entries.push({
      inline,
      prefix,
      fkField,
      pkName,
      formFields,
      allChildFields,
      existingChildren,
      existingById,
    });
  }

  return entries;
}

/**
 * Check whether any configured inline has an editable `FileField` or
 * `ImageField` (so the parent `<form>` uses `enctype="multipart/form-data"`).
 */
export function inlinesHaveFileFields(entries: ResolvedInlineEntry[]): boolean {
  for (const entry of entries) {
    const ro = entry.inline.readonlyFields ?? [];
    for (const f of entry.formFields) {
      if (
        f.isEditable &&
        !ro.includes(f.name) &&
        (f.type === "FileField" || f.type === "ImageField")
      ) {
        return true;
      }
    }
  }
  return false;
}

// =============================================================================
// Inline Row & Group Template Context Builders
// =============================================================================

export function buildInlineFieldContext(
  prefix: string,
  index: number,
  fieldInfo: FieldInfo,
  value: unknown,
  errors: string[],
  isReadonly: boolean,
  emptyDisplay: string,
  mediaUrl?: string,
): InlineFieldContext {
  const fieldName = fieldInfo.name;
  const prefixedName = `${prefix}-${index}-${fieldName}`;
  const label = fieldInfo.options.verboseName ?? humanize(fieldName);
  const required = !isReadonly && fieldInfo.isRequired;
  const helpText = fieldInfo.options.helpText ?? "";
  const widget = getWidgetForField(fieldInfo);

  let widgetType: InlineFieldContext["widgetType"] = "text";
  let formattedValue = formatForInput(fieldInfo, value);
  let checked = false;
  let choices: InlineFieldContext["choices"] = [];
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
    name: prefixedName,
    fieldName,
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

export function buildInlineRowContext(options: {
  inline: InlineModelAdmin;
  prefix: string;
  pkName: string;
  formFields: FieldInfo[];
  index: number;
  values: Record<string, unknown>;
  fieldErrors: Record<string, string[]>;
  rowErrors: string[];
  pkValue: string;
  isExisting: boolean;
  isDeleted: boolean;
  isRowReadonly: boolean;
  canDeleteRow: boolean;
  showDeleteCell: boolean;
  mediaUrl?: string;
}): InlineRowContext {
  const {
    inline,
    prefix,
    pkName,
    formFields,
    index,
    values,
    fieldErrors,
    rowErrors,
    pkValue,
    isExisting,
    isDeleted,
    isRowReadonly,
    canDeleteRow,
    showDeleteCell,
    mediaUrl,
  } = options;

  const readonlyFields = inline.readonlyFields ?? [];
  const emptyDisplay = inline.emptyValueDisplay ?? "-";
  const verboseName = inline.getVerboseName();

  const fields = formFields.map((f) => {
    const isReadonly = isRowReadonly ||
      readonlyFields.includes(f.name) ||
      !f.isEditable ||
      f.isPrimaryKey;
    return buildInlineFieldContext(
      prefix,
      index,
      f,
      values[f.name],
      fieldErrors[f.name] ?? [],
      isReadonly,
      emptyDisplay,
      mediaUrl,
    );
  });

  return {
    prefix,
    index,
    displayIndex: index + 1,
    pkName,
    pkValue,
    isExisting,
    isDeleted,
    canDelete: canDeleteRow,
    showDeleteCell,
    hasRowErrors: rowErrors.length > 0,
    rowErrors,
    labelTitle: isExisting
      ? `${verboseName} #${index + 1}`
      : `New ${verboseName} #${index + 1}`,
    fields,
  };
}

/**
 * Build and render all inline groups for a GET request.
 */
export async function buildInlineGroupsForGet(options: {
  modelAdmin: ModelAdmin;
  entries: ResolvedInlineEntry[];
  request: Request;
  parentInstance: Model | null;
  parentId?: string;
  isParentViewOnly: boolean;
  mediaUrl?: string;
}): Promise<InlineGroupContext[]> {
  const {
    modelAdmin,
    entries,
    request,
    parentInstance,
    parentId,
    isParentViewOnly,
    mediaUrl,
  } = options;

  const addRowBaseUrl = getInlineRowEndpointUrl(modelAdmin);
  const groups: InlineGroupContext[] = [];

  for (const entry of entries) {
    const { inline, prefix, pkName, formFields, allChildFields } = entry;
    const targetParent = parentInstance ?? undefined;

    const canAdd = !isParentViewOnly &&
      inline.hasAddPermission(request, targetParent);
    const canDeleteAny = !isParentViewOnly && inline.canDelete &&
      inline.hasDeletePermission(request, targetParent);

    const minNum = inline.getMinNum(request, parentInstance);
    const maxNum = inline.getMaxNum(request, parentInstance);
    const configuredExtra = inline.getExtra(request, parentInstance);

    const existingCount = entry.existingChildren.length;
    let extraCount = 0;
    if (canAdd) {
      const desiredTotal = Math.max(existingCount + configuredExtra, minNum);
      const cappedTotal = maxNum !== null
        ? Math.min(desiredTotal, Math.max(existingCount, maxNum))
        : desiredTotal;
      extraCount = Math.max(0, cappedTotal - existingCount);
    }

    const showDeleteColumn = canDeleteAny &&
      (existingCount > 0 || canAdd);

    const rows: InlineRowContext[] = [];

    // Existing child rows
    for (let i = 0; i < existingCount; i++) {
      const child = entry.existingChildren[i];
      const pk = readPrimaryKey(child, pkName);
      const childValues = serializeChildInstance(child, allChildFields);
      const canChangeChild = !isParentViewOnly &&
        inline.hasChangePermission(request, child);
      const canDeleteChild = !isParentViewOnly && inline.canDelete &&
        inline.hasDeletePermission(request, child);

      rows.push(
        buildInlineRowContext({
          inline,
          prefix,
          pkName,
          formFields,
          index: i,
          values: childValues,
          fieldErrors: {},
          rowErrors: [],
          pkValue: pk !== null && pk !== undefined ? String(pk) : "",
          isExisting: true,
          isDeleted: false,
          isRowReadonly: !canChangeChild,
          canDeleteRow: canDeleteChild,
          showDeleteCell: showDeleteColumn,
          mediaUrl,
        }),
      );
    }

    // Extra blank rows
    const defaults = buildDefaultChildValues(formFields);
    for (let j = 0; j < extraCount; j++) {
      const idx = existingCount + j;
      rows.push(
        buildInlineRowContext({
          inline,
          prefix,
          pkName,
          formFields,
          index: idx,
          values: { ...defaults },
          fieldErrors: {},
          rowErrors: [],
          pkValue: "",
          isExisting: false,
          isDeleted: false,
          isRowReadonly: false,
          canDeleteRow: false,
          showDeleteCell: showDeleteColumn,
          mediaUrl,
        }),
      );
    }

    const totalForms = rows.length;
    const canAddMore = canAdd && (maxNum === null || totalForms < maxNum);
    const readonlyFields = inline.readonlyFields ?? [];

    const headers = formFields.map((f) => ({
      name: f.name,
      label: f.options.verboseName ?? humanize(f.name),
      required: !isParentViewOnly && !readonlyFields.includes(f.name) &&
        f.isEditable && !f.isPrimaryKey && f.isRequired,
      helpText: f.options.helpText ?? "",
    }));

    const group: InlineGroupContext = {
      prefix,
      verboseName: inline.getVerboseName(),
      verboseNamePlural: inline.getVerboseNamePlural(),
      isTabular: inline.layout === "tabular",
      extraClasses: (inline.classes ?? []).join(" "),
      totalForms,
      initialForms: existingCount,
      minNum,
      maxNum: maxNum !== null ? String(maxNum) : "",
      showDeleteColumn,
      canAddMore,
      addRowUrl: buildAddRowUrl(addRowBaseUrl, prefix, totalForms, parentId),
      nonFormErrors: [],
      headers,
      rows,
    };

    const html = await renderAdminTemplate(inline.template, { inline: group });
    group.renderedHtml = markSafe(html);
    groups.push(group);
  }

  return groups;
}

/**
 * Render inline groups after a failed POST validation or save error so the
 * user sees their submitted inline inputs and error messages preserved.
 */
export async function buildInlineGroupsFromPlans(options: {
  modelAdmin: ModelAdmin;
  plans: ParsedInlinePlan[];
  request: Request;
  parentInstance: Model | null;
  parentId?: string;
}): Promise<InlineGroupContext[]> {
  const { modelAdmin, plans, request, parentInstance, parentId } = options;
  const addRowBaseUrl = getInlineRowEndpointUrl(modelAdmin);
  const groups: InlineGroupContext[] = [];

  for (const plan of plans) {
    const { entry } = plan;
    const { inline, prefix, formFields } = entry;
    const targetParent = parentInstance ?? undefined;

    const canAdd = inline.hasAddPermission(request, targetParent);
    const canDeleteAny = inline.canDelete &&
      inline.hasDeletePermission(request, targetParent);
    const minNum = inline.getMinNum(request, parentInstance);
    const maxNum = inline.getMaxNum(request, parentInstance);
    const readonlyFields = inline.readonlyFields ?? [];

    const showDeleteColumn = canDeleteAny &&
      (plan.initialForms > 0 || canAdd);
    const canAddMore = canAdd && (maxNum === null || plan.totalForms < maxNum);

    const headers = formFields.map((f) => ({
      name: f.name,
      label: f.options.verboseName ?? humanize(f.name),
      required: !readonlyFields.includes(f.name) && f.isEditable &&
        !f.isPrimaryKey && f.isRequired,
      helpText: f.options.helpText ?? "",
    }));

    const group: InlineGroupContext = {
      prefix,
      verboseName: inline.getVerboseName(),
      verboseNamePlural: inline.getVerboseNamePlural(),
      isTabular: inline.layout === "tabular",
      extraClasses: (inline.classes ?? []).join(" "),
      totalForms: plan.totalForms,
      initialForms: plan.initialForms,
      minNum,
      maxNum: maxNum !== null ? String(maxNum) : "",
      showDeleteColumn,
      canAddMore,
      addRowUrl: buildAddRowUrl(
        addRowBaseUrl,
        prefix,
        plan.totalForms,
        parentId,
      ),
      nonFormErrors: plan.nonFormErrors,
      headers,
      rows: plan.rowContexts,
    };

    const html = await renderAdminTemplate(inline.template, { inline: group });
    group.renderedHtml = markSafe(html);
    groups.push(group);
  }

  return groups;
}

// =============================================================================
// POST Formset Parsing & Validation
// =============================================================================

function isNewRowPopulated(
  formFields: FieldInfo[],
  readonlyFields: string[],
  rawRow: Record<string, string | File | undefined>,
): boolean {
  for (const field of formFields) {
    if (!field.isEditable || field.isPrimaryKey) continue;
    if (readonlyFields.includes(field.name)) continue;

    const raw = rawRow[field.name];

    if (field.type === "FileField" || field.type === "ImageField") {
      if (raw instanceof File && raw.size > 0) return true;
      if (typeof raw === "string" && raw !== "") return true;
      continue;
    }

    if (field.type === "BooleanField") {
      const submitted = raw === "on" || raw === "true" || raw === "1";
      const defaultVal = Boolean(field.options.default ?? false);
      if (submitted !== defaultVal) return true;
      continue;
    }

    const rawStr = typeof raw === "string" ? raw : "";
    if (rawStr === "") continue;

    const defaultVal = field.options.default;
    const defaultStr = defaultVal !== undefined && defaultVal !== null &&
        typeof defaultVal !== "function"
      ? String(defaultVal)
      : "";

    if (rawStr !== defaultStr) {
      return true;
    }
  }
  return false;
}

async function processAndValidateInlineRow(
  inline: InlineModelAdmin,
  formFields: FieldInfo[],
  rawRow: Record<string, string | File | undefined>,
  request: Request,
  existingChild: Model | null,
): Promise<{
  data: Record<string, unknown>;
  fieldErrors: Record<string, string[]>;
  rowErrors: string[];
  isValid: boolean;
}> {
  const readonlyFields = inline.readonlyFields ?? [];
  const data: Record<string, unknown> = {};
  const validationInput: Record<string, unknown> = {};
  const fieldErrors: Record<string, string[]> = {};

  for (const field of formFields) {
    if (!field.isEditable || field.isPrimaryKey) continue;
    if (readonlyFields.includes(field.name)) continue;

    const raw = rawRow[field.name];
    const errs: string[] = [];

    if (field.type === "BooleanField") {
      const boolVal = raw === "on" || raw === "true" || raw === "1";
      data[field.name] = boolVal;
      validationInput[field.name] = boolVal;
      continue;
    }

    if (field.type === "FileField" || field.type === "ImageField") {
      if (raw instanceof File && raw.size > 0) {
        if (isStorageInitialized()) {
          try {
            const savedPath = await getStorage().save(raw.name, raw);
            data[field.name] = savedPath;
            validationInput[field.name] = savedPath;
          } catch (err) {
            errs.push(`Failed to upload file: ${String(err)}`);
            fieldErrors[field.name] = errs;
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
          errs.push("This field is required.");
          fieldErrors[field.name] = errs;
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
        errs.push("This field is required.");
        fieldErrors[field.name] = errs;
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

    if (
      field.type === "IntegerField" ||
      field.type === "AutoField" ||
      field.type === "ForeignKey" ||
      field.type === "OneToOneField"
    ) {
      const num = parseInt(rawStr, 10);
      if (isNaN(num)) {
        errs.push("Enter a whole number.");
        fieldErrors[field.name] = errs;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = num;
      validationInput[field.name] = num;
    } else if (field.type === "FloatField" || field.type === "DecimalField") {
      const num = parseFloat(rawStr);
      if (isNaN(num)) {
        errs.push("Enter a number.");
        fieldErrors[field.name] = errs;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = num;
      validationInput[field.name] = num;
    } else if (field.type === "DateTimeField" || field.type === "DateField") {
      const d = new Date(rawStr);
      if (isNaN(d.getTime())) {
        errs.push("Enter a valid date/time.");
        fieldErrors[field.name] = errs;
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
        errs.push("Enter valid JSON.");
        fieldErrors[field.name] = errs;
        validationInput[field.name] = rawStr;
        continue;
      }
    } else {
      if (
        field.options.maxLength !== undefined &&
        rawStr.length > field.options.maxLength
      ) {
        errs.push(
          `Ensure this value has at most ${field.options.maxLength} characters.`,
        );
        fieldErrors[field.name] = errs;
        validationInput[field.name] = rawStr;
        continue;
      }
      data[field.name] = rawStr;
      validationInput[field.name] = rawStr;
    }
  }

  const hookResult = await inline.validateForm(
    validationInput,
    request,
    existingChild,
  );
  const rowErrors: string[] = [];

  if (hookResult && hookResult.errors) {
    for (const [key, messages] of Object.entries(hookResult.errors)) {
      if (!Array.isArray(messages) || messages.length === 0) continue;
      if (key === "__all__") {
        for (const msg of messages) {
          if (!rowErrors.includes(msg)) rowErrors.push(msg);
        }
        continue;
      }
      const existing = fieldErrors[key] ?? [];
      for (const msg of messages) {
        if (!existing.includes(msg)) existing.push(msg);
      }
      fieldErrors[key] = existing;
    }
  }

  const isValid = (hookResult ? hookResult.valid : true) &&
    Object.keys(fieldErrors).length === 0 &&
    rowErrors.length === 0;

  return { data, fieldErrors, rowErrors, isValid };
}

/**
 * Parse and validate all submitted inline formsets against permissions,
 * field constraints, `validateForm`, `minNum`, and `maxNum`.
 */
export async function parseAndValidateInlines(options: {
  entries: ResolvedInlineEntry[];
  formData: Record<string, string | File>;
  request: Request;
  parentInstance: Model | null;
  mediaUrl?: string;
}): Promise<{
  plans: ParsedInlinePlan[];
  isValid: boolean;
  forbiddenResponse?: Response;
}> {
  const { entries, formData, request, parentInstance, mediaUrl } = options;
  const plans: ParsedInlinePlan[] = [];
  let allValid = true;

  for (const entry of entries) {
    const { inline, prefix, pkName, formFields, allChildFields } = entry;
    const targetParent = parentInstance ?? undefined;
    const readonlyFields = inline.readonlyFields ?? [];

    const canAdd = inline.hasAddPermission(request, targetParent);
    const canDeleteAny = inline.canDelete &&
      inline.hasDeletePermission(request, targetParent);
    const minNum = inline.getMinNum(request, parentInstance);
    const maxNum = inline.getMaxNum(request, parentInstance);

    const totalFormsRaw = formData[`${prefix}-TOTAL_FORMS`];
    const hasManagementForm = totalFormsRaw !== undefined;
    const totalForms = hasManagementForm
      ? Math.max(0, parseInt(String(totalFormsRaw), 10) || 0)
      : entry.existingChildren.length;

    const initialForms = entry.existingChildren.length;
    const showDeleteColumn = canDeleteAny && (initialForms > 0 || canAdd);

    const toCreate: ParsedInlinePlan["toCreate"] = [];
    const toUpdate: ParsedInlinePlan["toUpdate"] = [];
    const toDelete: Model[] = [];
    const nonFormErrors: string[] = [];
    const rowContexts: InlineRowContext[] = [];
    let inlineHasErrors = false;

    if (!hasManagementForm) {
      // No management form submitted — preserve existing children untouched
      for (let i = 0; i < initialForms; i++) {
        const child = entry.existingChildren[i];
        const pk = readPrimaryKey(child, pkName);
        const childValues = serializeChildInstance(child, allChildFields);
        const canChangeChild = inline.hasChangePermission(request, child);
        const canDeleteChild = inline.canDelete &&
          inline.hasDeletePermission(request, child);

        rowContexts.push(
          buildInlineRowContext({
            inline,
            prefix,
            pkName,
            formFields,
            index: i,
            values: childValues,
            fieldErrors: {},
            rowErrors: [],
            pkValue: pk !== null && pk !== undefined ? String(pk) : "",
            isExisting: true,
            isDeleted: false,
            isRowReadonly: !canChangeChild,
            canDeleteRow: canDeleteChild,
            showDeleteCell: showDeleteColumn,
            mediaUrl,
          }),
        );
      }
    } else {
      for (let i = 0; i < totalForms; i++) {
        const rawPkVal = formData[`${prefix}-${i}-${pkName}`];
        const pkStr = typeof rawPkVal === "string" ? rawPkVal.trim() : "";

        const deleteRaw = formData[`${prefix}-${i}-DELETE`];
        const isDeleteChecked = deleteRaw === "on" || deleteRaw === "true" ||
          deleteRaw === "1";

        const rawRow: Record<string, string | File | undefined> = {};
        const displayValues: Record<string, unknown> = {};
        for (const f of formFields) {
          const val = formData[`${prefix}-${i}-${f.name}`];
          rawRow[f.name] = val;
          if (f.type === "BooleanField") {
            displayValues[f.name] = val === "on" || val === "true" ||
              val === "1";
          } else if (typeof val === "string") {
            displayValues[f.name] = val;
          }
        }

        if (pkStr !== "") {
          // Existing child lookup — MUST belong to current parent (IDOR guard)
          const existingChild = entry.existingById.get(pkStr);
          if (!existingChild) {
            inlineHasErrors = true;
            const errMsg = "Invalid inline object reference.";
            nonFormErrors.push(errMsg);
            rowContexts.push(
              buildInlineRowContext({
                inline,
                prefix,
                pkName,
                formFields,
                index: i,
                values: displayValues,
                fieldErrors: {},
                rowErrors: [errMsg],
                pkValue: pkStr,
                isExisting: true,
                isDeleted: isDeleteChecked,
                isRowReadonly: false,
                canDeleteRow: false,
                showDeleteCell: showDeleteColumn,
                mediaUrl,
              }),
            );
            continue;
          }

          const existingValues = serializeChildInstance(
            existingChild,
            allChildFields,
          );
          const canChangeChild = inline.hasChangePermission(
            request,
            existingChild,
          );
          const canDeleteChild = inline.canDelete &&
            inline.hasDeletePermission(request, existingChild);

          if (isDeleteChecked) {
            if (!canDeleteChild) {
              return {
                plans,
                isValid: false,
                forbiddenResponse: new Response(
                  `Forbidden: delete permission required for inline '${inline.getVerboseName()}'.`,
                  {
                    status: 403,
                    headers: { "Content-Type": "text/plain; charset=utf-8" },
                  },
                ),
              };
            }
            toDelete.push(existingChild);
            rowContexts.push(
              buildInlineRowContext({
                inline,
                prefix,
                pkName,
                formFields,
                index: i,
                values: canChangeChild
                  ? { ...existingValues, ...displayValues }
                  : existingValues,
                fieldErrors: {},
                rowErrors: [],
                pkValue: pkStr,
                isExisting: true,
                isDeleted: true,
                isRowReadonly: !canChangeChild,
                canDeleteRow: canDeleteChild,
                showDeleteCell: showDeleteColumn,
                mediaUrl,
              }),
            );
            continue;
          }

          if (!canChangeChild) {
            // Read-only existing child: ignore forged POST edits and preserve DB state
            rowContexts.push(
              buildInlineRowContext({
                inline,
                prefix,
                pkName,
                formFields,
                index: i,
                values: existingValues,
                fieldErrors: {},
                rowErrors: [],
                pkValue: pkStr,
                isExisting: true,
                isDeleted: false,
                isRowReadonly: true,
                canDeleteRow: canDeleteChild,
                showDeleteCell: showDeleteColumn,
                mediaUrl,
              }),
            );
            continue;
          }

          const validated = await processAndValidateInlineRow(
            inline,
            formFields,
            rawRow,
            request,
            existingChild,
          );
          if (!validated.isValid) {
            inlineHasErrors = true;
          } else {
            toUpdate.push({ instance: existingChild, data: validated.data });
          }

          rowContexts.push(
            buildInlineRowContext({
              inline,
              prefix,
              pkName,
              formFields,
              index: i,
              values: { ...existingValues, ...displayValues },
              fieldErrors: validated.fieldErrors,
              rowErrors: validated.rowErrors,
              pkValue: pkStr,
              isExisting: true,
              isDeleted: false,
              isRowReadonly: false,
              canDeleteRow: canDeleteChild,
              showDeleteCell: showDeleteColumn,
              mediaUrl,
            }),
          );
        } else {
          // New (extra) row
          if (isDeleteChecked) {
            // Skip unsaved row marked for deletion
            continue;
          }

          const populated = isNewRowPopulated(
            formFields,
            readonlyFields,
            rawRow,
          );
          if (!populated) {
            // Blank untouched extra row — preserve in re-render context if needed, do not save
            rowContexts.push(
              buildInlineRowContext({
                inline,
                prefix,
                pkName,
                formFields,
                index: i,
                values: {
                  ...buildDefaultChildValues(formFields),
                  ...displayValues,
                },
                fieldErrors: {},
                rowErrors: [],
                pkValue: "",
                isExisting: false,
                isDeleted: false,
                isRowReadonly: !canAdd,
                canDeleteRow: false,
                showDeleteCell: showDeleteColumn,
                mediaUrl,
              }),
            );
            continue;
          }

          if (!canAdd) {
            return {
              plans,
              isValid: false,
              forbiddenResponse: new Response(
                `Forbidden: add permission required for inline '${inline.getVerboseName()}'.`,
                {
                  status: 403,
                  headers: { "Content-Type": "text/plain; charset=utf-8" },
                },
              ),
            };
          }

          const validated = await processAndValidateInlineRow(
            inline,
            formFields,
            rawRow,
            request,
            null,
          );
          if (!validated.isValid) {
            inlineHasErrors = true;
          } else {
            toCreate.push({ data: validated.data });
          }

          rowContexts.push(
            buildInlineRowContext({
              inline,
              prefix,
              pkName,
              formFields,
              index: i,
              values: displayValues,
              fieldErrors: validated.fieldErrors,
              rowErrors: validated.rowErrors,
              pkValue: "",
              isExisting: false,
              isDeleted: false,
              isRowReadonly: false,
              canDeleteRow: false,
              showDeleteCell: showDeleteColumn,
              mediaUrl,
            }),
          );
        }
      }
    }

    // Check minNum / maxNum constraints on the resulting active child count
    const resultingCount = (initialForms - toDelete.length) + toCreate.length;
    if (minNum > 0 && resultingCount < minNum) {
      inlineHasErrors = true;
      nonFormErrors.push(
        `Please submit at least ${minNum} ${
          minNum === 1 ? inline.getVerboseName() : inline.getVerboseNamePlural()
        }.`,
      );
    }
    if (maxNum !== null && resultingCount > maxNum) {
      inlineHasErrors = true;
      nonFormErrors.push(
        `Please submit at most ${maxNum} ${
          maxNum === 1 ? inline.getVerboseName() : inline.getVerboseNamePlural()
        }.`,
      );
    }

    if (inlineHasErrors) {
      allValid = false;
    }

    plans.push({
      entry,
      toCreate,
      toUpdate,
      toDelete,
      nonFormErrors,
      rowContexts,
      totalForms: rowContexts.length,
      initialForms,
      hasErrors: inlineHasErrors,
    });
  }

  return { plans, isValid: allValid };
}

// =============================================================================
// Persist Inline Plans (Called Inside atomic() Transaction)
// =============================================================================

export async function saveInlinePlans(options: {
  plans: ParsedInlinePlan[];
  parentId: unknown;
  request: Request;
  backend: DatabaseBackend;
}): Promise<void> {
  const { plans, parentId, request, backend } = options;

  for (const plan of plans) {
    const { inline, fkField } = plan.entry;

    // 1. Delete marked existing children
    for (const child of plan.toDelete) {
      await inline.deleteModel(request, child);
    }

    // 2. Update modified existing children
    for (const { instance, data } of plan.toUpdate) {
      const r = instance as unknown as Record<
        string,
        { set?(v: unknown): void }
      >;
      for (const [key, value] of Object.entries(data)) {
        if (r[key] && typeof r[key].set === "function") {
          r[key].set(value);
        }
      }
      await inline.saveModel(request, instance, data, true);
    }

    // 3. Create new children bound to parent PK
    for (const { data } of plan.toCreate) {
      const child = new inline.model();
      if (
        typeof (child as unknown as {
          setBackend?: (b: DatabaseBackend) => void;
        }).setBackend === "function"
      ) {
        (child as unknown as { setBackend(b: DatabaseBackend): void })
          .setBackend(backend);
      }

      const r = child as unknown as Record<string, { set?(v: unknown): void }>;
      for (const [key, value] of Object.entries(data)) {
        if (r[key] && typeof r[key].set === "function") {
          r[key].set(value);
        }
      }

      // Bind parent ForeignKey field
      const fkTarget = r[fkField.name];
      if (fkTarget && typeof fkTarget.set === "function") {
        fkTarget.set(parentId);
      }

      await inline.saveModel(
        request,
        child,
        { ...data, [fkField.name]: parentId },
        false,
      );
    }
  }
}

// =============================================================================
// HTMX Add-Row Fragment Renderer
// =============================================================================

export async function renderInlineRowFragment(options: {
  modelAdmin: ModelAdmin;
  entry: ResolvedInlineEntry;
  index: number;
  request: Request;
  parentInstance: Model | null;
  parentId?: string;
  mediaUrl?: string;
}): Promise<Response> {
  const {
    modelAdmin,
    entry,
    index,
    request,
    parentInstance,
    parentId,
    mediaUrl,
  } = options;
  const { inline, prefix, pkName, formFields } = entry;
  const targetParent = parentInstance ?? undefined;

  if (!inline.hasAddPermission(request, targetParent)) {
    return new Response("Forbidden: add permission required.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const maxNum = inline.getMaxNum(request, parentInstance);
  if (maxNum !== null && index >= maxNum) {
    return new Response("Maximum number of inline forms reached.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const canDeleteAny = inline.canDelete &&
    inline.hasDeletePermission(request, targetParent);
  const showDeleteColumn = canDeleteAny &&
    (entry.existingChildren.length > 0 || true);

  const row = buildInlineRowContext({
    inline,
    prefix,
    pkName,
    formFields,
    index,
    values: buildDefaultChildValues(formFields),
    fieldErrors: {},
    rowErrors: [],
    pkValue: "",
    isExisting: false,
    isDeleted: false,
    isRowReadonly: false,
    canDeleteRow: false,
    showDeleteCell: showDeleteColumn,
    mediaUrl,
  });

  const nextTotalForms = index + 1;
  const canAddMore = maxNum === null || nextTotalForms < maxNum;
  const nextAddRowUrl = buildAddRowUrl(
    getInlineRowEndpointUrl(modelAdmin),
    prefix,
    nextTotalForms,
    parentId,
  );

  const html = await renderAdminTemplate(
    "admin/edit_inline/htmx_row_response.html",
    {
      isTabular: inline.layout === "tabular",
      row,
      prefix,
      verboseName: inline.getVerboseName(),
      nextTotalForms,
      canAddMore,
      nextAddRowUrl,
    },
  );

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
