/**
 * ModelAdmin class for Alexi Admin
 *
 * This module defines the ModelAdmin class which controls how models
 * are displayed, filtered, searched, ordered, validated, saved, deleted,
 * and authorized in the admin interface.
 *
 * @module
 */

import { CompositePrimaryKey, ForeignKey } from "../db/mod.ts";
import type { DatabaseBackend, Model } from "../db/mod.ts";
import { Q } from "../db/mod.ts";
import type {
  Fieldset,
  InlineModelAdminClass,
  ModelAdminBase,
  ModelClass,
} from "./options.ts";
import { DEFAULT_MODEL_ADMIN_OPTIONS } from "./options.ts";
import type { InlineModelAdmin } from "./inline.ts";
import {
  getEditableFields,
  getModelFields,
  getModelMeta,
} from "./introspection.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Result of a paginate() call.
 */
export interface PaginationResult<T extends Model> {
  objects: T[];
  totalCount: number;
  currentPage: number;
  totalPages: number;
  hasPrevious: boolean;
  hasNext: boolean;
}

/**
 * Signature for a standalone Django-style admin bulk action function.
 *
 * Optionally attach a `shortDescription` property to customize the dropdown
 * label in the changelist view.
 */
export interface AdminActionFn {
  (
    modelAdmin: ModelAdmin,
    request: Request,
    queryset: unknown,
  ): Promise<Response | string | void> | Response | string | void;
  shortDescription?: string;
}

/**
 * Result of executing a bulk action via `ModelAdmin.executeAction()`.
 */
export interface ExecuteActionResult {
  executed: boolean;
  response?: Response;
  message?: string;
  affectedCount?: number;
}

// Internal type alias for a QuerySet-like object
type AnyQuerySet = {
  filter(
    conditions: Record<string, unknown>,
  ): AnyQuerySet;
  orderBy(...fields: string[]): AnyQuerySet;
  offset(n: number): AnyQuerySet;
  limit(n: number): AnyQuerySet;
  selectRelated?(...relations: string[]): AnyQuerySet;
  count(): Promise<number>;
  fetch(): Promise<{ array(): unknown[] }>;
  get?(conditions: Record<string, unknown>): Promise<unknown>;
};

// =============================================================================
// Internal Helpers
// =============================================================================

/**
 * Normalize a value returned by `getQueryset()` — accepts either a `QuerySet`
 * or a `Manager` (for backwards compatibility with overrides returning
 * `Model.objects`).
 */
export function normalizeQueryset(
  qsOrManager: unknown,
  backend?: DatabaseBackend,
): AnyQuerySet {
  const obj = qsOrManager as Record<string, unknown>;
  if (
    obj &&
    typeof obj["all"] === "function" &&
    typeof obj["fetch"] !== "function"
  ) {
    // It is a Manager
    if (backend && typeof obj["using"] === "function") {
      return (obj["using"] as (b: DatabaseBackend) => { all(): AnyQuerySet })(
        backend,
      ).all();
    }
    return (obj["all"] as () => AnyQuerySet)();
  }
  return qsOrManager as AnyQuerySet;
}

/**
 * Encode a composite primary key tuple into a lossless, URL-segment-safe string.
 *
 * Uses `,` as the component separator and `~` escaping (`~t` for `~`, `~c` for
 * `,`, `~s` for `/`, `~p` for `%`) so values remain safe across URL routing
 * and percent-decoding layers while keeping common keys readable
 * (e.g. `[42, "2026-01"]` → `"42,2026-01"`).
 */
export function encodeCompositePk(values: readonly unknown[]): string {
  return values
    .map((v) =>
      String(v ?? "")
        .replaceAll("~", "~t")
        .replaceAll(",", "~c")
        .replaceAll("/", "~s")
        .replaceAll("%", "~p")
    )
    .join(",");
}

/**
 * Decode a URL-encoded composite primary key string back into raw component
 * strings.
 *
 * Throws if the decoded component count does not match `expectedLength`.
 */
