/**
 * getHttpApplication / getWorkerApplication — Django-style application factories
 *
 * - `getHttpApplication()` is the server-side factory (equivalent of Django's
 *   `get_wsgi_application()`). It reads settings from the global `conf` proxy,
 *   which must already be populated by the management command via `--settings`.
 *
 * - `getWorkerApplication(settings)` is the Service Worker factory. It accepts
 *   a settings object directly because SWs run in the browser — there is no
 *   `--settings` flag and no management command.
 *
 * Works in both Deno server and Service Worker contexts.
 *
 * @module @alexi/core/get_application
 */

import { fromFileUrl, resolve, toFileUrl } from "@std/path";
import { Application } from "./application.ts";
import type { ApplicationOptions } from "./application.ts";
import { conf, configureSettings, isSettingsConfigured } from "./conf.ts";
import { setup } from "./setup.ts";
import type { DatabasesConfig } from "./setup.ts";
import type { URLPattern } from "./urls/mod.ts";
import type { Middleware, MiddlewareClass } from "./middleware/mod.ts";
import type { AppConfig, InstalledApp, TemplatesConfig } from "./apps/mod.ts";
import { apps } from "./apps/mod.ts";
import { registerStaticAppPath } from "./staticfiles/finders.ts";
import { registerTemplateDir } from "./views/mod.ts";
import { setStorage } from "./storage/mod.ts";
import type { Storage } from "./storage/mod.ts";
import { configureMailSettings } from "./mail/mod.ts";

export type { Middleware, MiddlewareClass } from "./middleware/mod.ts";
export type { URLPattern } from "./urls/mod.ts";
export type { AppConfig, InstalledApp, TemplatesConfig } from "./apps/mod.ts";
export type { Storage } from "./storage/mod.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Settings accepted by getWorkerApplication() and configureSettings().
 *
 * This is a loose interface — it reads known keys from whatever the user
 * passes in. Unknown keys are silently ignored.
 *
 * Mirrors the shape of a project's settings.ts module.
 */
export interface GetApplicationSettings {
  /** Django-style DATABASES dict of pre-built backend instances */
  DATABASES?: DatabasesConfig;

  /**
   * URL patterns — either an array directly, or a function that returns
   * a module with a urlpatterns export (Django-style ROOT_URLCONF).
   */
  ROOT_URLCONF?:
    | URLPattern[]
    | (() => Promise<
      { urlpatterns?: URLPattern[]; default?: URLPattern[] }
    >);

  /**
   * Middleware stack.
   *
   * Accepts class-based middleware (preferred) or legacy function middleware
   * for backwards compatibility. Middleware is executed in order.
   *
   * @example Class-based (preferred)
   * ```ts
   * import { CorsMiddleware, LoggingMiddleware } from "@alexi/middleware";
   * export const MIDDLEWARE = [LoggingMiddleware, CorsMiddleware];
   * ```
   *
   * @example Legacy function-based
   * ```ts
   * export const MIDDLEWARE = [loggingMiddleware(), corsMiddleware()];
   * ```
   */
  MIDDLEWARE?: Array<MiddlewareClass | Middleware>;

  /** Debug mode */
  DEBUG?: boolean;

  /**
   * Secret key for cryptographic signing (JWT tokens, admin session tokens).
   *
   * Mirrors Django's `SECRET_KEY` setting.
   * If not set, falls back to the `SECRET_KEY` environment variable.
   *
   * @example
   * ```ts
   * export const SECRET_KEY = Deno.env.get("SECRET_KEY") ?? "dev-secret";
   * ```
   */
  SECRET_KEY?: string;

  /**
   * The user model class (or import path) used for authentication.
   *
   * Mirrors Django's `AUTH_USER_MODEL` setting.
   * Pass the model class directly (recommended) or a path string (deprecated).
   *
   * @example
   * ```ts
   * import { UserModel } from "@myapp/web/models.ts";
   * export const AUTH_USER_MODEL = UserModel;
   * ```
   */
  // deno-lint-ignore no-explicit-any
  AUTH_USER_MODEL?: (new () => any) | string;

  /**
   * Django-style TEMPLATES setting.
   * Controls template discovery for runserver and bundle commands.
   *
   * @example
   * export const TEMPLATES = [
   *   { APP_DIRS: true, DIRS: ["./src/my-app/templates"] },
   * ];
   */
  TEMPLATES?: TemplatesConfig[];

