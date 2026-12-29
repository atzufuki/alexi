/**
 * AdminSite class for Alexi Admin
 *
 * This module defines the AdminSite class which manages model registrations
 * and provides URL routing for the admin interface.
 *
 * @module
 */

import type { Model } from "../db/mod.ts";
import type { URLPattern } from "../urls/mod.ts";
import { ModelAdmin } from "./model_admin.ts";
import type {
  AdminSiteOptions,
  ModelAdminClass,
  ModelClass,
} from "./options.ts";
import { DEFAULT_ADMIN_SITE_OPTIONS } from "./options.ts";
import { AdminRouter } from "./urls.ts";

// =============================================================================
// AdminSite Class
// =============================================================================

/**
 * AdminSite manages model registrations and URL routing for the admin interface.
 *
 * @example
 * ```typescript
 * import { AdminSite, ModelAdmin } from "@alexi/admin";
 * import { UserModel } from "./models/mod.ts";
 *
 * const adminSite = new AdminSite({ title: "My Admin" });
 *
 * class UserAdmin extends ModelAdmin {
 *   listDisplay = ["id", "email", "isActive"];
 * }
 *
 * adminSite.register(UserModel, UserAdmin);
 *
 * export { adminSite };
 * ```
 */
export class AdminSite {
  /**
   * Site title shown in the header.
   */
  readonly title: string;

  /**
   * Header text.
   */
  readonly header: string;

  /**
   * URL prefix for admin routes.
   */
  readonly urlPrefix: string;

  /**
   * Additional CSS classes for the site.
   */
  readonly siteClasses: string[];

  /**
   * Registry of registered models and their ModelAdmin instances.
   */
  private _registry: Map<ModelClass, ModelAdmin> = new Map();

  /**
   * URL patterns cache (built lazily).
   */
  private _urlPatterns: Map<string, string> | null = null;

  /**
   * Monotonic counter incremented on every register/unregister/clear so
   * `AdminRouter` / `site.urls` rebuilds its URL table whenever registrations
   * change (including via `autodiscover()`).
   */
  private _registryVersion = 0;

  /**
   * Current registry mutation counter.
   */
  get registryVersion(): number {
    return this._registryVersion;
  }

  /**
   * Creates a new AdminSite with the given options.
   *
   * @param options - Site configuration options.
   */
  constructor(options: AdminSiteOptions = {}) {
    const opts = { ...DEFAULT_ADMIN_SITE_OPTIONS, ...options };
    this.title = opts.title;
    this.header = opts.header;
    this.urlPrefix = this._normalizeUrlPrefix(opts.urlPrefix);
    this.siteClasses = opts.siteClasses;
  }

  // ===========================================================================
  // Model Registration
  // ===========================================================================

  /**
   * Register a model with the admin site.
   *
   * @param model - The model class to register
   * @param adminClass - Optional ModelAdmin class for customization
   * @throws Error if the model is already registered
   */
  register(model: ModelClass, adminClass?: ModelAdminClass): void {
    if (this._registry.has(model)) {
      throw new Error(`Model ${model.name} is already registered.`);
    }

    // Create admin instance
    let admin: ModelAdmin;
    if (adminClass) {
      admin = new adminClass();
    } else {
      admin = new ModelAdmin();
    }

    // Set model and site references
    admin.model = model;
    // deno-lint-ignore no-explicit-any
    (admin as any)._site = this;

    // Register
    this._registry.set(model, admin);

    // Invalidate URL patterns cache
    this._urlPatterns = null;
    this._registryVersion++;
  }

  /**
   * Unregister a model from the admin site.
   *
   * @param model - The model class to unregister
   */
  unregister(model: ModelClass): void {
    this._registry.delete(model);
    this._urlPatterns = null;
    this._registryVersion++;
  }

  /**
   * Remove all registered models from this admin site (useful in tests).
   */
  clear(): void {
    this._registry.clear();
    this._urlPatterns = null;
    this._registryVersion++;
  }

  /**
   * Check if a model is registered.
   */
  isRegistered(model: ModelClass): boolean {
    return this._registry.has(model);
  }

  /**
   * Get the ModelAdmin instance for a model.
   *
   * @param model - The model class
   * @returns The ModelAdmin instance or null if not registered
   */
  getModelAdmin(model: ModelClass): ModelAdmin {
    const admin = this._registry.get(model);
    if (!admin) {
      throw new Error(`Model ${model.name} is not registered.`);
    }
    return admin;
  }

  /**
   * Get the ModelAdmin instance by model name.
   *
   * @param name - The model class name
   * @returns The ModelAdmin instance or null if not found
   */
  getModelAdminByName(name: string): ModelAdmin | null {
    const lowerName = name.toLowerCase();
    for (const [model, admin] of this._registry) {
      if (model.name.toLowerCase() === lowerName) {
        return admin;
      }
    }
    return null;
  }

  /**
   * Get all registered model classes.
   */
  getRegisteredModels(): ModelClass[] {
    return Array.from(this._registry.keys());
  }

  /**
   * Get all registered ModelAdmin instances.
   */
  getModelAdmins(): ModelAdmin[] {
    return Array.from(this._registry.values());
  }

  // ===========================================================================
  // URL Management
  // ===========================================================================

