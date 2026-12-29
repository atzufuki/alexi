/**
 * Standard message levels and tag mappings for Alexi's flash messages
 * framework.
 *
 * Mirrors `django.contrib.messages.constants`.
 *
 * @module @alexi/core/messages/constants
 */

import { conf, isSettingsConfigured } from "../conf.ts";

/** Debug-level message (`10`). Ignored by default unless `MESSAGE_LEVEL <= 10`. */
export const DEBUG = 10;

/** Informational message (`20`). Default minimum level. */
export const INFO = 20;

/** Success message (`25`). */
export const SUCCESS = 25;

/** Warning message (`30`). */
export const WARNING = 30;

/** Error message (`40`). */
export const ERROR = 40;

/**
 * Default mapping from numeric message levels to CSS class tag strings.
 * Mirrors `django.contrib.messages.constants.DEFAULT_TAGS`.
 */
export const DEFAULT_TAGS: Readonly<Record<number, string>> = Object.freeze({
  [DEBUG]: "debug",
  [INFO]: "info",
  [SUCCESS]: "success",
  [WARNING]: "warning",
  [ERROR]: "error",
});

/**
 * Mapping of level names to numeric constants exposed in template contexts as
 * `DEFAULT_MESSAGE_LEVELS`.
 * Mirrors `django.contrib.messages.constants.DEFAULT_LEVELS`.
 */
export const DEFAULT_LEVELS: Readonly<Record<string, number>> = Object.freeze({
  DEBUG,
  INFO,
  SUCCESS,
  WARNING,
  ERROR,
});

/**
 * Return the active level-to-tag mapping, merging any custom `MESSAGE_TAGS`
 * configured in `@alexi/core/conf` on top of {@link DEFAULT_TAGS}.
 */
export function getLevelTags(): Record<number, string> {
  const tags: Record<number, string> = { ...DEFAULT_TAGS };
  if (isSettingsConfigured()) {
    const configured = (conf as Record<string, unknown>)["MESSAGE_TAGS"];
    if (configured && typeof configured === "object") {
      for (
        const [k, v] of Object.entries(configured as Record<string, unknown>)
      ) {
        const levelNum = Number(k);
        if (!Number.isNaN(levelNum) && typeof v === "string") {
          tags[levelNum] = v;
        }
      }
    }
  }
  return tags;
}

/**
 * Return the default minimum message level (`MESSAGE_LEVEL` from settings, or
 * {@link INFO} `20`).
 */
export function getDefaultMessageLevel(): number {
  if (isSettingsConfigured()) {
    const configured = (conf as Record<string, unknown>)["MESSAGE_LEVEL"];
    if (typeof configured === "number" && !Number.isNaN(configured)) {
      return configured;
    }
  }
  return INFO;
}
