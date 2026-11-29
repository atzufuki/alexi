/**
 * Internal email backend registry for `@alexi/core/mail`.
 *
 * Placed in its own leaf module so both `mail.ts` and individual backend
 * modules (`smtp.ts`, `console.ts`, `file.ts`, `memory.ts`, `dummy.ts`) can
 * share the registry without circular imports.
 *
 * @module @alexi/core/mail/registry
 */

import type { BaseEmailBackend } from "./backends/base.ts";

/** Constructor signature for a {@link BaseEmailBackend} subclass. */
// deno-lint-ignore no-explicit-any
export type EmailBackendConstructor = new (...args: any[]) => BaseEmailBackend;

/** Internal map of backend keys to constructors. */
export const _backendCache = new Map<string, EmailBackendConstructor>();

/**
 * Registers an email backend class under the given key so that
 * `getConnection()` can instantiate it synchronously.
 *
 * Built-in backends (`"smtp"`, `"console"`, `"file"`, `"memory"`, `"dummy"`)
 * are available automatically without side-effect imports. Call this to
 * register custom backends.
 *
 * @param key - Unique backend identifier.
 * @param cls - Backend class (must extend {@link BaseEmailBackend}).
 *
 * @category Connection
 */
export function registerBackend(
  key: string,
  cls: EmailBackendConstructor,
): void {
  _backendCache.set(key, cls);
}
