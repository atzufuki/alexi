/**
 * Shared settings path resolution and unified settings loading utilities.
 *
 * All management commands resolve `--settings` paths identically through
 * {@link resolveSettingsPath} and load settings directly into the single
 * global `@alexi/core/conf` registry (without key stripping or a duplicate
 * settings store).
 *
 * Supported argument formats:
 *   - Short name:      "web"                   → <projectRoot>/project/web.settings.ts
 *   - Dotted module:   "project.web"           → <projectRoot>/project/web.ts
 *   - Relative path:   "./project/settings.ts" → <projectRoot>/project/settings.ts
 *   - Parent relative: "../shared/settings.ts" → <parent>/shared/settings.ts
 *   - Absolute path:   "/home/user/settings.ts" → /home/user/settings.ts
 *   - File URL:        "file:///.../settings.ts" → /.../settings.ts
 *
 * @module @alexi/core/management/settings_utils
 */

import { fromFileUrl, resolve, toFileUrl } from "@std/path";
import {
  conf,
  configureSettings,
  isSettingsConfigured,
  resetSettings,
} from "../conf.ts";
import type { GetApplicationSettings } from "../get_application.ts";
import { setup } from "../setup.ts";
import {
  configureStorages,
  resetStorage,
  setStorage,
} from "../storage/setup.ts";
import { configureMailSettings } from "../mail/settings.ts";
import { apps } from "../apps/mod.ts";

// =============================================================================
// toImportUrl
// =============================================================================

/**
 * Convert a file system path to a `file://` URL string suitable for dynamic
 * `import()`. Handles Windows (`C:\`, `C:/`), Unix, and relative paths.
 *
 * @param filePath - File system path (absolute or relative to `Deno.cwd()`)
 * @returns `file://` URL string
 */
export function toImportUrl(filePath: string): string {
  if (/^(file|https?|data):/.test(filePath)) {
    return filePath;
  }

  // Normalize backslashes to forward slashes
  let normalized = filePath.replace(/\\/g, "/");

  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  // Windows absolute path: C:/...
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `file:///${normalized}`;
  }

  if (/^[a-zA-Z]:/.test(normalized)) {
    return `file:///${normalized}`;
  }

  // Unix absolute path
  if (normalized.startsWith("/")) {
    return `file://${normalized}`;
  }

  // Relative path — resolve against cwd using @std/path so `..` segments collapse cleanly
  const absPath = resolve(Deno.cwd(), filePath);
  return toFileUrl(absPath).href;
}

// =============================================================================
// resolveSettingsPath
// =============================================================================

/**
 * Resolve the `--settings` CLI argument to an absolute file system path.
 *
 * Rules (checked in order):
 * 1. Starts with `file://` → decode via `fromFileUrl()`.
 * 2. Ends with `.ts`, `.js`, or `.mjs` → resolve via `path.resolve(projectRoot, settingsArg)`
 *    (correctly handles `./`, `../`, nested `../../`, bare relative paths, and
 *    already-absolute paths).
 * 3. Contains a `.` → dotted module name (e.g. `project.web`)
 *    → replace `.` with `/`, append `.ts`, resolve against `projectRoot`.
 * 4. Plain short name (e.g. `web`)
 *    → `<projectRoot>/project/<name>.settings.ts`.
 *
 * @param settingsArg - Raw value of the `--settings` flag
 * @param projectRoot - Absolute path to the project root (defaults to `Deno.cwd()`)
 * @returns Absolute path to the settings file
 */
export function resolveSettingsPath(
  settingsArg: string,
  projectRoot: string = Deno.cwd(),
): string {
  if (settingsArg.startsWith("file://")) {
    return fromFileUrl(settingsArg);
  }

  if (/\.(ts|js|mjs)$/.test(settingsArg)) {
    return resolve(projectRoot, settingsArg);
  }

  if (settingsArg.includes(".")) {
    const modulePath = settingsArg.replace(/\./g, "/");
    return resolve(projectRoot, `${modulePath}.ts`);
  }

  return resolve(projectRoot, "project", `${settingsArg}.settings.ts`);
}

// =============================================================================
// Unified Settings Loading (backed by @alexi/core/conf)
// =============================================================================