export function decodeCompositePk(
  raw: string,
  expectedLength: number,
): string[] {
  const parts = raw.split(",");
  if (parts.length !== expectedLength) {
    throw new Error(
      `Invalid composite primary key "${raw}": expected ${expectedLength} components, got ${parts.length}.`,
    );
  }
  return parts.map((part) =>
    part.replace(/~([tcsp])/g, (_match, code: string) => {
      switch (code) {
        case "t":
          return "~";
        case "c":
          return ",";
        case "s":
          return "/";
        case "p":
          return "%";
        default:
          return _match;
      }
    })
  );
}

/**
 * Encode a model instance's (or plain serialized row's) primary key into its
 * admin URL identifier string (handles both single and composite primary keys).
 */
export function encodeObjectPk(
  model: ModelClass,
  instanceOrRow: Model | Record<string, unknown>,
): string {
  const meta = getModelMeta(model);
  if (meta.isCompositePrimaryKey) {
    if (
      "pk" in instanceOrRow &&
      Array.isArray((instanceOrRow as { pk?: unknown }).pk)
    ) {
      return encodeCompositePk(
        (instanceOrRow as { pk: unknown[] }).pk,
      );
    }
    const r = instanceOrRow as Record<string, unknown>;
    const values = meta.primaryKeyFields.map((fieldName) => {
      const v = r[fieldName];
      if (v && typeof v === "object") {
        if ("isLoaded" in v) return (v as unknown as { id: unknown }).id;
        if ("get" in v) return (v as { get(): unknown }).get();
      }
      return v;
    });
    return encodeCompositePk(values);
  }

  const r = instanceOrRow as Record<string, unknown>;
  const fieldVal = r[meta.primaryKey];
  if (fieldVal && typeof fieldVal === "object") {
    if ("isLoaded" in fieldVal) {
      return String((fieldVal as unknown as { id: unknown }).id ?? "");
    }
    if ("get" in fieldVal) {
      return String((fieldVal as { get(): unknown }).get() ?? "");
    }
  }
  if (fieldVal !== undefined && fieldVal !== null) {
    return String(fieldVal);
  }
  return String((instanceOrRow as { pk?: unknown }).pk ?? "");
}

function coerceSingleFieldValue(
  field: unknown,
  rawVal: unknown,
): unknown {
  if (typeof rawVal === "number") return rawVal;
  if (typeof rawVal !== "string") return rawVal;

  const fieldType = (field as { constructor?: { name?: string } })?.constructor
    ?.name;
  let isInteger = fieldType === "AutoField" || fieldType === "IntegerField";

  if (!isInteger && field instanceof ForeignKey) {
    const relatedModel = field.getRelatedModel();
    if (relatedModel) {
      try {
        const relInst = new relatedModel() as Model;
        const target = field.toField && field.toField !== "id"
          ? relInst.getFields()[field.toField]
          : relInst.getPrimaryKeyField();
        const targetType = target?.constructor?.name;
        if (targetType === "AutoField" || targetType === "IntegerField") {
          isInteger = true;
        }
      } catch {
        // Fallback to integer heuristic below
      }
    } else if (/^-?\d+$/.test(rawVal)) {
      isInteger = true;
    }
  }

  if (isInteger) {
    const parsed = parseInt(rawVal, 10);
    if (!Number.isNaN(parsed) && String(parsed) === rawVal.trim()) {
      return parsed;
    }
  }
  return rawVal;
}

/**
 * Coerce a primary key value (or URL-encoded composite primary key string) to
 * the model's expected runtime primary key type:
 * - Single PK: number for AutoField / IntegerField, string otherwise.
 * - Composite PK: coerced tuple array `[v1, v2, ...]`.
 */
