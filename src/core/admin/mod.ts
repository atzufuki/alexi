/**
 * Alexi's Django Admin-style administration interface.
 *
 * `@alexi/admin` provides the classes and helpers needed to expose Alexi ORM
 * models through a server-rendered admin UI. It centers on `AdminSite` for site
 * configuration, `ModelAdmin` for per-model behavior, and `AdminRouter` for
 * generating the actual admin URL tree and request handlers.
 *
 * The typical flow is to create an `AdminSite`, register models with
 * `ModelAdmin` subclasses, then mount the generated routes in your application.
 * Supporting exports cover model introspection, list filters, relation helpers,
 * and bulk actions used by the admin implementation. The admin is intended for
 * server-side use and depends on Alexi's request handling, templates, and JWT-
 * backed admin authentication flow.
 *
 * @module @alexi/core/admin
 *
 * @example Register a model with an admin site
 * ```ts
 * import { AdminSite, ModelAdmin } from "@alexi/admin";
 * import { UserModel } from "./models.ts";
 *
 * const admin_site = new AdminSite({ urlPrefix: "/admin" });
 *
 * class UserAdmin extends ModelAdmin {
 *   listDisplay = ["id", "email", "isActive"];
 *   searchFields = ["email"];
 * }
 *
 * admin_site.register(UserModel, UserAdmin);
 * ```
 */

// =============================================================================
// Core Classes & Default Singleton
// =============================================================================

import { AdminSite, register, site } from "./site.ts";
import { ModelAdmin } from "./model_admin.ts";
import { InlineModelAdmin, StackedInline, TabularInline } from "./inline.ts";
import { autodiscover, resetAutodiscover } from "./autodiscover.ts";

export { AdminSite, register, site } from "./site.ts";
export {
  coercePrimaryKey,
  decodeCompositePk,
  encodeCompositePk,
  encodeObjectPk,
  ModelAdmin,
} from "./model_admin.ts";
export type { AdminActionFn, PaginationResult } from "./model_admin.ts";
export {
  InlineModelAdmin,
  resolveInlinePrefixes,
  StackedInline,
  TabularInline,
} from "./inline.ts";
export type { InlineLayout, InlineValidationResult } from "./inline.ts";
export { autodiscover, resetAutodiscover } from "./autodiscover.ts";
export type { AutodiscoverOptions } from "./autodiscover.ts";

/**
 * Django-style `admin` namespace providing `admin.site`, `admin.autodiscover()`,
 * `admin.register`, `admin.AdminSite`, `admin.ModelAdmin`,
 * `admin.InlineModelAdmin`, `admin.TabularInline`, and `admin.StackedInline`.
 *
 * @example
 * ```ts
 * import { admin, ModelAdmin } from "@alexi/core/admin";
 * import { Article } from "./models.ts";
 *
 * admin.site.register(Article, class ArticleAdmin extends ModelAdmin {
 *   listDisplay = ["id", "title"];
 * });
 * ```
 */
export const admin = {
  site,
  autodiscover,
  register,
  AdminSite,
  ModelAdmin,
  InlineModelAdmin,
  TabularInline,
  StackedInline,
} as const;

// =============================================================================
// App Configuration
// =============================================================================

import type { AppConfig } from "../apps/mod.ts";

/**
 * App configuration for `@alexi/core/admin`.
 *
 * Add to `INSTALLED_APPS` in your project settings to enable the auto-generated
 * admin panel and automatic `admin.ts` discovery across installed apps.
 * Also requires `@alexi/core/auth` to be installed.
 *
 * @example
 * ```ts
 * import { AdminConfig } from "@alexi/core/admin";
 * import { AuthConfig } from "@alexi/core/auth";
 *
 * export const INSTALLED_APPS = [AuthConfig, AdminConfig];
 * ```
 *
 * @category Configuration
 */
export const AdminConfig: AppConfig = {
  name: "alexi_admin",
  verboseName: "Alexi Admin",
  appPath: new URL("./", import.meta.url).href,
  async ready(): Promise<void> {
    await autodiscover();
  },
};

// =============================================================================
// Options & Configuration
// =============================================================================

export type {
  AdminSiteOptions,
  Fieldset,
  InlineModelAdminBase,
  InlineModelAdminClass,
  InlineModelAdminOptions,
  ModelAdminBase,
  ModelAdminClass,
  ModelAdminOptions,
  ModelClass,
} from "./options.ts";

export {
  DEFAULT_ADMIN_SITE_OPTIONS,
  DEFAULT_INLINE_MODEL_ADMIN_OPTIONS,
  DEFAULT_MODEL_ADMIN_OPTIONS,
} from "./options.ts";

// =============================================================================
// Introspection
// =============================================================================

export {
  getDisplayValue,
  getEditableFields,
  getFieldInfo,
  getListDisplayFields,
  getModelFields,
  getModelMeta,
  getWidgetForField,
} from "./introspection.ts";

export type {
  AdminWidgetType,
  FieldInfo,
  FieldInfoOptions,
  ModelMeta,
} from "./introspection.ts";

// =============================================================================
// URL Routing
// =============================================================================

export { AdminRouter, getAdminUrls } from "./urls.ts";

export type { AdminHandler, AdminUrlPattern, AdminViewType } from "./urls.ts";

// Re-export URLPattern and DatabaseBackend so public API members that
// reference them don't trigger `private-type-ref` lint errors from
// `deno doc --lint`.
export type { URLPattern } from "../urls/mod.ts";

// =============================================================================
// Filters
// =============================================================================

export {
  clearFilterParams,
  countActiveFilters,
  getFilterChoices,
  getFiltersForFields,
  hasActiveFilters,
  mergeFilterParams,
  parseFilterParams,
  serializeFilterParams,
} from "./filters.ts";

export type {
  DateRangeValue,
  FilterConfig,
  FilterType,
  FilterValue,
  FilterValues,
} from "./filters.ts";

// =============================================================================
// Relations
// =============================================================================

export {
  extractRelatedId,
  extractRelatedIds,
  formatRelatedObject,
  getRelatedModelInfo,
  getRelationFieldInfo,
  getRelationFields,
  isRelationField,
} from "./relations.ts";

export type {
  RelatedModelInfo,
  RelationFieldInfo,
  RelationType,
} from "./relations.ts";

// =============================================================================
// Actions
// =============================================================================

export {
  buildActionConfig,
  createErrorResult,
  createSuccessResult,
  getAvailableActions,
  validateActionSelection,
} from "./actions.ts";

export type {
  ActionConfig,
  ActionDefinition,
  ActionResult,
  BuildActionOptions,
  ValidationResult,
} from "./actions.ts";