  /**
   * List of installed application configurations.
   *
   * Mirrors Django's `INSTALLED_APPS`. Each entry is either a plain
   * {@link AppConfig} object (recommended) or an async import factory function
   * whose `default` export is an `AppConfig`. Plain objects are the preferred,
   * ergonomic pattern and avoid the need for dynamic imports.
   *
   * When `TEMPLATES[0].APP_DIRS` is `true`, each app's `<appPath>/templates/`
   * directory is automatically registered as a template search directory.
   *
   * @example
   * ```ts
   * import { StaticfilesConfig } from "@alexi/staticfiles";
   * import { AuthConfig } from "@alexi/auth";
   *
   * export const INSTALLED_APPS = [
   *   StaticfilesConfig,
   *   AuthConfig,
   * ];
   * ```
   */
  INSTALLED_APPS?: InstalledApp[];

  /**
   * Default hostname the development server (`runserver`) binds to.
   *
   * Mirrors Django's convention of exposing the bind address in settings.
   * CLI flags (`--host`) take precedence over this value.
   *
   * @default "0.0.0.0"
   *
   * @example
   * ```ts
   * export const DEFAULT_HOST = "127.0.0.1";
   * ```
   */
  DEFAULT_HOST?: string;

  /**
   * Default port the development server (`runserver`) listens on.
   *
   * CLI flags (`--port`) take precedence over this value.
   *
   * @default 8000
   *
   * @example
   * ```ts
   * export const DEFAULT_PORT = 3000;
   * ```
   */
  DEFAULT_PORT?: number;

  /**
   * Default file storage backend used for all file/image field uploads.
   *
   * Mirrors Django's `DEFAULT_FILE_STORAGE` setting.
   * The provided backend instance is registered via `setStorage()` during
   * application startup so that `getStorage()` is available everywhere in
   * the running application.
   *
   * @example
   * ```ts
   * import { S3Storage } from "@alexi/storage/backends/s3";
   *
   * export const DEFAULT_FILE_STORAGE = new S3Storage({
   *   bucket: "my-bucket",
   *   region: "us-east-1",
   *   accessKeyId: Deno.env.get("AWS_ACCESS_KEY_ID")!,
   *   secretAccessKey: Deno.env.get("AWS_SECRET_ACCESS_KEY")!,
   * });
   * ```
   */
  DEFAULT_FILE_STORAGE?: Storage;

  /**
   * Absolute filesystem path to the directory that will hold user-uploaded files.
   *
   * Mirrors Django's `MEDIA_ROOT` setting. When set alongside `MEDIA_URL`, the
   * development server (`runserver`) automatically serves files from this
   * directory at the configured URL prefix.
   *
   * **Production note:** Do not serve media files through Alexi in production.
   * Use a dedicated web server (nginx, Caddy) or a cloud storage service instead.
   *
   * @example
   * ```ts
   * export const MEDIA_ROOT = "./media";
   * ```
   */
  MEDIA_ROOT?: string;

  /**
   * URL prefix that the browser uses to access uploaded files.
   *
   * Mirrors Django's `MEDIA_URL` setting. Must include a trailing slash.
   * When `MEDIA_ROOT` is also set, `runserver` serves files from `MEDIA_ROOT`
   * at this prefix automatically.
   *
   * @default "/media/"
   *
   * @example
   * ```ts
   * export const MEDIA_URL = "/media/";
   * ```
   */
  MEDIA_URL?: string;

  // ---------------------------------------------------------------------------
  // Mail settings (mirrors django.core.mail / settings.py)
  // ---------------------------------------------------------------------------

  /**
   * Email backend key or module specifier.
   *
   * Mirrors Django's `EMAIL_BACKEND` setting.
   * Built-in keys: `"smtp"` (default), `"console"`, `"file"`, `"memory"`,
   * `"dummy"`.
   *
   * @default "smtp"
   *
   * @example
   * ```ts
   * export const EMAIL_BACKEND = "console"; // log emails to stdout in dev
   * ```
   */
  EMAIL_BACKEND?: string;

  /**
   * Hostname of the outgoing mail server.
   *
   * Mirrors Django's `EMAIL_HOST`.
   *
   * @default "localhost"
   */
  EMAIL_HOST?: string;

