/**
 * Alexi Application Registry & Configuration Types
 *
 * Django-aligned `django.apps` equivalent for Alexi. Provides {@link AppConfig}
 * and related settings configuration interfaces (`InstalledApp`,
 * `TemplatesConfig`, `AssetfilesDirConfig`) along with the central
 * {@link AppRegistry} singleton (`apps`).
 *
 * @module @alexi/core/apps
 *
 * @example Describe an installed app
 * ```ts
 * import type { AppConfig } from "@alexi/core/apps";
 *
 * export const MyAppConfig: AppConfig = {
 *   name: "my-app",
 *   verboseName: "My App",
 *   appPath: new URL("./", import.meta.url).href,
 * };
 * ```
 */

// =============================================================================
// App Configuration Types
// =============================================================================

/**
 * Configuration for a single asset files directory entry.
 *
 * Each entry specifies a source directory, one or more TypeScript entry
 * points to compile, and an output directory for the resulting JS files.
 * An optional `templatesDir` may be provided to embed HTML templates into
 * Service Worker bundles at build time.
 *
 * @example
 * ```ts
 * export const ASSETFILES_DIRS = [
 *   {
 *     path: "./src/my-project/workers/my-project",
 *     outputDir: "./src/my-project/static/my-project",
 *     entrypoints: ["worker.ts", "document.ts"],
 *     templatesDir: "./src/my-project/workers/my-project/templates",
 *   },
 * ];
 * ```
 */
export interface AssetfilesDirConfig {
  /**
   * Path to the source directory containing TypeScript entry points.
   * Relative to the project root.
   *
   * @example "./src/my-project/workers/my-project"
   */
  path: string;

  /**
   * Output directory for compiled JS files.
   * Relative to the project root.
   *
   * @example "./src/my-project/static/my-project"
   */
  outputDir: string;

  /**
   * Explicit list of entry point filenames (relative to `path`).
   *
   * @example ["worker.ts", "document.ts"]
   */
  entrypoints: string[];

  /**
   * Path to a templates directory to embed into Service Worker bundles.
   * All `.html` files under this directory are embedded via the virtual
   * `alexi:templates` module so that `templateView` works without filesystem
   * access inside a Service Worker.
   *
   * Relative to the project root, or an absolute `file://` URL.
   *
   * @example "./src/my-project/workers/my-project/templates"
   */
  templatesDir?: string;

  /**
   * Additional bundler options applied to all entry points in this directory.
   */
  options?: {
    /**
     * Enable minification for production builds.
     */
    minify?: boolean;

    /**
     * Enable source maps.
     */
    sourceMaps?: boolean;

    /**
     * External modules that should not be bundled.
     */
    external?: string[];

    /**
     * esbuild `entryNames` pattern for output filenames.
     *
     * Use `'[name]-[hash]'` to add a content hash to the output filename for
     * long-lived cache busting (e.g. `document-a1b2c3d4.js`).
     *
     * When the pattern contains `[hash]`, a `staticfiles.json` manifest is
     * written to `outputDir` after the build so that `AppDirectoriesFinder`
     * can resolve the hashed filenames at request time.
     *
     * Service Worker entries (filenames matching `*worker*.js`) always use
     * `[name]` regardless of this option — the browser's native SW update
     * mechanism (byte-diff on every page load) makes fingerprinting unnecessary.
     *
     * @default "[name]"
     * @example "[name]-[hash]"  → document-a1b2c3d4.js
     */
    entryNames?: string;
  };
}

/**
 * Signature for a Django-style template context processor.
 *
 * Receives the current `Request` and returns a dictionary of context variables
 * merged into the template context prior to rendering (view-provided keys take
 * precedence over context processor keys).
 *
 * Mirrors Django's `TEMPLATES[0]["OPTIONS"]["context_processors"]`.
 */
