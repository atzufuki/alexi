/**
 * Inline Model Admin classes for Alexi Admin
 *
 * Provides Django-style inline editing (`InlineModelAdmin`, `TabularInline`,
 * `StackedInline`) so related child models (via `ForeignKey` / `OneToOneField`)
 * can be added, edited, and deleted directly inside a parent model's admin
 * change form.
 *
 * @module
 */

import type { DatabaseBackend, Model } from "../db/mod.ts";
import type {
  InlineModelAdminBase,
  InlineModelAdminOptions,
  ModelClass,
} from "./options.ts";
import { DEFAULT_INLINE_MODEL_ADMIN_OPTIONS } from "./options.ts";
import {
  type FieldInfo,
  getEditableFields,
  getModelFields,
  getModelMeta,
} from "./introspection.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Display layout for an inline admin section.
 */
export type InlineLayout = "tabular" | "stacked";

/**
 * Validation result returned by {@link InlineModelAdmin.validateForm}.
 */
export interface InlineValidationResult {
  valid: boolean;
  errors: Record<string, string[]>;
}

// =============================================================================
// Internal Helpers
// =============================================================================

function humanizeInlineName(str: string): string {
  return str
    .replace(/Model$/, "")
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/^./, (s) => s.toUpperCase())
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Check whether a `ForeignKey` / `OneToOneField` points to `parentModel`.
 *
 * Supports both direct class references (`new ForeignKey(Parent, ...)`) and
 * lazy string references (`new ForeignKey("Parent", ...)`).
 */
function fkPointsToParent(
  fieldInfo: FieldInfo,
  parentModel: ModelClass,
): boolean {
  if (fieldInfo.type !== "ForeignKey" && fieldInfo.type !== "OneToOneField") {
    return false;
  }

  // deno-lint-ignore no-explicit-any
  const rawField = fieldInfo._field as any;
  if (!rawField) return false;

  // 1. Direct or lazily resolved model class match
  const resolved = typeof rawField.getRelatedModel === "function"
    ? rawField.getRelatedModel()
    : undefined;
  if (resolved && resolved === parentModel) {
    return true;
  }

  // 2. Direct relatedModel reference (class or string name)
  const rel = rawField.relatedModel;
  if (rel === parentModel) {
    return true;
  }
  if (typeof rel === "string" && rel === parentModel.name) {
    return true;
  }

  return false;
}

// =============================================================================
// InlineModelAdmin Base Class
// =============================================================================

/**
 * Base class for inline model editing inside a parent `ModelAdmin` change form.
 *
 * Prefer subclassing {@link TabularInline} or {@link StackedInline} in
 * application code.
 *
 * @example
 * ```ts
 * class CommentInline extends TabularInline {
 *   override model = CommentModel;
 *   override fields = ["author", "body"];
 *   override extra = 1;
 * }
 *
 * class PostAdmin extends ModelAdmin {
 *   override inlines = [CommentInline];
 * }
 * ```
 */
export class InlineModelAdmin implements InlineModelAdminBase {
  /**
   * The child model class edited inline. Must be set on subclasses.
   */
  model: ModelClass = null as unknown as ModelClass;

  /**
   * The parent model class this inline is attached to.
   * Set automatically by `ModelAdmin.getInlineInstances()`.
   */
  parentModel: ModelClass = null as unknown as ModelClass;

  /**
   * Reference to the parent `AdminSite`.
   * Set automatically by `ModelAdmin.getInlineInstances()`.
   */
  // deno-lint-ignore no-explicit-any
  protected _site: any = null;

  /**
   * Name of the `ForeignKey` field on `model` pointing to `parentModel`.
   * Required only when the child model has more than one `ForeignKey` to the
   * same parent model.
   */
  fkName: string = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.fkName;

  /**
   * Fields to include in each inline form.
   * If empty, all editable fields (excluding the parent FK and `exclude`) are used.
   */
  fields: string[] = [...DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.fields];

  /**
   * Fields to exclude from each inline form.
   */
  exclude: string[] = [...DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.exclude];

