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
 * Django-style TEMPLATES setting configuration.
 *
 * Controls how Alexi discovers and loads server-side HTML templates.
 * Mirrors Django's TEMPLATES setting with APP_DIRS and DIRS support.
 *
 * @example
 * // project/settings.ts
 * export const TEMPLATES: TemplatesConfig[] = [
 *   {
 *     APP_DIRS: true,   // auto-discover <appPath>/templates/ for all INSTALLED_APPS
 *     DIRS: [           // additional explicit template directories
 *       "./src/my-project/templates",
 *     ],
 *   },
 * ];
 *
 * @see https://docs.djangoproject.com/en/5.2/ref/settings/#templates
 */
export interface TemplatesConfig {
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
 * Central registry of installed Alexi applications.
 *
 * Mirrors Django's `Apps` registry (`django.apps.apps`). Applications are
 * registered during startup (via `getHttpApplication()` /
 * `getWorkerApplication()`) and can be queried from any subsystem without
 * global side-effect hooks.
 */
export class AppRegistry {
  private _configs: Map<string, AppConfig> = new Map();
  private _ready = false;

  /** Whether application initialization has completed. */
  get ready(): boolean {
    return this._ready;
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
    this._ready = true;
  }

  /** Reset the registry to its initial empty state (useful in tests). */
  clear(): void {
    this._configs.clear();
    this._ready = false;
  }
}

/**
 * Global application registry singleton (equivalent to Django's `django.apps.apps`).
 */
export const apps: AppRegistry = new AppRegistry();
