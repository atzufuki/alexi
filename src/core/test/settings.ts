/**
 * Django-style temporary settings override helper for `@alexi/core/test`.
 *
 * Mirrors `django.test.override_settings`: temporarily overrides keys in the
 * active `@alexi/core/conf` registry for the duration of `fn` (sync or async)
 * and restores the exact prior state in a `finally` block — even when `fn`
 * throws or rejects.
 *
 * @module @alexi/core/test/settings
 */

import {
  conf,
  configureSettings,
  isSettingsConfigured,
  resetSettings,
} from "../conf.ts";
import type { GetApplicationSettings } from "../get_application.ts";
import {
  configureMailSettings,
  getConfiguredMailSettings,
} from "../mail/settings.ts";
import {
  configureCaches,
  getCacheRegistrySnapshot,
  restoreCacheRegistrySnapshot,
} from "../cache/setup.ts";

/**
 * Temporarily override settings in the global `@alexi/core/conf` registry
 * while executing `fn`, restoring the previous settings state cleanly in a
 * `finally` block.
 *
 * - Supports both synchronous and asynchronous (`async`) callbacks.
 * - Supports nested `overrideSettings()` calls cleanly.
 * - If `@alexi/core/conf` was not configured before calling `overrideSettings`,
 *   it is reset back to the unconfigured state when `fn` completes.
 * - If mail settings were explicitly configured (e.g. by
 *   `getHttpApplication()`), they are temporarily updated and restored too.
 *
 * @param overrides - Partial settings keys to override for the duration of `fn`.
 * @param fn - Synchronous or asynchronous callback to execute with the overridden settings.
 * @returns The return value (or resolved value) of `fn`.
 *
 * @example Synchronous callback
 * ```ts
 * import settings from "@alexi/core/conf";
 * import { overrideSettings } from "@alexi/core/test";
 *
 * const isDebug = overrideSettings({ DEBUG: true }, () => settings.DEBUG);
 * ```
 *
 * @example Async integration test
 * ```ts
 * await overrideSettings({ ALLOWED_HOSTS: ["example.com"] }, async () => {
 *   const res = await client.get("/", { headers: { Host: "example.com" } });
 *   assertStatus(res, 200);
 * });
 * ```
 */
export function overrideSettings<T>(
  overrides: Partial<GetApplicationSettings>,
  fn: () => Promise<T>,
): Promise<T>;
/**
 * Synchronous overload of {@link overrideSettings}.
 */
export function overrideSettings<T>(
  overrides: Partial<GetApplicationSettings>,
  fn: () => T,
): T;
export function overrideSettings<T>(
  overrides: Partial<GetApplicationSettings>,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  const wasConfigured = isSettingsConfigured();
  const previousSnapshot: Record<string, unknown> = {};

  if (wasConfigured) {
    for (const key of Object.keys(conf)) {
      previousSnapshot[key] = (conf as Record<string, unknown>)[key];
    }
  }

  const previousMailSettings = getConfiguredMailSettings();
  const hasCachesOverride = "CACHES" in overrides;
  const previousCacheSnapshot = hasCachesOverride
    ? getCacheRegistrySnapshot()
    : null;

  const merged: Record<string, unknown> = { ...previousSnapshot };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }

  configureSettings(merged as GetApplicationSettings);
  if (previousMailSettings !== null) {
    configureMailSettings({ ...previousMailSettings, ...overrides });
  }
  if (hasCachesOverride) {
    restoreCacheRegistrySnapshot(new Map());
    if (overrides.CACHES) {
      configureCaches(overrides.CACHES);
    }
  }

  const restore = (): void => {
    if (wasConfigured) {
      configureSettings(previousSnapshot as GetApplicationSettings);
    } else {
      resetSettings();
    }
    configureMailSettings(previousMailSettings);
    if (previousCacheSnapshot !== null) {
      restoreCacheRegistrySnapshot(previousCacheSnapshot);
    }
  };

  try {
    const result = fn();
    if (
      result !== null &&
      result !== undefined &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as PromiseLike<T>).then === "function"
    ) {
      return (result as Promise<T>).finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}