let _settingsModuleName: string | null = null;
let _dbInitialized = false;

/**
 * Resolve the settings module path from an explicit argument or the
 * `ALEXI_SETTINGS_MODULE` environment variable.
 *
 * @param settingsArg - Settings name or path (optional; falls back to `ALEXI_SETTINGS_MODULE`)
 * @param projectRoot - Project root directory (defaults to `Deno.cwd()`)
 */
export function getSettingsModulePath(
  settingsArg?: string,
  projectRoot: string = Deno.cwd(),
): string {
  const settingsName = settingsArg ?? Deno.env.get("ALEXI_SETTINGS_MODULE");

  if (!settingsName) {
    throw new Error(
      "Settings module not specified. Use --settings <name> or set ALEXI_SETTINGS_MODULE.\n" +
        "Examples:\n" +
        "  manage.ts runserver --settings ./project/settings.ts\n" +
        "  ALEXI_SETTINGS_MODULE=./project/settings.ts manage.ts migrate",
    );
  }

  return resolveSettingsPath(settingsName, projectRoot);
}

/**
 * Return the settings module path that was last loaded via {@link loadSettings},
 * or `null` if none has been loaded yet.
 */
export function getSettingsModuleName(): string | null {
  return _settingsModuleName;
}

/**
 * Dynamically import a settings module and register **all** of its exports
 * into the single global `@alexi/core/conf` registry (merged over
 * `globalSettings` defaults, without stripping custom keys).
 *
 * @param settingsArg - Settings name or path (optional; falls back to `ALEXI_SETTINGS_MODULE`)
 * @param projectRoot - Project root directory (defaults to `Deno.cwd()`)
 * @returns The active `@alexi/core/conf` settings proxy
 */
export async function loadSettings(
  settingsArg?: string,
  projectRoot: string = Deno.cwd(),
): Promise<GetApplicationSettings> {
  const settingsPath = getSettingsModulePath(settingsArg, projectRoot);

  try {
    const settingsUrl = toImportUrl(settingsPath);
    const loaded = await import(settingsUrl) as Record<string, unknown>;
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
    _settingsModuleName = settingsPath;

    return conf;
  } catch (error) {
    throw new Error(
      `Failed to load settings from '${settingsPath}': ${error}`,
    );
  }
}

/**
 * Return the active `@alexi/core/conf` settings proxy.
 *
 * @throws {Error} If settings have not been configured yet.
 */
export function getSettings(): GetApplicationSettings {
  if (!isSettingsConfigured()) {
    throw new Error(
      "Settings not loaded. Call loadSettings() or configureSettings() first, or specify --settings.",
    );
  }
  return conf;
}

/**
 * Check whether the global `@alexi/core/conf` settings registry is configured.
 */
export function isConfigured(): boolean {
  return isSettingsConfigured();
}

/**
 * Check whether the database has been initialized via {@link configure}.
 */
export function isDatabaseInitialized(): boolean {
  return _dbInitialized;
}

/**
 * Load settings, initialize databases, storages, mail settings, and populate
 * the central {@link apps} registry (two-phase startup).
 *
 * Equivalent to Django's `django.setup()`.
 *
 * @param settingsArg - Settings name or path (optional; falls back to `ALEXI_SETTINGS_MODULE`)
 */
export async function configure(settingsArg?: string): Promise<void> {
  const settings = await loadSettings(settingsArg);

  if (settings.DATABASES) {
    await setup({ DATABASES: settings.DATABASES });
    _dbInitialized = true;
  }

  if (settings.STORAGES) {
    configureStorages(settings.STORAGES);
  } else if (settings.DEFAULT_FILE_STORAGE) {
    setStorage(settings.DEFAULT_FILE_STORAGE);
  }

  configureMailSettings(settings);

  if (settings.INSTALLED_APPS && settings.INSTALLED_APPS.length > 0) {
    await apps.populate(settings.INSTALLED_APPS);
  }
}

/**
 * Reset global settings, app registry, storage registry, and mail settings
 * (useful in tests).
 */
export function resetConfiguration(): void {
  _settingsModuleName = null;
  _dbInitialized = false;
  resetSettings();
  apps.clear();
  resetStorage();
  configureMailSettings(null);
}
