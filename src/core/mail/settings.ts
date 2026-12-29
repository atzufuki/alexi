/**
 * Internal mail settings store for `@alexi/core/mail`.
 *
 * Placed in its own leaf module so both `mail.ts` and `message.ts` (and mail
 * backends) can read mail settings synchronously without circular imports or
 * `globalThis` hacks.
 *
 * @module @alexi/core/mail/settings
 */

import { conf, isSettingsConfigured } from "../conf.ts";

// deno-lint-ignore no-explicit-any
let _mailSettings: Record<string, any> | null = null;

/**
 * Configure the mail settings store.
 *
 * Called automatically by `getHttpApplication()` and `getWorkerApplication()`.
 * Pass `null` to reset (useful in tests).
 *
 * @param settings - An object whose keys are mail-related settings constants
 *   (e.g. `EMAIL_BACKEND`, `EMAIL_HOST`, `DEFAULT_FROM_EMAIL`, …).
 */
// deno-lint-ignore no-explicit-any
export function configureMailSettings(
  settings: Record<string, any> | null,
): void {
  _mailSettings = settings;
}

/**
 * Return the currently configured mail settings override object, or `null` if
 * none has been set explicitly.
 */
export function getConfiguredMailSettings(): Record<string, unknown> | null {
  return _mailSettings;
}

/**
 * Read a mail setting value with fallback to the global `@alexi/core/conf`
 * registry and finally `defaultValue`.
 *
 * @param key - Settings key.
 * @param defaultValue - Fallback value.
 * @returns The setting value or `defaultValue`.
 */
export function getMailSetting<T>(key: string, defaultValue: T): T {
  if (_mailSettings !== null && key in _mailSettings) {
    return _mailSettings[key] as T;
  }

  if (isSettingsConfigured()) {
    const val = (conf as Record<string, unknown>)[key];
    if (val !== undefined) {
      return val as T;
    }
  }

  return defaultValue;
}