  /**
   * Fields rendered read-only and ignored on POST.
   */
  readonlyFields: string[] = [
    ...DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.readonlyFields,
  ];

  /**
   * Number of empty extra forms to display in addition to existing child rows.
   */
  extra: number = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.extra;

  /**
   * Minimum number of filled (non-deleted) inline forms required on submit.
   */
  minNum: number = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.minNum;

  /**
   * Maximum total number of inline forms allowed (`null` = unlimited).
   */
  maxNum: number | null = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.maxNum;

  /**
   * Whether existing child objects may be marked for deletion.
   */
  canDelete: boolean = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.canDelete;

  /**
   * Optional singular display name override for the inline model.
   */
  verboseName: string = DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.verboseName;

  /**
   * Optional plural display name override for the inline section heading.
   */
  verboseNamePlural: string =
    DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.verboseNamePlural;

  /**
   * Optional ordering applied when querying existing child objects.
   */
  ordering: string[] = [...DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.ordering];

  /**
   * Optional extra CSS classes added to the inline group container.
   */
  classes: string[] = [...DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.classes];

  /**
   * String displayed for empty/null read-only values.
   */
  emptyValueDisplay: string =
    DEFAULT_INLINE_MODEL_ADMIN_OPTIONS.emptyValueDisplay;

  /**
   * DTL template path used to render this inline section.
   */
  template: string = "admin/edit_inline/stacked.html";

  /**
   * Display layout (`"tabular"` or `"stacked"`).
   */
  layout: InlineLayout = "stacked";

  /**
   * Create an inline model admin instance.
   *
   * @param parentModel - Parent model class (optional; attached automatically
   *   by `ModelAdmin.getInlineInstances()`).
   * @param adminSite - Parent `AdminSite` reference (optional).
   */
  // deno-lint-ignore no-explicit-any
  constructor(parentModel?: ModelClass, adminSite?: any) {
    if (parentModel) {
      this.parentModel = parentModel;
    }
    if (adminSite) {
      this._site = adminSite;
    }
  }

  // ===========================================================================
  // Display Helpers
  // ===========================================================================

  /**
   * Get the singular verbose name for the child model.
   */
  getVerboseName(): string {
    if (this.verboseName) {
      return this.verboseName;
    }
    if (!this.model) return "";
    return getModelMeta(this.model).verboseName;
  }

  /**
   * Get the plural verbose name for the inline section heading.
   */
  getVerboseNamePlural(): string {
    if (this.verboseNamePlural) {
      return this.verboseNamePlural;
    }
    if (this.verboseName) {
      return `${this.verboseName}s`;
    }
    if (!this.model) return "";
    return getModelMeta(this.model).verboseNamePlural;
  }

  /**
   * Get the default HTML formset prefix for this inline (e.g. `"comment_set"`).
   */
  getPrefix(): string {
    if (!this.model) return "inline_set";
    const base = this.model.name.toLowerCase();
    return `${base}_set`;
  }

  // ===========================================================================
  // ForeignKey & Field Resolution
  // ===========================================================================

  /**
   * Resolve the `ForeignKey` (or `OneToOneField`) field on `this.model` that
   * references `this.parentModel`.
   *
   * Throws a descriptive `Error` if:
   * - `this.model` or `this.parentModel` is missing
   * - `this.fkName` is set but does not exist or does not reference `parentModel`
   * - `this.fkName` is unset and 0 or >1 FKs reference `parentModel`
   */
  getFkField(): FieldInfo {
    if (!this.model) {
      throw new Error(
        `${this.constructor.name} must define a child 'model' class.`,
      );
    }
    if (!this.parentModel) {
      throw new Error(
        `${this.constructor.name} has no 'parentModel' attached.`,
      );
    }

    const childFields = getModelFields(this.model);

    if (this.fkName) {
      const match = childFields.find((f) => f.name === this.fkName);
      if (!match) {
        throw new Error(
          `fkName '${this.fkName}' does not exist on model '${this.model.name}'.`,
        );
      }
      if (!fkPointsToParent(match, this.parentModel)) {
        throw new Error(
          `fkName '${this.fkName}' on model '${this.model.name}' is not a ForeignKey to '${this.parentModel.name}'.`,
        );
      }
      return match;
    }

    const matchingFks = childFields.filter((f) =>
      fkPointsToParent(f, this.parentModel)
    );

    if (matchingFks.length === 0) {
      throw new Error(
        `Model '${this.model.name}' has no ForeignKey to '${this.parentModel.name}'.`,
      );
    }

    if (matchingFks.length > 1) {
      const names = matchingFks.map((f) => f.name).join(", ");
      throw new Error(
        `Model '${this.model.name}' has more than one ForeignKey to '${this.parentModel.name}' (${names}). Specify 'fkName' on ${this.constructor.name}.`,
      );
    }

    return matchingFks[0];
  }

