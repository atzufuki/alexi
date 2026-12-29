/**
 * Template Debug Mode State
 *
 * Controls whether detailed template rendering errors (template names and
 * error messages) are included in HTTP 500 responses.
 *
 * Defaults to `false` (safe for production). Populated automatically by
 * `configureSettings()` in `@alexi/core` and falls back to `Deno.env.get("DEBUG") === "true"`
 * when not explicitly configured.
 *
 * @module @alexi/core/views/debug
 */

let _templateDebug: boolean | null = null;

/**
 * Configure whether template views include detailed error messages in HTTP 500
 * responses. Pass `null` to reset to environment-variable fallback.
 */
export function setTemplateDebug(debug: boolean | null): void {
  _templateDebug = debug;
}

/**
 * Return `true` when detailed template error responses are permitted.
 *
 * Precedence:
 * 1. Explicit per-view `explicit` flag (when defined)
 * 2. Configured value set via {@link setTemplateDebug} (from `settings.DEBUG`)
 * 3. `Deno.env.get("DEBUG") === "true"` (wrapped in try/catch for SW/browser)
 */
export function isTemplateDebug(explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  if (_templateDebug !== null) {
    return _templateDebug;
  }
  try {
    return Deno.env.get("DEBUG") === "true";
  } catch {
    return false;
  }
}