export type ContextProcessor = (
  request: Request,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/**
 * Django-style `TEMPLATES[0].OPTIONS` configuration.
 */
export interface TemplatesOptionsConfig {
  /**
   * List of context processor functions executed for every rendered template
   * request (in order).
   *
   * Mirrors Django's `context_processors`.
   */
  contextProcessors?: ContextProcessor[];

  /**
   * Override template debug mode for this engine.
   * Defaults to `settings.DEBUG`.
   */
  debug?: boolean;

  /**
   * Whether HTML auto-escaping is enabled by default.
   * @default true
   */
  autoescape?: boolean;
}

/**
 * Django-style TEMPLATES setting configuration.
 *
 * Controls how Alexi discovers, compiles, and renders server-side HTML
 * templates. Mirrors Django's `TEMPLATES` setting with `APP_DIRS`, `DIRS`,
 * and `OPTIONS` (including `contextProcessors`).
 *
 * @example
 * // project/settings.ts
 * export const TEMPLATES: TemplatesConfig[] = [
 *   {
 *     APP_DIRS: true,   // auto-discover <appPath>/templates/ for all INSTALLED_APPS
 *     DIRS: [           // additional explicit template directories
 *       "./src/my-project/templates",
 *     ],
 *     OPTIONS: {
 *       contextProcessors: [
 *         requestContextProcessor,
 *         authContextProcessor,
 *       ],
 *     },
 *   },
 * ];
 *
 * @see https://docs.djangoproject.com/en/5.2/ref/settings/#templates
 */
export interface TemplatesConfig {
  /**
   * Optional template backend identifier (for Django parity).
   */
  BACKEND?: string;

  /**
   * Whether to automatically discover `<appPath>/templates/` directories
   * for every app in INSTALLED_APPS.
   *
   * When `true`, `runserver` and `bundle` scan each installed app's
   * `<appPath>/templates/` directory and register all `.html` files.
   *
   * @default false
   */
  APP_DIRS?: boolean;

  /**
   * Explicit additional template directories to scan.
   * Each entry is a path relative to the project root, or an absolute path.
   *
   * These directories are scanned regardless of the `APP_DIRS` setting.
   *
   * @example ["./src/my-project/templates", "./templates"]
   */
  DIRS?: string[];

  /**
   * Engine-specific options including `contextProcessors`, `debug`, and
   * `autoescape`.
   */
  OPTIONS?: TemplatesOptionsConfig;
}

/**
 * An entry in the `INSTALLED_APPS` setting.
 *
 * Either a plain {@link AppConfig} object (static import, recommended) or an
 * async factory function that returns a module whose `default` export is an
 * `AppConfig` (dynamic import, use when import-map context matters).
 *
 * @example Plain object (recommended)
 * ```ts
 * import { AuthConfig } from "@alexi/core/auth";
 * import { StaticfilesConfig } from "@alexi/core/staticfiles";
 *
 * export const INSTALLED_APPS = [StaticfilesConfig, AuthConfig];
 * ```
 */
export type InstalledApp =
  | AppConfig
  | (() => Promise<{ default?: AppConfig; [key: string]: unknown }>);

/**
 * App configuration.
 *
 * Django-style app configuration that tells the framework what the app is.
 * Mirrors Django's `AppConfig` — only app identity metadata lives here.
 *
 * Build and file-serving configuration belongs in project settings:
 * - `ASSETFILES_DIRS` — TypeScript source directories for `@alexi/bundler`
 * - `STATICFILES_DIRS` — additional static file directories for collectstatic
 * - `TEMPLATES` — template discovery configuration
 *
 * Static files are auto-discovered by convention from `<appPath>/static/`
 * (like Django's `AppDirectoriesFinder`), templates from
 * `<appPath>/templates/`, and management commands from
 * `<appPath>/commands/mod.ts`.
 */
export interface AppConfig {
  /**
   * App name. Must match the import map key / name in INSTALLED_APPS.
   *
   * @example "my-app"
   */
  name: string;

  /**
   * Human-readable name for the app.
   *
   * @example "My App"
   */
  verboseName?: string;

  /**
   * Explicit path to the app's source directory.
   *
   * If not specified, the convention `./src/${name}` is used.
   * Use this when the app's directory doesn't match the convention
   * (e.g. a published package whose static/template dirs are absolute paths).
   *
   * Can be a relative path (resolved against the project root) or an
   * absolute `file://` URL (recommended for published packages).
   *
   * @example "./src/myapp"
   * @example "file:///path/to/package"  // new URL("./", import.meta.url).href
   */
  appPath?: string;

  /**
   * Called once during application startup after all apps have been loaded.
   *
   * Mirrors Django's `AppConfig.ready()`. Use this to perform one-time
   * initialisation that requires other apps to be available — for example,
   * registering signals, configuring third-party libraries, or populating
   * a cache.
   *
   * May be synchronous or asynchronous. Any error thrown here will abort
   * application startup.
   */
  ready?(): Promise<void> | void;
}

// =============================================================================
// Central AppRegistry (Django-style django.apps.apps)
// =============================================================================

/**
 * Resolve a single `INSTALLED_APPS` entry (either a plain {@link AppConfig}
 * object or an async import factory function) into its {@link AppConfig}.
 *
 * When given an import factory, checks `module.default`, `module.config`,
 * `module.appConfig`, and finally any exported `*Config` object with a string
 * `name` property.
 */
export async function resolveAppConfig(
  entry: InstalledApp,
): Promise<AppConfig | undefined> {
  if (typeof entry === "function") {
    const mod = await (entry as () => Promise<
      { default?: AppConfig; [key: string]: unknown }
    >)();
    const candidate = mod.default ?? mod.config ?? mod.appConfig;
    if (candidate && typeof candidate === "object" && "name" in candidate) {
      return candidate as AppConfig;
    }
    // Fallback: look for a named *Config export matching AppConfig shape
    for (const [key, val] of Object.entries(mod)) {
      if (
        key.endsWith("Config") &&
        val &&
        typeof val === "object" &&
        "name" in val &&
        typeof (val as Record<string, unknown>).name === "string"
      ) {
        return val as AppConfig;
      }
    }
    return undefined;
  }

  if (entry && typeof entry === "object" && "name" in entry) {
    return entry as AppConfig;
  }

  return undefined;
}

/**
 * Options for {@link AppRegistry.populate}.
 */
export interface PopulateAppsOptions {
  /**
   * Optional hook invoked between Phase 1 (all apps loaded and registered) and
   * Phase 2 (`await app.ready()` called on each app).
   *
   * Used internally by `@alexi/core` to register app static/template
   * directories before `ready()` hooks execute.
   */
  onAppsLoaded?: (configs: AppConfig[]) => Promise<void> | void;
}

/**
 * Central registry of installed Alexi applications.
 *
 * Mirrors Django's `Apps` registry (`django.apps.apps`). Applications are
 * loaded via {@link populate} using a strict two-phase startup sequence:
 *
 * 1. **Phase 1 (load & register):** Every entry in `INSTALLED_APPS` is resolved
 *    and registered before any `ready()` hook runs (`appsReady === true`).
 * 2. **Phase 2 (ready):** `await app.ready()` is invoked once per registered
 *    app in registration order, then `ready` becomes `true`.
 *
 * Calling `populate()` again once `ready === true` is an idempotent no-op.
 */
export class AppRegistry {
  private _configs: Map<string, AppConfig> = new Map();
  private _appsReady = false;
  private _ready = false;
  private _loading = false;

  /** Whether Phase 1 (app loading & registration) has completed. */
  get appsReady(): boolean {
    return this._appsReady;
  }

  /** Whether full two-phase initialization (`ready()` hooks) has completed. */
  get ready(): boolean {
    return this._ready;
  }

  /**
   * Populate the registry with `INSTALLED_APPS` using Django's strict two-phase
   * startup sequence.
   *
   * - Idempotent: if `this.ready` is already `true`, returns the already
   *   registered configs without re-running any `ready()` hooks.
   * - Non-reentrant: throws if called recursively while population is already
   *   in progress.
   * - Phase 1: resolves and registers ALL apps first so every `ready()` hook
   *   can inspect the complete set of installed apps via `apps.isInstalled()` /
   *   `apps.getAppConfig()` / `apps.getAppConfigs()`.
   * - Phase 2: runs `await app.ready()` once per app in registration order.
   *
   * @param installedApps - Entries from `settings.INSTALLED_APPS`
   * @param options - Optional lifecycle callbacks
   * @returns The registered `AppConfig` instances in order
   */
  async populate(
    installedApps: InstalledApp[],
    options?: PopulateAppsOptions,
  ): Promise<AppConfig[]> {
    // Idempotency guard: never run ready() twice once populated
    if (this._ready) {
      return this.getAppConfigs();
    }

    if (this._loading) {
      throw new Error("AppRegistry.populate() is not reentrant.");
    }

    this._loading = true;
    try {
      // Phase 1: resolve and register ALL apps before calling any ready() hook
      const resolved: AppConfig[] = [];
      for (const entry of installedApps) {
        const config = await resolveAppConfig(entry);
        if (!config) continue;
        this.register(config);
        resolved.push(config);
      }
      this._appsReady = true;

      if (options?.onAppsLoaded) {
        await options.onAppsLoaded(resolved);
      }

      // Phase 2: invoke await app.ready() once for every registered app
      for (const config of resolved) {
        if (typeof config.ready === "function") {
          await config.ready();
        }
      }

      this._ready = true;
      return resolved;
    } catch (error) {
      // Roll back partial state on failure so a subsequent startup attempt is clean
      this._configs.clear();
      this._appsReady = false;
      this._ready = false;
      throw error;
    } finally {
      this._loading = false;
    }
  }

  /** Register a resolved `AppConfig` instance. */
  register(config: AppConfig): void {
    this._configs.set(config.name, config);
  }

  /** Check whether an app with the given name is registered. */
  isInstalled(appName: string): boolean {
    return this._configs.has(appName);
  }

  /** Retrieve an `AppConfig` by name, or `undefined` if not registered. */
  getAppConfig(appName: string): AppConfig | undefined {
    return this._configs.get(appName);
  }

  /** Return all registered `AppConfig` instances in registration order. */
  getAppConfigs(): AppConfig[] {
    return Array.from(this._configs.values());
  }

  /** Mark the registry as ready after all `ready()` hooks have run. */
  markReady(): void {
    this._appsReady = true;
    this._ready = true;
  }

  /** Reset the registry to its initial empty state (useful in tests). */
  clear(): void {
    this._configs.clear();
    this._appsReady = false;
    this._ready = false;
    this._loading = false;
  }
}

/**
 * Global application registry singleton (equivalent to Django's `django.apps.apps`).
 */
export const apps: AppRegistry = new AppRegistry();