  /**
   * Port used for the SMTP connection.
   *
   * Mirrors Django's `EMAIL_PORT`.
   *
   * @default 587
   */
  EMAIL_PORT?: number;

  /**
   * Username for SMTP authentication.
   *
   * Mirrors Django's `EMAIL_HOST_USER`.
   *
   * @default ""
   */
  EMAIL_HOST_USER?: string;

  /**
   * Password for SMTP authentication.
   *
   * Mirrors Django's `EMAIL_HOST_PASSWORD`.
   *
   * @default ""
   */
  EMAIL_HOST_PASSWORD?: string;

  /**
   * Whether to use STARTTLS (port 587 style).
   *
   * Mutually exclusive with `EMAIL_USE_SSL`.
   * Mirrors Django's `EMAIL_USE_TLS`.
   *
   * @default false
   */
  EMAIL_USE_TLS?: boolean;

  /**
   * Whether to use implicit TLS (port 465 style).
   *
   * Mutually exclusive with `EMAIL_USE_TLS`.
   * Mirrors Django's `EMAIL_USE_SSL`.
   *
   * @default false
   */
  EMAIL_USE_SSL?: boolean;

  /**
   * SMTP connection timeout in milliseconds.
   *
   * Mirrors Django's `EMAIL_TIMEOUT`.
   */
  EMAIL_TIMEOUT?: number;

  /**
   * Default email address used for the `From` header when none is provided.
   *
   * Mirrors Django's `DEFAULT_FROM_EMAIL`.
   *
   * @default "webmaster@localhost"
   */
  DEFAULT_FROM_EMAIL?: string;

  /**
   * Email address used as the `From` header for `mailAdmins()` and
   * `mailManagers()`.
   *
   * Mirrors Django's `SERVER_EMAIL`.
   *
   * @default "root@localhost"
   */
  SERVER_EMAIL?: string;

  /**
   * Subject-line prefix prepended by `mailAdmins()` and `mailManagers()`.
   *
   * Mirrors Django's `EMAIL_SUBJECT_PREFIX`.
   *
   * @default "[Alexi] "
   */
  EMAIL_SUBJECT_PREFIX?: string;

  /**
   * List of `[name, email]` tuples that receive admin mail via `mailAdmins()`.
   *
   * Mirrors Django's `ADMINS`.
   *
   * @example
   * ```ts
   * export const ADMINS: Array<[string, string]> = [
   *   ["Alice", "alice@example.com"],
   * ];
   * ```
   */
  ADMINS?: Array<[string, string]>;

  /**
   * List of `[name, email]` tuples that receive manager mail via
   * `mailManagers()`.
   *
   * Mirrors Django's `MANAGERS`.
   */
  MANAGERS?: Array<[string, string]>;

  /**
   * Filesystem path where `FileEmailBackend` writes `.eml` files.
   *
   * Mirrors Django's `EMAIL_FILE_PATH`.
   *
   * @default "/tmp/alexi-messages"
   */
  EMAIL_FILE_PATH?: string;
}

// =============================================================================
// Server-side factory
// =============================================================================

/**
 * Create a fully initialised Application from the active settings.
 *
 * This is the Alexi equivalent of Django's `get_wsgi_application()`.
 * Settings are resolved in the following order:
 * 1. Explicit `settings` object passed directly to `getHttpApplication(settings)`
 *    (which also registers it via `configureSettings()`).
 * 2. Already-configured global `conf` proxy (e.g. set by `manage.ts --settings`
 *    or an earlier `configureSettings()` call).
 * 3. Dynamic import from the `ALEXI_SETTINGS_MODULE` environment variable
 *    (supports file URLs, relative/absolute `.ts` paths, dotted module names
 *    like `project.production`, or short names like `web`).
 *
 * Use this in server-side entry points (`project/http.ts`, `runserver`).
 * For Service Workers, use `getWorkerApplication(settings)` instead.
 *
 * @example Deno Deploy / deno serve (project/http.ts)
 * ```ts
 * import { getHttpApplication, isSettingsConfigured } from "@alexi/core";
 *
 * export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
 *   ? await getHttpApplication()
 *   : await getHttpApplication(await import("./settings.ts"));
 * ```
 *
 * @param explicitSettings - Optional settings module/object to configure and use
 * @returns A ready-to-use Application instance
 * @throws {Error} If settings are not configured and `ALEXI_SETTINGS_MODULE` is not set
 */