export function coercePrimaryKey(
  model: ModelClass,
  rawId: unknown,
): unknown {
  const instance = new model();
  const pkField = instance.getPrimaryKeyField();

  if (pkField instanceof CompositePrimaryKey) {
    const pkFields = instance.getPrimaryKeyFields();
    const rawParts = Array.isArray(rawId)
      ? rawId
      : decodeCompositePk(String(rawId), pkFields.length);
    if (rawParts.length !== pkFields.length) {
      throw new Error(
        `Invalid composite primary key for ${model.name}: expected ${pkFields.length} components, got ${rawParts.length}.`,
      );
    }
    return pkFields.map((f, i) => coerceSingleFieldValue(f, rawParts[i]));
  }

  if (typeof rawId === "number") return rawId;
  const fields = getModelFields(model);
  const metaPk = fields.find((f) => f.isPrimaryKey);
  const isIntegerPk = metaPk?.type === "AutoField" ||
    metaPk?.type === "IntegerField";
  if (isIntegerPk && typeof rawId === "string") {
    const parsed = parseInt(rawId, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return rawId;
}

// =============================================================================
// ModelAdmin Class
// =============================================================================

/**
 * ModelAdmin controls the display and behavior of a model in the admin interface.
 *
 * @example
 * ```typescript
 * class ArticleAdmin extends ModelAdmin {
 *   listDisplay = ["id", "title", "createdAt"];
 *   searchFields = ["title", "content"];
 *   listFilter = ["status", "category"];
 *   ordering = ["-createdAt"];
 * }
 * ```
 */
export class ModelAdmin implements ModelAdminBase {
  /**
   * The model this admin is for.
   * Set automatically when registering with AdminSite.
   */
  model: ModelClass = null as unknown as ModelClass;

  /**
   * Reference to the AdminSite this admin belongs to.
   * Set automatically when registering.
   */
  // deno-lint-ignore no-explicit-any
  protected _site: any = null;

  /**
   * Fields to display as columns in the list view.
   * If empty, displays all fields.
   */
  listDisplay: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.listDisplay];

  /**
   * Fields that are searchable via the search box.
   */
  searchFields: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.searchFields];

  /**
   * Fields to use for filtering in the sidebar.
   */
  listFilter: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.listFilter];

  /**
   * Default ordering for the list view.
   * Use "-fieldname" for descending order.
   */
  ordering: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.ordering];

  /**
   * Fields to show in the edit/create form.
   * If empty, displays all editable fields.
   */
  fields: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.fields];

  /**
   * Fields that are displayed but cannot be edited.
   */
  readonlyFields: string[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.readonlyFields];

  /**
   * Group fields into fieldsets with titles.
   */
  fieldsets: Fieldset[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.fieldsets];

  /**
   * Number of items per page in list view.
   */
  listPerPage: number = DEFAULT_MODEL_ADMIN_OPTIONS.listPerPage;

  /**
   * Maximum items to show when selecting related objects.
   */
  listMaxShowAll: number = DEFAULT_MODEL_ADMIN_OPTIONS.listMaxShowAll;

  /**
   * Fields that are clickable links to the detail page.
   * Defaults to the first field in listDisplay.
   */
  listDisplayLinks: string[] = [
    ...DEFAULT_MODEL_ADMIN_OPTIONS.listDisplayLinks,
  ];

  /**
   * Whether to show the "save as new" button.
   */
  saveAsNew: boolean = DEFAULT_MODEL_ADMIN_OPTIONS.saveAsNew;

  /**
   * Whether to show the "save and continue editing" button.
   */
  saveContinue: boolean = DEFAULT_MODEL_ADMIN_OPTIONS.saveContinue;

  /**
   * Date field to use for date hierarchy navigation.
   */
  dateHierarchy: string = DEFAULT_MODEL_ADMIN_OPTIONS.dateHierarchy;

  /**
   * Available bulk actions.
   * Entries may be method names on this `ModelAdmin` (including built-in
   * `"delete_selected"`) or standalone {@link AdminActionFn} functions.
   */
  actions: Array<string | AdminActionFn> = [
    ...DEFAULT_MODEL_ADMIN_OPTIONS.actions,
  ];

  /**
   * Placeholder text for the search input.
   */
  searchPlaceholder: string = DEFAULT_MODEL_ADMIN_OPTIONS.searchPlaceholder;

  /**
   * String to display for empty/null values.
   */
  emptyValueDisplay: string = DEFAULT_MODEL_ADMIN_OPTIONS.emptyValueDisplay;

  /**
   * Inline model admin classes (subclasses of `TabularInline` /
   * `StackedInline` / `InlineModelAdmin`) rendered inside this model's
   * add/change form.
   */
  inlines: InlineModelAdminClass[] = [...DEFAULT_MODEL_ADMIN_OPTIONS.inlines];

  // ===========================================================================
  // Inline Methods
  // ===========================================================================

  /**
   * Instantiate configured `inlines` for a request and optional parent object,
   * filtering out any inline where the user has no view, add, change, or
   * delete permission.
   *
   * Mirrors Django's `ModelAdmin.get_inline_instances(request, obj)`.
   */
  getInlineInstances(
    request?: Request,
    obj?: Model | null,
  ): InlineModelAdmin[] {
    const instances: InlineModelAdmin[] = [];
    for (const InlineClass of this.inlines) {
      const inline = new InlineClass(
        this.model,
        this._site,
      ) as InlineModelAdmin;
      if (!inline.parentModel) {
        inline.parentModel = this.model;
      }
      // deno-lint-ignore no-explicit-any
      if (!(inline as any)._site && this._site) {
        // deno-lint-ignore no-explicit-any
        (inline as any)._site = this._site;
      }

      if (request !== undefined) {
        const target = obj ?? undefined;
        const hasAnyPerm = inline.hasViewPermission(request, target) ||
          inline.hasAddPermission(request, target) ||
          inline.hasChangePermission(request, target) ||
          inline.hasDeletePermission(request, target);
        if (!hasAnyPerm) {
          continue;
        }
      }

      instances.push(inline);
    }
    return instances;
  }

  // ===========================================================================
  // URL Generation Methods
  // ===========================================================================

  /**
   * Get the URL for the list view.
   */
  getListUrl(): string {
    return this._buildUrl("");
  }

  /**
   * Get the URL for the add/create view.
   */
  getAddUrl(): string {
    return this._buildUrl("add/");
  }

  /**
   * Get the URL for the detail/change view.
   */
  getDetailUrl(id: string): string {
    return this._buildUrl(`${id}/`);
  }

  /**
   * Get the URL for the delete view.
   */
  getDeleteUrl(id: string): string {
    return this._buildUrl(`${id}/delete/`);
  }

  /**
   * Build a URL for this model admin.
   */
  protected _buildUrl(suffix: string): string {
    const urlPrefix = this._site?.urlPrefix ?? "/admin";
    const modelName = this._getModelName();
    const normalizedPrefix = urlPrefix.startsWith("/")
      ? urlPrefix
      : `/${urlPrefix}`;
    const trimmedPrefix = normalizedPrefix.endsWith("/")
      ? normalizedPrefix.slice(0, -1)
      : normalizedPrefix;

    return `${trimmedPrefix}/${modelName}/${suffix}`;
  }

  /**
   * Get the lowercase model name for URLs.
   */
  protected _getModelName(): string {
    if (!this.model) return "";
    return this.model.name.toLowerCase();
  }

  // ===========================================================================
  // Display Helpers
  // ===========================================================================

  /**
   * Get the verbose name of the model.
   */
  getVerboseName(): string {
    const modelMeta =
      (this.model as unknown as { meta?: { verboseName?: string } })
        ?.meta;
    return modelMeta?.verboseName ?? this._humanize(this.model?.name ?? "");
  }

  /**
   * Get the plural verbose name of the model.
   */
  getVerboseNamePlural(): string {
    const modelMeta = (
      this.model as unknown as { meta?: { verboseNamePlural?: string } }
    )?.meta;
    return modelMeta?.verboseNamePlural ?? `${this.getVerboseName()}s`;
  }

  /**
   * Convert camelCase/PascalCase to human-readable text.
   */
  protected _humanize(str: string): string {
    return str
      .replace(/([A-Z])/g, " $1")
      .replace(/^./, (s) => s.toUpperCase())
      .trim();
  }

  // ===========================================================================
  // Queryset Methods
  // ===========================================================================

  /**
   * Get the base queryset for admin views (changelist, changeform, delete,
   * and bulk actions).
   *
   * Override this in subclasses to scope which objects are visible/editable
   * (e.g., filtering by `getRequestUser(request)`).
   *
   * Mirrors Django's `ModelAdmin.get_queryset(request)`.
   */
  getQueryset(
    _request?: Request,
    backend?: DatabaseBackend,
  ): unknown {
    const manager = (this.model as unknown as {
      objects: {
        using(b: DatabaseBackend): { all(): unknown };
        all(): unknown;
      };
    }).objects;

    return backend ? manager.using(backend).all() : manager.all();
  }

  /**
   * Apply search query to the queryset using `searchFields` with icontains OR
   * logic. Returns the queryset unchanged if `searchQuery` is empty or there
   * are no `searchFields` configured.
   */
  getSearchResults(
    queryset: unknown,
    searchQuery: string,
  ): unknown {
    if (!searchQuery || this.searchFields.length === 0) {
      return queryset;
    }

    // Build an OR Q object across all search fields using icontains
    const qs = queryset as AnyQuerySet;
    let combined: Q | null = null;
    for (const fieldName of this.searchFields) {
      const qObj = new Q({ [`${fieldName}__icontains`]: searchQuery });
      combined = combined ? combined.or(qObj) : qObj;
    }

    if (!combined) return queryset;
    return qs.filter(combined as unknown as Record<string, unknown>);
  }

  /**
   * Apply filter params from a URL query string to the queryset.
   * BooleanField params are coerced to booleans; date range params use
   * `__gte` / `__lte` lookups.
   *
   * @param queryset  - the base queryset
   * @param filterParams - raw URL search params (e.g. from `url.searchParams`)
   */
  getFilteredQueryset(
    queryset: unknown,
    filterParams: URLSearchParams,
  ): unknown {
    if (this.listFilter.length === 0) return queryset;

    const fields = getModelFields(this.model);
    let qs = queryset as AnyQuerySet;

    for (const fieldName of this.listFilter) {
      const field = fields.find((f) => f.name === fieldName);
      if (!field) continue;

      if (field.type === "DateTimeField" || field.type === "DateField") {
        const gteValue = filterParams.get(`${fieldName}__gte`);
        const lteValue = filterParams.get(`${fieldName}__lte`);
        if (gteValue) {
          qs = qs.filter({ [`${fieldName}__gte`]: gteValue });
        }
        if (lteValue) {
          qs = qs.filter({ [`${fieldName}__lte`]: lteValue });
        }
        const exactValue = filterParams.get(fieldName);
        if (exactValue) {
          qs = qs.filter({ [fieldName]: exactValue });
        }
        continue;
      }

      const paramValue = filterParams.get(fieldName);
      if (paramValue === null || paramValue === "") continue;

      if (field.type === "BooleanField") {
        qs = qs.filter({ [fieldName]: paramValue === "true" });
      } else if (
        field.type === "IntegerField" ||
        field.type === "AutoField" ||
        field.type === "ForeignKey"
      ) {
        const num = Number(paramValue);
        qs = qs.filter({ [fieldName]: Number.isNaN(num) ? paramValue : num });
      } else {
        qs = qs.filter({ [fieldName]: paramValue });
      }
    }

    return qs;
  }

  /**
   * Apply ordering to the queryset.
   * If `orderingParam` is provided (e.g. "title" or "-createdAt"), it is used.
   * Otherwise falls back to `this.ordering` if set.
   *
   * Ordering is only applied when the field is in `listDisplay` (security check).
   */
  getOrderedQueryset(
    queryset: unknown,
    orderingParam: string | null,
  ): unknown {
    const qs = queryset as AnyQuerySet;
    const displayFields = this.listDisplay.length > 0
      ? this.listDisplay
      : getModelFields(this.model).slice(0, 6).map((f) => f.name);

    if (orderingParam) {
      const fieldName = orderingParam.startsWith("-")
        ? orderingParam.slice(1)
        : orderingParam;
      if (displayFields.includes(fieldName)) {
        return qs.orderBy(orderingParam);
      }
    }

    if (this.ordering.length > 0) {
      return qs.orderBy(...this.ordering);
    }

    return qs;
  }

  /**
   * Paginate a queryset and return a `PaginationResult`.
   *
   * @param queryset  - the (filtered/ordered) queryset to paginate
   * @param page      - 1-based page number
   * @param pageSize  - items per page (defaults to `this.listPerPage`)
   */
  async paginate<T extends Model>(
    queryset: unknown,
    page: number,
    pageSize?: number,
  ): Promise<PaginationResult<T>> {
    const perPage = pageSize ?? this.listPerPage;
    const currentPage = Math.max(1, page);
    const qs = queryset as AnyQuerySet;

    const totalCount = await qs.count();
    const totalPages = Math.max(1, Math.ceil(totalCount / perPage));
    const safePage = Math.min(currentPage, totalPages);
    const startIndex = (safePage - 1) * perPage;

    const fetchedSet = await qs.offset(startIndex).limit(perPage).fetch();
    const objects = fetchedSet.array() as T[];

    return {
      objects,
      totalCount,
      currentPage: safePage,
      totalPages,
      hasPrevious: safePage > 1,
      hasNext: safePage < totalPages,
    };
  }

  // ===========================================================================
  // Form Methods
  // ===========================================================================

  /**
   * Get the list of fields to display in the form.
   * Uses `fields` if set, then `fieldsets` if set, otherwise auto-discovers
   * all editable fields from the model.
   */
  getFields(): string[] {
    if (this.fields.length > 0) {
      return this.fields;
    }

    if (this.fieldsets.length > 0) {
      return this.fieldsets.flatMap((fs) => fs.fields);
    }

    if (this.model) {
      return getEditableFields(this.model).map((f) => f.name);
    }

    return [];
  }

  /**
   * Check if a field is readonly.
   */
  isFieldReadonly(fieldName: string): boolean {
    return this.readonlyFields.includes(fieldName);
  }

  /**
   * Get the list of fields that should be links in the list view.
   * Defaults to the first field in listDisplay.
   */
  getListDisplayLinks(): string[] {
    if (this.listDisplayLinks.length > 0) {
      return this.listDisplayLinks;
    }

    // Default to first field in listDisplay
    if (this.listDisplay.length > 0) {
      return [this.listDisplay[0]];
    }

    return [];
  }

  // ===========================================================================
  // Validation Methods
  // ===========================================================================

  /**
   * Validate form data against model field constraints.
   *
   * Checks performed:
   * - Skips non-editable, auto, primary-key, readonly, and omitted fields
   * - Required fields (not blank, not null) must have a non-empty value
   * - CharField: value must not exceed `maxLength`
   * - IntegerField / FloatField: value must be a valid number
   * - DateField / DateTimeField: value must parse as a valid date
   *
   * Override in subclasses (synchronously or asynchronously) to add custom
   * field or cross-field (`__all__`) validation.
   */
  validateForm(
    data: Record<string, unknown>,
    _request?: Request,
    obj?: Model | null,
  ):
    | {
      valid: boolean;
      errors: Record<string, string[]>;
    }
    | Promise<{
      valid: boolean;
      errors: Record<string, string[]>;
    }> {
    const errors: Record<string, string[]> = {};
    const fields = getModelFields(this.model);
    const meta = getModelMeta(this.model);
    const compositePkReadonly = obj != null && meta.isCompositePrimaryKey
      ? new Set(meta.primaryKeyFields)
      : null;

    // Respect explicit fieldsets / fields configuration when present
    let activeFieldNames: Set<string> | null = null;
    if (this.fieldsets.length > 0) {
      activeFieldNames = new Set(this.fieldsets.flatMap((fs) => fs.fields));
    } else if (this.fields.length > 0) {
      activeFieldNames = new Set(this.fields);
    }

    for (const fieldInfo of fields) {
      if (
        !fieldInfo.isEditable ||
        fieldInfo.isAuto ||
        fieldInfo.isPrimaryKey ||
        this.readonlyFields.includes(fieldInfo.name) ||
        compositePkReadonly?.has(fieldInfo.name)
      ) {
        continue;
      }

      if (activeFieldNames && !activeFieldNames.has(fieldInfo.name)) {
        continue;
      }

      const fieldErrors: string[] = [];
      const rawValue = data[fieldInfo.name];
      const isEmpty = rawValue === null || rawValue === undefined ||
        rawValue === "";

      // Required check — skip if the field has a default value
      const hasDefault = fieldInfo.options.default !== undefined;
      if (fieldInfo.isRequired && isEmpty && !hasDefault) {
        fieldErrors.push("This field is required.");
      }

      if (!isEmpty) {
        const strVal = String(rawValue);

        // maxLength validation for CharField
        if (
          fieldInfo.type === "CharField" &&
          typeof fieldInfo.options.maxLength === "number"
        ) {
          if (strVal.length > fieldInfo.options.maxLength) {
            fieldErrors.push(
              `Ensure this value has at most ${fieldInfo.options.maxLength} characters (it has ${strVal.length}).`,
            );
          }
        }

        // Integer validation
        if (fieldInfo.type === "IntegerField") {
          const num = Number(rawValue);
          if (!Number.isInteger(num) || isNaN(num)) {
            fieldErrors.push("Enter a whole number.");
          }
        }

        // Float validation
        if (
          fieldInfo.type === "FloatField" || fieldInfo.type === "DecimalField"
        ) {
          if (isNaN(Number(rawValue))) {
            fieldErrors.push("Enter a number.");
          }
        }

        // Date / DateTime validation
        if (
          fieldInfo.type === "DateField" ||
          fieldInfo.type === "DateTimeField"
        ) {
          const d = rawValue instanceof Date
            ? rawValue
            : new Date(String(rawValue));
          if (isNaN(d.getTime())) {
            fieldErrors.push("Enter a valid date/time.");
          }
        }
      }

      if (fieldErrors.length > 0) {
        errors[fieldInfo.name] = fieldErrors;
      }
    }

    return { valid: Object.keys(errors).length === 0, errors };
  }

  // ===========================================================================
  // Persistence Hooks (saveModel / deleteModel / deleteQueryset)
  // ===========================================================================

  /**
   * Persist a model instance from the admin add/change form.
   *
   * Override in subclasses to inject audit fields (e.g. `createdBy` from
   * `getRequestUser(request)`), run side effects, or customize persistence.
   *
   * Mirrors Django's `ModelAdmin.save_model(request, obj, form, change)`.
   */
  async saveModel(
    _request: Request,
    obj: Model,
    _form: Record<string, unknown>,
    _change: boolean,
  ): Promise<void> {
    await obj.save();
  }

  /**
   * Delete a single model instance from the admin delete confirmation view.
   *
   * Override in subclasses to run pre-delete or post-delete logic.
   *
   * Mirrors Django's `ModelAdmin.delete_model(request, obj)`.
   */
  async deleteModel(
    _request: Request,
    obj: Model,
  ): Promise<void> {
    await obj.delete();
  }

  /**
   * Delete all objects in a queryset (used by the built-in `delete_selected`
   * bulk action).
   *
   * Mirrors Django's `ModelAdmin.delete_queryset(request, queryset)`.
   */
  async deleteQueryset(
    request: Request,
    queryset: unknown,
  ): Promise<number> {
    const qs = queryset as AnyQuerySet;
    const fetchedSet = await qs.fetch();
    const objects = fetchedSet.array() as Model[];

    let count = 0;
    for (const obj of objects) {
      await this.deleteModel(request, obj);
      count++;
    }
    return count;
  }

  // ===========================================================================
  // Action Methods
  // ===========================================================================

  /**
   * Delete selected objects by primary key IDs.
   *
   * @param ids     - list of primary key values to delete
   * @param backend - the database backend to use
   * @param request - optional incoming HTTP request (enables `getQueryset` / `deleteQueryset`)
   * @returns number of objects actually deleted
   */
  async deleteSelected(
    ids: unknown[],
    backend: DatabaseBackend,
    request?: Request,
  ): Promise<number> {
    if (ids.length === 0) return 0;

    const meta = getModelMeta(this.model);
    const pk = meta.primaryKey;
    const coercedIds = ids.map((id) => coercePrimaryKey(this.model, id));

    const baseQs = normalizeQueryset(
      this.getQueryset(request, backend),
      backend,
    );
    const filteredQs = baseQs.filter({ [`${pk}__in`]: coercedIds });

    if (request) {
      return await this.deleteQueryset(request, filteredQs);
    }

    const fetchedSet = await filteredQs.fetch();
    const objects = fetchedSet.array() as Model[];

    let count = 0;
    for (const obj of objects) {
      await obj.delete();
      count++;
    }

    return count;
  }

  /**
   * Get the available actions for the list view.
   *
   * Respects `hasDeletePermission(request)` for the built-in `delete_selected`
   * action and supports both method names and standalone action functions
   * (honoring `shortDescription` when provided).
   */
  getActions(request?: Request): Array<{ name: string; label: string }> {
    const result: Array<{ name: string; label: string }> = [];

    for (const action of this.actions) {
      if (typeof action === "function") {
        const name = action.name || "action";
        const label = action.shortDescription ??
          this._humanize(name.replace(/_/g, " "));
        result.push({ name, label });
        continue;
      }

      if (
        action === "delete_selected" &&
        request !== undefined &&
        !this.hasDeletePermission(request)
      ) {
        continue;
      }

      const method = (this as unknown as Record<string, unknown>)[action] as
        | { shortDescription?: string }
        | undefined;
      const label = method?.shortDescription ??
        this._humanize(action.replace(/_/g, " "));
      result.push({ name: action, label });
    }

    return result;
  }

  /**
   * Execute a named bulk action against the selected primary keys.
   *
   * - Built-in `"delete_selected"` enforces `hasDeletePermission(request)`
   *   and delegates to `deleteQueryset(request, selectedQueryset)`.
   * - Custom actions registered in `this.actions` may be:
   *   1. A standalone function `(modelAdmin, request, queryset) => Response | string | void`
   *   2. A method name on this `ModelAdmin` `(request, queryset) => Response | string | void`
   *
   * If the action returns a `Response`, it is passed back so the changelist
   * view can return it directly (e.g., CSV export or custom confirmation page).
   */
  async executeAction(
    actionName: string,
    request: Request,
    selectedIds: string[],
    backend: DatabaseBackend,
  ): Promise<ExecuteActionResult> {
    if (!actionName || selectedIds.length === 0) {
      return { executed: false };
    }

    const meta = getModelMeta(this.model);
    const pk = meta.primaryKey;
    const coercedIds = selectedIds.map((id) =>
      coercePrimaryKey(this.model, id)
    );
    const baseQs = normalizeQueryset(
      this.getQueryset(request, backend),
      backend,
    );
    const selectedQs = baseQs.filter({ [`${pk}__in`]: coercedIds });

    // Built-in delete_selected
    if (actionName === "delete_selected") {
      const configuredNames = this.getActions().map((a) => a.name);
      if (!configuredNames.includes("delete_selected")) {
        return { executed: false };
      }
      if (!this.hasDeletePermission(request)) {
        return {
          executed: false,
          response: new Response("Forbidden: delete permission required.", {
            status: 403,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          }),
        };
      }
      const deletedCount = await this.deleteQueryset(request, selectedQs);
      return {
        executed: true,
        affectedCount: deletedCount,
        message: `Successfully deleted ${deletedCount} ${
          deletedCount === 1
            ? this.getVerboseName()
            : this.getVerboseNamePlural()
        }.`,
      };
    }

    // Check standalone function actions in this.actions
    for (const entry of this.actions) {
      if (typeof entry === "function" && entry.name === actionName) {
        const res = await entry(this, request, selectedQs);
        if (res instanceof Response) {
          return { executed: true, response: res };
        }
        return {
          executed: true,
          message: typeof res === "string" ? res : undefined,
        };
      }
    }

    // Check named method on this ModelAdmin (must be declared in this.actions)
    const declaredAsString = this.actions.some(
      (entry) => typeof entry === "string" && entry === actionName,
    );
    if (declaredAsString) {
      const fn = (this as unknown as Record<string, unknown>)[actionName];
      if (typeof fn === "function") {
        const res = await (
          fn as (
            request: Request,
            queryset: unknown,
          ) => Promise<Response | string | void> | Response | string | void
        ).call(this, request, selectedQs);
        if (res instanceof Response) {
          return { executed: true, response: res };
        }
        return {
          executed: true,
          message: typeof res === "string" ? res : undefined,
        };
      }
    }

    return { executed: false };
  }

  // ===========================================================================
  // Permission Methods
  // ===========================================================================

  /**
   * Check if the user has permission to view this model.
   */
  hasViewPermission(_request?: unknown, _obj?: Model): boolean {
    // Default: allow all authenticated admin users
    return true;
  }

  /**
   * Check if the user has permission to add new objects.
   */
  hasAddPermission(_request?: unknown): boolean {
    return true;
  }

  /**
   * Check if the user has permission to change objects.
   */
  hasChangePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  /**
   * Check if the user has permission to delete objects.
   */
  hasDeletePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }
}