  /**
   * Get the ordered list of fields rendered in each inline row/card.
   *
   * Automatically omits the parent `ForeignKey` field (bound implicitly to the
   * parent instance) and any fields listed in `exclude`.
   */
  getFormFields(): FieldInfo[] {
    if (!this.model) return [];

    const allFields = getModelFields(this.model);
    const fieldByName = new Map<string, FieldInfo>(
      allFields.map((f) => [f.name, f]),
    );
    const excludeSet = new Set<string>(this.exclude);

    // Exclude the parent FK automatically when parentModel is attached
    if (this.parentModel) {
      const fk = this.getFkField();
      excludeSet.add(fk.name);
    }

    if (this.fields.length > 0) {
      const result: FieldInfo[] = [];
      for (const name of this.fields) {
        if (excludeSet.has(name)) continue;
        const info = fieldByName.get(name);
        if (info) {
          result.push(info);
        }
      }
      return result;
    }

    const result: FieldInfo[] = [];
    const seen = new Set<string>();

    for (const fieldInfo of getEditableFields(this.model)) {
      if (excludeSet.has(fieldInfo.name)) continue;
      seen.add(fieldInfo.name);
      result.push(fieldInfo);
    }

    // Include non-editable readonlyFields explicitly listed by the user
    for (const roName of this.readonlyFields) {
      if (seen.has(roName) || excludeSet.has(roName)) continue;
      const info = fieldByName.get(roName);
      if (!info) continue;
      seen.add(roName);
      result.push(info);
    }

    return result;
  }

  /**
   * Check whether a field on this inline is read-only.
   */
  isFieldReadonly(fieldName: string): boolean {
    return this.readonlyFields.includes(fieldName);
  }

  // ===========================================================================
  // Dynamic Count Hooks
  // ===========================================================================

  /**
   * Return the number of extra empty forms to render.
   * Mirrors Django's `InlineModelAdmin.get_extra(request, obj)`.
   */
  getExtra(_request?: Request, _obj?: Model | null): number {
    return Math.max(0, this.extra);
  }

  /**
   * Return the minimum number of required filled inline forms.
   * Mirrors Django's `InlineModelAdmin.get_min_num(request, obj)`.
   */
  getMinNum(_request?: Request, _obj?: Model | null): number {
    return Math.max(0, this.minNum);
  }

  /**
   * Return the maximum number of allowed inline forms, or `null` for unlimited.
   * Mirrors Django's `InlineModelAdmin.get_max_num(request, obj)`.
   */
  getMaxNum(_request?: Request, _obj?: Model | null): number | null {
    return this.maxNum;
  }

  // ===========================================================================
  // Queryset, Validation & Persistence Hooks
  // ===========================================================================

