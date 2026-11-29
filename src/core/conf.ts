/**
 * Alexi Global Settings Registry
 *
 * Django-style `django.conf.settings` equivalent for Alexi.
 *
 * `settings` is a global, lazily-loaded proxy that always reflects the
 * *active* settings module regardless of how the application was started.
 * It merges project settings on top of {@link globalSettings} defaults without
 * stripping custom keys, and can be imported from any module without
 * hardcoding the settings file path.
 *
 * @module @alexi/core/conf
 *
 * @example
 * ```ts
 * // Instead of:
 * import * as settings from "../../project/settings.ts"; // ❌ hardcoded path
 * const backend = settings.DATABASES.default;
 *
 * // Do this (Django-style):
 * import settings from "@alexi/core/conf";
 * const backend = settings.DATABASES?.default;           // ✅ always active settings
 * ```
 */

import type { GetApplicationSettings } from "./get_application.ts";
import { createGlobalSettings, globalSettings } from "./global_settings.ts";
import { setTemplateDebug } from "./views/debug.ts";

export { createGlobalSettings, globalSettings } from "./global_settings.ts";

// =============================================================================
// Module-level global state
// =============================================================================

let _settings: GetApplicationSettings | null = null;

// =============================================================================
// Public API
// =============================================================================

/**
 * Configure the global settings registry.
 *
 * Merges `settings` on top of {@link globalSettings} defaults while preserving
 * every user-defined setting key (including custom application settings).
 *
 * This is called automatically by `getHttpApplication()`,
 * `getWorkerApplication()`, and management commands.
 *
 * @param settings - The settings object or module exports to activate.
 */
export function configureSettings(settings: GetApplicationSettings): void {
  const merged: Record<string, unknown> = {
    ...(createGlobalSettings() as Record<string, unknown>),
  };

  for (const [key, value] of Object.entries(settings)) {
    if (value !== undefined) {
      merged[key] = value;
    } else if (!(key in merged)) {
      merged[key] = undefined;
    }
  }

  _settings = merged as GetApplicationSettings;
  const tplDebug = _settings.TEMPLATES?.[0]?.OPTIONS?.debug;
  setTemplateDebug(
    typeof tplDebug === "boolean" ? tplDebug : Boolean(_settings.DEBUG),
  );
}

/**
 * Reset the global settings registry.
 *
 * Clears the stored settings. Useful in tests.
 */
export function resetSettings(): void {
  _settings = null;
  setTemplateDebug(null);
}

/**
 * Whether the global settings registry has been configured.
 */
export function isSettingsConfigured(): boolean {
  return _settings !== null;
}

const _proxy: GetApplicationSettings = new Proxy(
  {} as GetApplicationSettings,
  {
    get(_target, prop: string | symbol) {
      if (_settings === null) {
        throw new Error(
          "Alexi settings are not configured. " +
            "Call configureSettings() before accessing settings, or use " +
            "getHttpApplication() which requires settings to be configured " +
            "via the --settings CLI flag.",
        );
      }
      return _settings[prop as keyof GetApplicationSettings];
    },

    has(_target, prop: string | symbol) {
      if (_settings === null) return false;
      return prop in _settings;
    },

    ownKeys(_target) {
      if (_settings === null) return [];
      return Reflect.ownKeys(_settings);
    },

    getOwnPropertyDescriptor(_target, prop: string | symbol) {
      if (_settings === null) return undefined;
      return Object.getOwnPropertyDescriptor(_settings, prop);
    },
  },
);

/**
 * Global settings proxy — always reflects the active settings module.
 *
 * This is the Alexi equivalent of Django's `django.conf.settings`.
 * Import this module and use the default export, mirroring Django's
 * `from django.conf import settings` pattern.
 *
 * @example
 * ```ts
 * import settings from "@alexi/core/conf";
 *
 * // In a view, middleware, or any module:
 * const debug = settings.DEBUG;
 * const db = settings.DATABASES?.default;
 * ```
 *
 * @throws {Error} If accessed before `configureSettings()`,
 *   `getHttpApplication()`, or `getWorkerApplication()` has been called.
 */
export default _proxy;

/**
 * Global settings proxy — always reflects the active settings module.
 *
 * @deprecated Use the default export instead:
 *   `import settings from "@alexi/core/conf"`
 */
export const conf: GetApplicationSettings = _proxy;
