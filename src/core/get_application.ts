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
import type { ApplicationOptions, ErrorHandler } from "./application.ts";
import { conf, configureSettings, isSettingsConfigured } from "./conf.ts";
import { setup } from "./setup.ts";
import type { DatabasesConfig } from "./setup.ts";
import type { URLPattern } from "./urls/mod.ts";
import type { Middleware, MiddlewareClass } from "./middleware/mod.ts";
import type { AppConfig, InstalledApp, TemplatesConfig } from "./apps/mod.ts";
import { apps } from "./apps/mod.ts";
import { registerStaticAppPath } from "./staticfiles/finders.ts";
import { registerTemplateDir } from "./views/mod.ts";
import { configureStorages, setStorage } from "./storage/mod.ts";
import type { Storage, StoragesConfig } from "./storage/mod.ts";
import { configureCaches } from "./cache/mod.ts";
import type { BaseCache, CacheEntry, CachesConfig } from "./cache/mod.ts";
import { configureMailSettings } from "./mail/mod.ts";
import type { EmailBackendSpec } from "./mail/mod.ts";
import type { SessionBackendSpec } from "./sessions/types.ts";

export type { Middleware, MiddlewareClass } from "./middleware/mod.ts";
export type { URLPattern } from "./urls/mod.ts";
export type { AppConfig, InstalledApp, TemplatesConfig } from "./apps/mod.ts";
export type { Storage, StoragesConfig } from "./storage/mod.ts";
export type { BaseCache, CacheEntry, CachesConfig } from "./cache/mod.ts";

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
   * a module with a `urlpatterns` export (and optional `handler404` /
   * `handler500` exports), mirroring Django's `ROOT_URLCONF`.
   */
  ROOT_URLCONF?:
    | URLPattern[]
    | (() => Promise<
      {
        urlpatterns?: URLPattern[];
        default?: URLPattern[];
        handler404?: ErrorHandler;
        handler500?: ErrorHandler;
      }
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
   * Django 4.2+ `STORAGES` configuration mapping storage aliases (`default`,
   * `staticfiles`, etc.) to {@link Storage} backend instances or
   * `{ BACKEND: Storage }` descriptors.
   *
   * @example
   * ```ts
   * import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
   * import { StaticFilesStorage } from "@alexi/core/staticfiles";
   *
   * export const STORAGES = {
   *   default: { BACKEND: new FileSystemStorage({ location: "./media", baseUrl: "/media/" }) },
   *   staticfiles: { BACKEND: new StaticFilesStorage({ location: "./static", baseUrl: "/static/" }) },
   * };
   * ```
   */
  STORAGES?: StoragesConfig;

  /**
   * Default file storage backend used for all file/image field uploads.
   *
   * @deprecated Use Django 4.2+ `STORAGES = { default: ... }` instead.
   */
  DEFAULT_FILE_STORAGE?: Storage;

  /**
   * Django-style `CACHES` configuration mapping cache aliases (`default`,
   * `throttles`, etc.) to {@link BaseCache} backend instances or
   * `{ BACKEND: BaseCache }` descriptors.
   *
   * @example
   * ```ts
   * import { DenoKVCache, MemoryCache } from "@alexi/core/cache";
   *
   * export const CACHES = {
   *   default: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
   *   local: { BACKEND: new MemoryCache({ maxEntries: 500 }) },
   * };
   * ```
   */
  CACHES?: CachesConfig;

  /** Allowed host/domain names that this Alexi site can serve.
   * Mirrors Django's `ALLOWED_HOSTS`. Used by `SecurityMiddleware`.
   */
  ALLOWED_HOSTS?: string[];

  /**
   * List of system check message IDs (e.g. `["security.W004"]`) to silence
   * when running `manage.ts check` or `runChecks()`.
   * Mirrors Django's `SILENCED_SYSTEM_CHECKS`.
   */
  SILENCED_SYSTEM_CHECKS?: string[];

  /**
   * When `true` (default), `CommonMiddleware` redirects URLs without a
   * trailing slash to the slash-terminated URL if the latter matches a route.
   * Mirrors Django's `APPEND_SLASH`.
   *
   * @default true
   */
  APPEND_SLASH?: boolean;

  /** Static files URL prefix. Mirrors Django's `STATIC_URL`. @default "/static/" */
  STATIC_URL?: string;

  /** Collected static files root directory. Mirrors Django's `STATIC_ROOT`. @default "./static" */
  STATIC_ROOT?: string;

  /** Additional directories searched for static files. Mirrors Django's `STATICFILES_DIRS`. */
  STATICFILES_DIRS?: string[];

  /** Allowed CORS origins. */
  CORS_ORIGINS?: string[];

  /** Redirect all HTTP requests to HTTPS (`SecurityMiddleware`). @default false */
  SECURE_SSL_REDIRECT?: boolean;

  /** HTTP Strict Transport Security max-age in seconds (`SecurityMiddleware`). @default 0 */
  SECURE_HSTS_SECONDS?: number;

  /** Include subdomains in HSTS header (`SecurityMiddleware`). @default false */
  SECURE_HSTS_INCLUDE_SUBDOMAINS?: boolean;

  /** Include preload directive in HSTS header (`SecurityMiddleware`). @default false */
  SECURE_HSTS_PRELOAD?: boolean;

  /** Set `X-Content-Type-Options: nosniff` (`SecurityMiddleware`). @default true */
  SECURE_CONTENT_TYPE_NOSNIFF?: boolean;

  /** Value for `Referrer-Policy` header (`SecurityMiddleware`). @default "same-origin" */
  SECURE_REFERRER_POLICY?: string | false;

  /** Value for `X-Frame-Options` header (`SecurityMiddleware`). @default "DENY" */
  X_FRAME_OPTIONS?: string | false;

  /** Optional custom 404 handler (can also be exported as `handler404` from `ROOT_URLCONF`). */
  HANDLER404?: ErrorHandler;

  /** Optional custom 500 handler (can also be exported as `handler500` from `ROOT_URLCONF`). */
  HANDLER500?: ErrorHandler;

  /** Glob pattern used by the `test` management command. */
  TEST_PATTERN?: string;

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
   * Email backend key, pre-constructed backend instance, or backend class.
   *
   * Mirrors Django's `EMAIL_BACKEND` setting.
   * Built-in keys: `"smtp"` (default), `"console"`, `"file"`, `"memory"`,
   * `"dummy"` — all work without bare side-effect imports.
   *
   * @default "smtp"
   *
   * @example
   * ```ts
   * export const EMAIL_BACKEND = "console"; // log emails to stdout in dev
   * ```
   */
  EMAIL_BACKEND?: EmailBackendSpec;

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

  // ---------------------------------------------------------------------------
  // Session settings (mirrors django.contrib.sessions)
  // ---------------------------------------------------------------------------

  /**
   * Session storage backend key (`"signed_cookie"`, `"memory"`, `"denokv"`,
   * `"database"`) or a pre-constructed {@link SessionStore} instance.
   *
   * Mirrors Django's `SESSION_ENGINE`.
   *
   * @default "signed_cookie"
   */
  SESSION_ENGINE?: SessionBackendSpec;

  /** Alias for {@link SESSION_ENGINE}. */
  SESSION_BACKEND?: SessionBackendSpec;

  /** Session cookie name. Mirrors Django's `SESSION_COOKIE_NAME`. @default "sessionid" */
  SESSION_COOKIE_NAME?: string;

  /** Session cookie lifetime in seconds. Mirrors Django's `SESSION_COOKIE_AGE`. @default 1209600 */
  SESSION_COOKIE_AGE?: number;

  /** Session cookie `Path` attribute. Mirrors Django's `SESSION_COOKIE_PATH`. @default "/" */
  SESSION_COOKIE_PATH?: string;

  /** Session cookie `Domain` attribute. Mirrors Django's `SESSION_COOKIE_DOMAIN`. */
  SESSION_COOKIE_DOMAIN?: string;

  /** Whether to set `Secure` on session cookies. Mirrors Django's `SESSION_COOKIE_SECURE`. @default false */
  SESSION_COOKIE_SECURE?: boolean;

  /** Whether to set `HttpOnly` on session cookies. Mirrors Django's `SESSION_COOKIE_HTTPONLY`. @default true */
  SESSION_COOKIE_HTTPONLY?: boolean;

  /** Session cookie `SameSite` attribute. Mirrors Django's `SESSION_COOKIE_SAMESITE`. @default "Lax" */
  SESSION_COOKIE_SAMESITE?: "Strict" | "Lax" | "None";

  /** Expire session cookie when browser closes. Mirrors Django's `SESSION_EXPIRE_AT_BROWSER_CLOSE`. @default false */
  SESSION_EXPIRE_AT_BROWSER_CLOSE?: boolean;

  /** Save session & refresh cookie on every request. Mirrors Django's `SESSION_SAVE_EVERY_REQUEST`. @default false */
  SESSION_SAVE_EVERY_REQUEST?: boolean;

  // ---------------------------------------------------------------------------
  // Messages settings (mirrors django.contrib.messages)
  // ---------------------------------------------------------------------------

  /**
   * Flash message storage backend key (`"fallback"`, `"cookie"`, `"session"`)
   * or a custom storage constructor/factory.
   *
   * Mirrors Django's `MESSAGE_STORAGE`.
   *
   * @default "fallback"
   */
  MESSAGE_STORAGE?: unknown;

  /**
   * Minimum flash message level recorded by `MessageMiddleware`.
   * Mirrors Django's `MESSAGE_LEVEL` (`DEBUG=10`, `INFO=20`, `SUCCESS=25`, `WARNING=30`, `ERROR=40`).
   *
   * @default 20
   */
  MESSAGE_LEVEL?: number;

  /**
   * Custom mapping from message level numbers to CSS tag strings.
   * Mirrors Django's `MESSAGE_TAGS`.
   */
  MESSAGE_TAGS?: Record<number, string>;

  /**
   * Custom application settings keys are preserved without stripping.
   */
  [key: string]: unknown;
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
 * import * as defaultSettings from "./settings.ts";
 *
 * export default isSettingsConfigured() || Deno.env.get("ALEXI_SETTINGS_MODULE")
 *   ? await getHttpApplication()
 *   : await getHttpApplication(defaultSettings);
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

  // 2. Initialise storage backends (Django 4.2+ STORAGES preferred; legacy DEFAULT_FILE_STORAGE fallback)
  if (settings.STORAGES) {
    configureStorages(settings.STORAGES);
  } else if (settings.DEFAULT_FILE_STORAGE) {
    setStorage(settings.DEFAULT_FILE_STORAGE);
  }

  // 2b. Initialise cache backends (Django CACHES setting)
  if (settings.CACHES) {
    configureCaches(settings.CACHES);
  }

  // 3. Configure mail settings so @alexi/core/mail reads from the active settings
  //    module automatically — no manual wiring needed in user settings files.
  configureMailSettings(settings);

  // 4. Process INSTALLED_APPS and TEMPLATES (strict two-phase startup)
  if (settings.INSTALLED_APPS || settings.TEMPLATES) {
    await _processInstalledApps(
      settings.INSTALLED_APPS ?? [],
      settings.TEMPLATES,
    );
  }

  // 5. Resolve URL patterns and optional custom error handlers
  const { urls, handler404, handler500 } = await _resolveUrlConf(settings);

  // 6. Build middleware
  const debug = settings.DEBUG ?? false;
  const middleware = _resolveMiddleware(settings, debug);

  // 7. Create and return Application
  const options: ApplicationOptions = {
    urls,
    middleware,
    debug,
    handler404: handler404 ?? settings.HANDLER404,
    handler500: handler500 ?? settings.HANDLER500,
  };

  return new Application(options);
}

