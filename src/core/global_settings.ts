/**
 * Default Alexi settings — Django-style `django.conf.global_settings` equivalent.
 *
 * Every setting defined here serves as a fallback default when
 * {@link configureSettings} merges a project's settings module into the global
 * `@alexi/core/conf` registry.
 *
 * @module @alexi/core/global_settings
 */

import type { GetApplicationSettings } from "./get_application.ts";

/**
 * Default values for all standard Alexi settings.
 *
 * Mirrors `django.conf.global_settings`. Call {@link createGlobalSettings} to
 * obtain a fresh mutable copy with unshared array/object instances.
 */
export const globalSettings: Readonly<GetApplicationSettings> = Object.freeze({
  // Core
  DEBUG: false,
  SECRET_KEY: "",
  ALLOWED_HOSTS: [] as string[],
  SILENCED_SYSTEM_CHECKS: [] as string[],
  APPEND_SLASH: true,

  // Apps & middleware
  INSTALLED_APPS: [],
  MIDDLEWARE: [],
  TEMPLATES: [],

  // Static & media files
  STATIC_URL: "/static/",
  STATIC_ROOT: "./static",
  STATICFILES_DIRS: [] as string[],
  MEDIA_URL: "/media/",
  MEDIA_ROOT: "",

  // Development server
  DEFAULT_HOST: "127.0.0.1",
  DEFAULT_PORT: 8000,

  // CORS
  CORS_ORIGINS: [] as string[],

  // Security headers (SecurityMiddleware)
  SECURE_SSL_REDIRECT: false,
  SECURE_HSTS_SECONDS: 0,
  SECURE_HSTS_INCLUDE_SUBDOMAINS: false,
  SECURE_HSTS_PRELOAD: false,
  SECURE_CONTENT_TYPE_NOSNIFF: true,
  SECURE_REFERRER_POLICY: "same-origin",
  X_FRAME_OPTIONS: "DENY",

  // Email
  EMAIL_BACKEND: "smtp",
  EMAIL_HOST: "localhost",
  EMAIL_PORT: 587,
  EMAIL_HOST_USER: "",
  EMAIL_HOST_PASSWORD: "",
  EMAIL_USE_TLS: false,
  EMAIL_USE_SSL: false,
  DEFAULT_FROM_EMAIL: "webmaster@localhost",
  SERVER_EMAIL: "root@localhost",
  EMAIL_SUBJECT_PREFIX: "[Alexi] ",
  ADMINS: [] as Array<[string, string]>,
  MANAGERS: [] as Array<[string, string]>,
  EMAIL_FILE_PATH: "/tmp/alexi-messages",

  // Sessions (mirrors django.contrib.sessions)
  SESSION_ENGINE: "signed_cookie" as const,
  SESSION_COOKIE_NAME: "sessionid",
  SESSION_COOKIE_AGE: 1_209_600,
  SESSION_COOKIE_PATH: "/",
  SESSION_COOKIE_SECURE: false,
  SESSION_COOKIE_HTTPONLY: true,
  SESSION_COOKIE_SAMESITE: "Lax" as const,
  SESSION_EXPIRE_AT_BROWSER_CLOSE: false,
  SESSION_SAVE_EVERY_REQUEST: false,

  // Messages (mirrors django.contrib.messages)
  MESSAGE_STORAGE: "fallback" as const,
  MESSAGE_LEVEL: 20,
});

/**
 * Return a fresh copy of {@link globalSettings} with cloned array defaults so
 * callers cannot accidentally mutate shared default arrays across
 * configurations or tests.
 */
export function createGlobalSettings(): GetApplicationSettings {
  return {
    ...globalSettings,
    ALLOWED_HOSTS: [...(globalSettings.ALLOWED_HOSTS ?? [])],
    SILENCED_SYSTEM_CHECKS: [...(globalSettings.SILENCED_SYSTEM_CHECKS ?? [])],
    INSTALLED_APPS: [...(globalSettings.INSTALLED_APPS ?? [])],
    MIDDLEWARE: [...(globalSettings.MIDDLEWARE ?? [])],
    TEMPLATES: [...(globalSettings.TEMPLATES ?? [])],
    STATICFILES_DIRS: [...(globalSettings.STATICFILES_DIRS ?? [])],
    CORS_ORIGINS: [...(globalSettings.CORS_ORIGINS ?? [])],
    ADMINS: [...(globalSettings.ADMINS ?? [])],
    MANAGERS: [...(globalSettings.MANAGERS ?? [])],
  };
}
