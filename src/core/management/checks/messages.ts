/**
 * System Check Messages & Severity Levels
 *
 * Mirrors Django's `django.core.checks.messages` module (`CheckMessage`,
 * `Debug`, `Info`, `Warning`, `Error`, `Critical`).
 *
 * @module @alexi/core/management/checks/messages
 */

import { conf, isSettingsConfigured } from "../../conf.ts";

// =============================================================================
// Severity Levels
// =============================================================================

/**
 * Numeric severity levels for system check messages, matching Django's
 * `django.core.checks.messages` constants.
 */
export const CheckLevel = {
  /** Diagnostic / debug check message (10). */
  DEBUG: 10,
  /** Informational check message (20). */
  INFO: 20,
  /** Non-fatal warning message (30). */
  WARNING: 30,
  /** Serious error that causes `manage.ts check` to fail by default (40). */
  ERROR: 40,
  /** Critical error indicating a severe configuration or model failure (50). */
  CRITICAL: 50,
} as const;

/** Union of built-in numeric {@link CheckLevel} values. */
export type CheckLevelValue = (typeof CheckLevel)[keyof typeof CheckLevel];

/** Canonical uppercase string names for {@link CheckLevel} values. */
export type CheckLevelName =
  | "DEBUG"
  | "INFO"
  | "WARNING"
  | "ERROR"
  | "CRITICAL";

/** Mapping from numeric check level to canonical level name. */
export const CHECK_LEVEL_NAMES: Readonly<Record<number, CheckLevelName>> =
  Object.freeze({
    [CheckLevel.DEBUG]: "DEBUG",
    [CheckLevel.INFO]: "INFO",
    [CheckLevel.WARNING]: "WARNING",
    [CheckLevel.ERROR]: "ERROR",
    [CheckLevel.CRITICAL]: "CRITICAL",
  });

/**
 * Resolve a level name (e.g. `"WARNING"`) or numeric level into a numeric
 * severity value.
 *
 * @throws {Error} If the level name is unrecognized.
 */
export function resolveCheckLevel(level: string | number): number {
  if (typeof level === "number") {
    return level;
  }
  const normalized = level.trim().toUpperCase();
  switch (normalized) {
    case "DEBUG":
      return CheckLevel.DEBUG;
    case "INFO":
      return CheckLevel.INFO;
    case "WARNING":
      return CheckLevel.WARNING;
    case "ERROR":
      return CheckLevel.ERROR;
    case "CRITICAL":
      return CheckLevel.CRITICAL;
    default:
      throw new globalThis.Error(
        `Unknown check level '${level}'. Valid levels: CRITICAL, ERROR, WARNING, INFO, DEBUG.`,
      );
  }
}

// =============================================================================
// CheckMessage Options & Base Class
// =============================================================================

/**
 * Optional metadata attached to a {@link CheckMessage}.
 */
export interface CheckMessageOptions {
  /** Actionable suggestion for resolving the issue. */
  hint?: string | null;
  /** The object (model class, field, app name, etc.) associated with the issue. */
  obj?: unknown;
  /** Unique check identifier such as `"models.E028"` or `"security.W018"`. */
  id?: string | null;
}

/**
 * Format the `obj` attribute of a {@link CheckMessage} into a human-readable
 * label (matching Django's `CheckMessage.__str__`).
 */
function formatCheckObj(obj: unknown): string {
  if (obj === null || obj === undefined) {
    return "?";
  }
  if (typeof obj === "string") {
    return obj;
  }
  if (typeof obj === "function") {
    return obj.name || "?";
  }
  if (
    typeof obj === "object" &&
    "name" in obj &&
    typeof (obj as { name: unknown }).name === "string" &&
    (obj as { name: string }).name.length > 0
  ) {
    return (obj as { name: string }).name;
  }
  return String(obj);
}