/**
 * Process INSTALLED_APPS using strict two-phase startup via `apps.populate()`:
 *
 * - Phase 1: Resolve and register ALL apps in `INSTALLED_APPS`, register each
 *   app's `appPath` with `globalAppDirectoriesFinder`, and register template
 *   directories when `TEMPLATES[0].APP_DIRS` is `true`.
 * - Phase 2: Invoke `await app.ready()` once per app in registration order
 *   (guarded by `apps.ready` so repeated calls never execute `ready()` twice).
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

  const registerAppDirs = (resolvedApps: AppConfig[]): void => {
    for (const app of resolvedApps) {
      const appPath = app.appPath;
      if (appPath !== undefined) {
        registerStaticAppPath(app.name, appPath);
      }

      if (appDirs && appPath) {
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
    }
  };

  if (apps.ready) {
    // Idempotent: do not re-run ready() hooks, just ensure template dirs for
    // already-registered apps are wired if APP_DIRS was requested.
    registerAppDirs(apps.getAppConfigs());
    return;
  }

  if (installedApps.length > 0) {
    await apps.populate(installedApps, {
      onAppsLoaded: registerAppDirs,
    });
  }
}

/**
 * Resolve URL patterns and optional `handler404`/`handler500` from settings.
 */
async function _resolveUrlConf(
  settings: GetApplicationSettings,
): Promise<{
  urls: URLPattern[];
  handler404?: ErrorHandler;
  handler500?: ErrorHandler;
}> {
  const rootUrlConf = settings.ROOT_URLCONF;

  if (!rootUrlConf) {
    return { urls: [] };
  }

  // Direct array of URL patterns
  if (Array.isArray(rootUrlConf)) {
    return { urls: rootUrlConf };
  }

  // Import function (Django-style ROOT_URLCONF)
  if (typeof rootUrlConf === "function") {
    const module = await rootUrlConf();
    const patterns = module.urlpatterns ?? module.default ?? [];
    return {
      urls: patterns as URLPattern[],
      handler404: module.handler404,
      handler500: module.handler500,
    };
  }

  return { urls: [] };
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