export async function getHttpApplication(
  explicitSettings?: GetApplicationSettings,
): Promise<Application> {
  if (explicitSettings) {
    configureSettings(explicitSettings);
    return _buildApplication(explicitSettings);
  }

  if (!isSettingsConfigured()) {
    const settingsModule = typeof Deno !== "undefined"
      ? Deno.env.get("ALEXI_SETTINGS_MODULE")
      : undefined;

    if (!settingsModule) {
      throw new Error(
        "Alexi settings are not configured. Set the ALEXI_SETTINGS_MODULE " +
          "environment variable, pass settings to getHttpApplication(settings), " +
          "call configureSettings() first, or run via manage.ts with --settings.",
      );
    }

    const importUrl = _resolveSettingsImportUrl(settingsModule);
    const loaded = await import(importUrl) as Record<string, unknown>;
    const settingsObj = (
        loaded.default &&
        typeof loaded.default === "object" &&
        !("DATABASES" in loaded) &&
        !("ROOT_URLCONF" in loaded) &&
        !("INSTALLED_APPS" in loaded)
      )
      ? { ...(loaded.default as Record<string, unknown>), ...loaded }
      : loaded;

    configureSettings(settingsObj as GetApplicationSettings);
  }

  return _buildApplication(conf);
}

/**
 * Resolve an `ALEXI_SETTINGS_MODULE` specifier into a dynamic-import URL.
 *
 * Supported formats:
 * - Full URL (`file://...`, `http://...`, `https://...`, `data:...`)
 * - Relative or absolute `.ts`/`.js`/`.mjs` file path
 * - Dotted module path (e.g. `project.production` → `<cwd>/project/production.ts`)
 * - Short name (e.g. `web` → `<cwd>/project/web.settings.ts`)
 */
function _resolveSettingsImportUrl(settingsModule: string): string {
  if (/^(file|https?|data):/.test(settingsModule)) {
    return settingsModule;
  }

  const cwd = Deno.cwd();

  if (/\.(ts|js|mjs)$/.test(settingsModule)) {
    return toFileUrl(resolve(cwd, settingsModule)).href;
  }

  if (settingsModule.includes(".")) {
    const relPath = `${settingsModule.replace(/\./g, "/")}.ts`;
    return toFileUrl(resolve(cwd, relPath)).href;
  }

  return toFileUrl(resolve(cwd, `project/${settingsModule}.settings.ts`)).href;
}

// =============================================================================
// Service Worker factory
// =============================================================================

/**
 * Create a fully initialised Application from an explicit settings object.
 *
 * Use this in Service Worker entry points (`worker.ts`). The SW runs in the
 * browser — there is no `--settings` flag or management command, so settings
 * are passed directly.
 *
 * For server-side use, use `getHttpApplication()` instead.
 *
 * @example Service Worker (worker.ts)
 * ```ts
 * import { getWorkerApplication } from "@alexi/core";
 * import * as settings from "./settings.ts";
 *
 * declare const self: ServiceWorkerGlobalScope;
 *
 * let app: Awaited<ReturnType<typeof getWorkerApplication>>;
 *
 * self.addEventListener("install", (event) => {
 *   event.waitUntil(
 *     (async () => {
 *       app = await getWorkerApplication(settings);
 *       await self.skipWaiting();
 *     })(),
 *   );
 * });
 *
 * self.addEventListener("fetch", (event) => {
 *   event.respondWith(app.handler(event.request));
 * });
 * ```
 *
 * @param settings - The Service Worker settings module
 * @returns A ready-to-use Application instance
 */
export async function getWorkerApplication(
  settings: GetApplicationSettings,
): Promise<Application> {
  return _buildApplication(settings);
}

// =============================================================================
// Legacy alias — kept for backwards compatibility
// =============================================================================
// Internal helpers
// =============================================================================

/**
 * Core build logic shared by both factories.
 */