/**
 * Base class for all system check messages.
 *
 * Mirrors Django's `django.core.checks.CheckMessage`.
 *
 * @example
 * ```ts
 * import { CheckWarning } from "@alexi/core/management";
 *
 * const warning = new CheckWarning("DEBUG is enabled in deployment.", {
 *   hint: "Set DEBUG = false in production settings.",
 *   id: "security.W018",
 * });
 * ```
 */
export class CheckMessage {
  /** Numeric severity level (see {@link CheckLevel}). */
  readonly level: number;
  /** Human-readable description of the issue. */
  readonly msg: string;
  /** Optional hint explaining how to fix the issue. */
  readonly hint: string | null;
  /** Optional subject object (e.g. a Model class, field, or setting name). */
  readonly obj: unknown;
  /** Optional unique check ID (e.g. `"models.E028"`, `"security.W018"`). */
  readonly id: string | null;

  constructor(
    level: number,
    msg: string,
    options: CheckMessageOptions = {},
  ) {
    this.level = level;
    this.msg = msg;
    this.hint = options.hint ?? null;
    this.obj = options.obj ?? null;
    this.id = options.id ?? null;
  }

  /**
   * Canonical uppercase level name (e.g. `"WARNING"`, `"ERROR"`).
   */
  get levelName(): string {
    return CHECK_LEVEL_NAMES[this.level] ?? `LEVEL_${this.level}`;
  }

  /**
   * Return `true` if this message's severity is greater than or equal to
   * `level` (defaults to {@link CheckLevel.ERROR}).
   */
  isSerious(level: number = CheckLevel.ERROR): boolean {
    return this.level >= level;
  }

  /**
   * Return `true` if this message's `id` is listed in `silencedIds` (or in
   * `settings.SILENCED_SYSTEM_CHECKS` when `silencedIds` is omitted).
   */
  isSilenced(silencedIds?: ReadonlyArray<string>): boolean {
    if (!this.id) return false;
    const ids = silencedIds ??
      (isSettingsConfigured() ? (conf.SILENCED_SYSTEM_CHECKS ?? []) : []);
    return ids.includes(this.id);
  }

  /**
   * Format the message in Django's canonical style:
   * `<obj>: (<id>) <msg>\n\tHINT: <hint>`.
   */
  toString(): string {
    const objLabel = formatCheckObj(this.obj);
    const idPrefix = this.id ? `(${this.id}) ` : "";
    const hintSuffix = this.hint ? `\n\tHINT: ${this.hint}` : "";
    return `${objLabel}: ${idPrefix}${this.msg}${hintSuffix}`;
  }
}

// =============================================================================
// Severity Subclasses
// =============================================================================

/** System check message at {@link CheckLevel.DEBUG} (10). */
export class CheckDebug extends CheckMessage {
  constructor(msg: string, options: CheckMessageOptions = {}) {
    super(CheckLevel.DEBUG, msg, options);
  }
}

/** System check message at {@link CheckLevel.INFO} (20). */
export class CheckInfo extends CheckMessage {
  constructor(msg: string, options: CheckMessageOptions = {}) {
    super(CheckLevel.INFO, msg, options);
  }
}

/** System check message at {@link CheckLevel.WARNING} (30). */
export class CheckWarning extends CheckMessage {
  constructor(msg: string, options: CheckMessageOptions = {}) {
    super(CheckLevel.WARNING, msg, options);
  }
}

/** System check message at {@link CheckLevel.ERROR} (40). */
export class CheckError extends CheckMessage {
  constructor(msg: string, options: CheckMessageOptions = {}) {
    super(CheckLevel.ERROR, msg, options);
  }
}

/** System check message at {@link CheckLevel.CRITICAL} (50). */
export class CheckCritical extends CheckMessage {
  constructor(msg: string, options: CheckMessageOptions = {}) {
    super(CheckLevel.CRITICAL, msg, options);
  }
}

// Django-parity aliases
export {
  CheckCritical as Critical,
  CheckDebug as Debug,
  CheckError as Error,
  CheckInfo as Info,
  CheckWarning as Warning,
};
