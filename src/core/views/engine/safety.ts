/**
 * Alexi Template Engine - HTML Escaping & SafeString
 *
 * Extracted into a leaf module so both `renderer.ts`, `filters.ts`, and
 * `@alexi/core/forms` can share `escapeHtml`, `SafeString`, `markSafe`, and
 * `isSafeString` with zero circular imports.
 *
 * No Deno-specific APIs — compatible with Service Workers and browsers.
 *
 * @module @alexi/core/views/engine/safety
 */

/**
 * Escape HTML special characters (`&`, `<`, `>`, `"`, `'`) to prevent XSS.
 *
 * Mirrors Django's `django.utils.html.escape`.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

const SAFE_STRING_BRAND = Symbol.for("alexi.views.SafeString");

/**
 * Wrapper marking a string as already HTML-safe so the template renderer will
 * not auto-escape it.
 *
 * Mirrors Django's `django.utils.safestring.SafeString`.
 */
export class SafeString {
  readonly [SAFE_STRING_BRAND] = true;

  constructor(private readonly value: string) {}

  toString(): string {
    return this.value;
  }

  valueOf(): string {
    return this.value;
  }
}

/**
 * Explicitly mark a string as safe HTML that should not be auto-escaped when
 * rendered with `{{ var }}`.
 *
 * Mirrors Django's `django.utils.safestring.mark_safe`.
 */
export function markSafe(value: string): SafeString {
  return new SafeString(value);
}

/**
 * Return `true` if `value` was created with {@link markSafe} / {@link SafeString}.
 */
export function isSafeString(value: unknown): value is SafeString {
  return (
    value instanceof SafeString ||
    (typeof value === "object" &&
      value !== null &&
      SAFE_STRING_BRAND in value)
  );
}