  /**
   * Return the base queryset for child objects in this inline.
   * Mirrors Django's `InlineModelAdmin.get_queryset(request)`.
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
   * Validate a single inline child form's data.
   *
   * Override in subclasses (sync or async) to add custom per-row or cross-field
   * (`__all__`) validation rules.
   */
  validateForm(
    data: Record<string, unknown>,
    _request?: Request,
    _obj?: Model | null,
  ): InlineValidationResult | Promise<InlineValidationResult> {
    const errors: Record<string, string[]> = {};
    const formFields = this.getFormFields();

    for (const fieldInfo of formFields) {
      if (
        !fieldInfo.isEditable ||
        fieldInfo.isAuto ||
        fieldInfo.isPrimaryKey ||
        this.readonlyFields.includes(fieldInfo.name)
      ) {
        continue;
      }

      const fieldErrors: string[] = [];
      const rawValue = data[fieldInfo.name];
      const isEmpty = rawValue === null || rawValue === undefined ||
        rawValue === "";

      const hasDefault = fieldInfo.options.default !== undefined;
      if (fieldInfo.isRequired && isEmpty && !hasDefault) {
        fieldErrors.push("This field is required.");
      }

      if (!isEmpty) {
        const strVal = String(rawValue);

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

        if (fieldInfo.type === "IntegerField") {
          const num = Number(rawValue);
          if (!Number.isInteger(num) || isNaN(num)) {
            fieldErrors.push("Enter a whole number.");
          }
        }

        if (
          fieldInfo.type === "FloatField" ||
          fieldInfo.type === "DecimalField"
        ) {
          if (isNaN(Number(rawValue))) {
            fieldErrors.push("Enter a number.");
          }
        }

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

  /**
   * Persist an inline child model instance.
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
   * Delete an inline child model instance.
   */
  async deleteModel(
    _request: Request,
    obj: Model,
  ): Promise<void> {
    await obj.delete();
  }

  // ===========================================================================
  // Permission Methods
  // ===========================================================================

  /**
   * Check whether the user has permission to view child objects in this inline.
   */
  hasViewPermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  /**
   * Check whether the user has permission to add new child objects inline.
   */
  hasAddPermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  /**
   * Check whether the user has permission to edit existing child objects inline.
   */
  hasChangePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  /**
   * Check whether the user has permission to delete child objects inline.
   */
  hasDeletePermission(_request?: unknown, _obj?: Model): boolean {
    return true;
  }

  /**
   * Humanize a camelCase/PascalCase identifier.
   */
  protected _humanize(str: string): string {
    return humanizeInlineName(str);
  }
}

// =============================================================================
// TabularInline & StackedInline Subclasses
// =============================================================================

/**
 * Renders related child objects in a compact table layout (one row per child).
 *
 * Mirrors Django's `admin.TabularInline`.
 */
export class TabularInline extends InlineModelAdmin {
  override template: string = "admin/edit_inline/tabular.html";
  override layout: InlineLayout = "tabular";
}

/**
 * Renders related child objects in a stacked card/fieldset layout (one card
 * per child with vertical label/input rows).
 *
 * Mirrors Django's `admin.StackedInline`.
 */
export class StackedInline extends InlineModelAdmin {
  override template: string = "admin/edit_inline/stacked.html";
  override layout: InlineLayout = "stacked";
}

// =============================================================================
// Prefix Resolution Helper
// =============================================================================

/**
 * Assign deterministic, collision-free HTML formset prefixes to a list of
 * instantiated inlines on a single `ModelAdmin`.
 *
 * If two inlines reference the same child model (e.g. via different `fkName`s),
 * the FK field name (and numeric suffix if still identical) is appended so
 * form fields never collide.
 */
export function resolveInlinePrefixes(
  inlines: InlineModelAdmin[],
): Array<{ inline: InlineModelAdmin; prefix: string }> {
  const baseCounts = new Map<string, number>();
  for (const inline of inlines) {
    const base = inline.getPrefix();
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const used = new Set<string>();
  return inlines.map((inline) => {
    const base = inline.getPrefix();
    let candidate = base;
    if ((baseCounts.get(base) ?? 0) > 1) {
      let fkSuffix = inline.fkName;
      if (!fkSuffix && inline.model && inline.parentModel) {
        try {
          fkSuffix = inline.getFkField().name;
        } catch {
          fkSuffix = "";
        }
      }
      if (fkSuffix) {
        candidate = `${base}_${fkSuffix.toLowerCase()}`;
      }
    }

    let finalPrefix = candidate;
    let counter = 2;
    while (used.has(finalPrefix)) {
      finalPrefix = `${candidate}_${counter++}`;
    }
    used.add(finalPrefix);
    return { inline, prefix: finalPrefix };
  });
}

export type { InlineModelAdminOptions };