  /**
   * URL patterns for this admin site as standard `URLPattern[]`.
   *
   * The returned patterns are **relative** — they do not include the
   * `urlPrefix` of this AdminSite. This is consistent with how
   * `DefaultRouter.urls` works in `@alexi/restframework`.
   *
   * Mount the patterns with the desired prefix using `path()` / `include()`:
   *
   * ```ts
   * import { path, include } from "@alexi/urls";
   * import { adminSite } from "./admin.ts";
   *
   * export const urlpatterns = [
   *   path("admin/", include(adminSite.urls)),
   * ];
   * ```
   *
   * The `urlPrefix` of the AdminSite must match the mount path chosen here
   * so that redirect URLs, breadcrumbs, and reverse resolution stay correct.
   *
   * Implementation note: The getter returns a single entry with a
   * `lazyChildren` factory that is evaluated on every request. This mirrors
   * Django's lazy URLconf loading — the backend is resolved at request time
   * (not at module-evaluation time), so `include(adminSite.urls)` works
   * correctly even when the database backend is registered after the URLconf
   * module is first imported.
   */
  get urls(): URLPattern[] {
    // Build a lazy AdminRouter once per AdminSite instance (not per request).
    // The router itself defers backend resolution to the first request, so
    // it is safe to construct here at URLconf evaluation time.
    const router = new AdminRouter(this);
    return [
      {
        pattern: "",
        lazyChildren: () => router.getPatterns(),
        name: undefined,
      } as URLPattern,
    ];
  }

  /**
   * Reverse a URL by name.
   *
   * @param name - The URL name (e.g., "admin:testarticle_changelist")
   * @param params - URL parameters to substitute
   * @returns The resolved URL path
   */
  reverse(name: string, params?: Record<string, string>): string {
    // Build URL patterns if not cached
    if (!this._urlPatterns) {
      this._buildUrlPatterns();
    }

    // Handle dashboard URL
    if (name === "admin:index") {
      return `${this.urlPrefix}/`;
    }

    // Parse the name: "admin:modelname_action"
    const match = name.match(/^admin:(\w+)_(\w+)$/);
    if (!match) {
      throw new Error(`Invalid URL name: ${name}`);
    }

    const [, modelName, action] = match;

    // Find the model admin
    const admin = this.getModelAdminByName(
      this._findModelByLowerName(modelName),
    );
    if (!admin) {
      throw new Error(`Model not found for URL: ${name}`);
    }

    // Build URL based on action
    switch (action) {
      case "changelist":
        return admin.getListUrl();
      case "add":
        return admin.getAddUrl();
      case "change":
        if (!params?.id) {
          throw new Error(`Missing required parameter 'id' for URL: ${name}`);
        }
        return admin.getDetailUrl(params.id);
      case "delete":
        if (!params?.id) {
          throw new Error(`Missing required parameter 'id' for URL: ${name}`);
        }
        return admin.getDeleteUrl(params.id);
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  /**
   * Find the original model name from lowercase name.
   */
  private _findModelByLowerName(lowerName: string): string {
    for (const model of this._registry.keys()) {
      if (model.name.toLowerCase() === lowerName) {
        return model.name;
      }
    }
    return "";
  }

  /**
   * Build URL patterns cache.
   */
  private _buildUrlPatterns(): void {
    this._urlPatterns = new Map();

    // Dashboard
    this._urlPatterns.set("admin:index", `${this.urlPrefix}/`);

    // Per-model URLs
    for (const [model, admin] of this._registry) {
      const modelName = model.name.toLowerCase();

      this._urlPatterns.set(
        `admin:${modelName}_changelist`,
        admin.getListUrl(),
      );
      this._urlPatterns.set(`admin:${modelName}_add`, admin.getAddUrl());
      this._urlPatterns.set(
        `admin:${modelName}_change`,
        `${admin.getListUrl()}:id/`,
      );
      this._urlPatterns.set(
        `admin:${modelName}_delete`,
        `${admin.getListUrl()}:id/delete/`,
      );
    }
  }

  /**
   * Normalize the URL prefix.
   */
  private _normalizeUrlPrefix(prefix: string): string {
    // Ensure leading slash
    let normalized = prefix.startsWith("/") ? prefix : `/${prefix}`;
    // Remove trailing slash
    normalized = normalized.endsWith("/")
      ? normalized.slice(0, -1)
      : normalized;
    return normalized;
  }

  // ===========================================================================
  // Display Helpers
  // ===========================================================================

  /**
   * Get app list for the dashboard.
   * Groups models by their module/app name.
   */
  getAppList(): Array<{
    name: string;
    models: Array<{
      model: ModelClass;
      admin: ModelAdmin;
      name: string;
      url: string;
    }>;
  }> {
    // For now, return a single app with all models
    const models = Array.from(this._registry.entries()).map(
      ([model, admin]) => ({
        model,
        admin,
        name: admin.getVerboseNamePlural(),
        url: admin.getListUrl(),
      }),
    );

    return [
      {
        name: "Models",
        models,
      },
    ];
  }
}

// =============================================================================
// Default AdminSite Singleton
// =============================================================================

/**
 * Default global `AdminSite` singleton (mirrors Django's `admin.site`).
 *
 * Models registered in app `admin.ts` modules discovered by `autodiscover()`
 * register onto this singleton by default.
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
export const site: AdminSite = new AdminSite();

// =============================================================================
// Register Decorator
// =============================================================================

/**
 * Decorator to register a ModelAdmin with an AdminSite.
 *
 * When `adminSite` is omitted, registers with the default {@link site}
 * singleton (mirroring Django's `@admin.register(Model)`).
 *
 * @example
 * ```typescript
 * @register(Article)
 * class ArticleAdmin extends ModelAdmin {
 *   listDisplay = ["title", "createdAt"];
 * }
 * ```
 */
export function register(
  model: ModelClass,
  adminSite: AdminSite = site,
): (target: ModelAdminClass) => void {
  return (target: ModelAdminClass) => {
    adminSite.register(model, target);
  };
}