async function _buildApplication(
  settings: GetApplicationSettings,
): Promise<Application> {
  // 1. Initialise databases (if configured)
  if (settings.DATABASES) {
    await setup({ DATABASES: settings.DATABASES });
  }

  // 2. Initialise default file storage (if configured)
  if (settings.DEFAULT_FILE_STORAGE) {
    setStorage(settings.DEFAULT_FILE_STORAGE);
  }

  // 3. Configure mail settings so @alexi/mail reads from the active settings
  //    module automatically — no manual wiring needed in user settings files.
  configureMailSettings(settings);

  // 4. Process INSTALLED_APPS and TEMPLATES
  if (settings.INSTALLED_APPS || settings.TEMPLATES) {
    await _processInstalledApps(
      settings.INSTALLED_APPS ?? [],
      settings.TEMPLATES,
    );
  }

  // 5. Resolve URL patterns
  const urls = await _resolveUrlPatterns(settings);

  // 6. Build middleware
  const debug = settings.DEBUG ?? false;
  const middleware = _resolveMiddleware(settings, debug);

  // 7. Create and return Application
  const options: ApplicationOptions = {
    urls,
    middleware,
    debug,
  };

  return new Application(options);
}

/**
 * Process INSTALLED_APPS: resolve each entry, register it in the central
 * `apps` registry, register static/template dirs, and call `ready()`.
 *
 * Accepts both plain {@link AppConfig} objects and async import factory
 * functions. For each resolved app:
 * 1. The app is registered in `@alexi/core/apps` (`apps.register(app)`) and
 *    its `appPath` (if present) is registered with `globalAppDirectoriesFinder`.
 * 2. When `TEMPLATES[0].APP_DIRS` is `true`, the app's `<appPath>/templates/`
 *    directory is registered with the global filesystem template loader.
 * 3. `app.ready()` is called (if defined).
 */
async function _processInstalledApps(
  installedApps: InstalledApp[],
  templates?: TemplatesConfig[],
): Promise<void> {
  const appDirs = templates?.[0]?.APP_DIRS === true;
  const extraDirs = templates?.[0]?.DIRS ?? [];

  // Register explicit TEMPLATES[0].DIRS entries first
  for (const dir of extraDirs) {
    registerTemplateDir(dir);
  }

  for (const entry of installedApps) {
    // Resolve entry to AppConfig
    let app: AppConfig;
    if (typeof entry === "function") {
      const module = await (entry as () => Promise<
        { default?: AppConfig; [key: string]: unknown }
      >)();
      const resolved = module.default as AppConfig | undefined;
      if (!resolved) continue;
      app = resolved;
    } else {
      app = entry as AppConfig;
    }

    const appPath = app.appPath;

    // 1. Register app in central AppRegistry and staticfiles finder
    apps.register(app);
    if (appPath !== undefined) {
      registerStaticAppPath(app.name, appPath);
    }

    // 2. Register template directory when APP_DIRS is true
    if (appDirs && appPath) {
      // Normalise: convert file:// URL to OS path and strip trailing slash
      let resolvedPath = appPath;
      if (appPath.startsWith("file://")) {
        try {
          // fromFileUrl handles Windows paths correctly (e.g. file:///C:/... → C:\...)
          resolvedPath = fromFileUrl(appPath).replace(/[/\\]$/, "");
        } catch {
          // keep original
        }
      }
      registerTemplateDir(`${resolvedPath}/templates`);
    }

    // 3. Call ready() hook
    if (typeof app.ready === "function") {
      await app.ready();
    }
  }
  apps.markReady();
}

/**
 * Resolve URL patterns from settings.
 *
 * Supports three forms:
 * - ROOT_URLCONF as an import function (Django-style)
 * - ROOT_URLCONF as a direct URLPattern array
 * - No ROOT_URLCONF → empty patterns (useful for API-only setups)
 */
async function _resolveUrlPatterns(
  settings: GetApplicationSettings,
): Promise<URLPattern[]> {
  const rootUrlConf = settings.ROOT_URLCONF;

  if (!rootUrlConf) {
    return [];
  }

  // Direct array of URL patterns
  if (Array.isArray(rootUrlConf)) {
    return rootUrlConf;
  }

  // Import function (Django-style ROOT_URLCONF)
  if (typeof rootUrlConf === "function") {
    const module = await rootUrlConf();
    const patterns = module.urlpatterns ?? module.default ?? [];
    return patterns as URLPattern[];
  }

  return [];
}

/**
 * Resolve middleware from settings.
 *
 * Reads the `MIDDLEWARE` array from settings.
 */
function _resolveMiddleware(
  settings: GetApplicationSettings,
  _debug: boolean,
): Array<MiddlewareClass | Middleware> {
  if (settings.MIDDLEWARE) {
    return settings.MIDDLEWARE;
  }

  return [];
}
