/**
 * Alexi System Check Framework
 *
 * Django-aligned `django.core.checks` equivalent providing an extensible check
 * registry (`registerCheck(fn, ...tags)`), structured `CheckMessage` severity
 * levels (`Debug`, `Info`, `Warning`, `Error`, `Critical`), built-in model and
 * settings checks, and `--deploy` security checks.
 *
 * @module @alexi/core/management/checks
 */

import { registerBuiltinChecks } from "./builtins.ts";
import type { CheckMessage } from "./messages.ts";
import { CheckRegistry } from "./registry.ts";
import type {
  CheckFunction,
  CheckTag,
  RegisterCheckOptions,
  RegisteredCheck,
  RunChecksOptions,
  RunChecksResult,
} from "./registry.ts";

// =============================================================================
// Re-exports
// =============================================================================

export {
  CHECK_LEVEL_NAMES,
  CheckCritical,
  CheckDebug,
  CheckError,
  CheckInfo,
  CheckLevel,
  CheckMessage,
  CheckWarning,
  Critical,
  Debug,
  Error,
  Info,
  resolveCheckLevel,
  Warning,
} from "./messages.ts";
export type {
  CheckLevelName,
  CheckLevelValue,
  CheckMessageOptions,
} from "./messages.ts";

export { CheckRegistry, Tags } from "./registry.ts";
export type {
  CheckContext,
  CheckFunction,
  CheckTag,
  RegisterCheckOptions,
  RegisteredCheck,
  RunChecksOptions,
  RunChecksResult,
} from "./registry.ts";

export {
  checkDatabaseSettings,
  checkModels,
  checkSecurityDeploy,
  checkStorageSettings,
  checkUrlSettings,
  registerBuiltinChecks,
} from "./builtins.ts";

// =============================================================================
// Global Singleton Registry
// =============================================================================

/**
 * Global system check registry pre-populated with Alexi's built-in checks.
 */
export const checkRegistry: CheckRegistry = new CheckRegistry();
registerBuiltinChecks(checkRegistry);

/**
 * Register a system check function on the global {@link checkRegistry}.
 *
 * @param fn - Check function returning `CheckMessage[]` (sync or async).
 * @param tagsOrOptions - Tag strings (e.g. `Tags.models`, `Tags.security`) and/or
 *   `{ deploy: true }` for deployment-only checks.
 * @returns The registered check function.
 *
 * @example
 * ```ts
 * import { CheckWarning, registerCheck, Tags } from "@alexi/core/management";
 *
 * registerCheck((ctx) => {
 *   if (!ctx.settings?.DEFAULT_FROM_EMAIL) {
 *     return [new CheckWarning("DEFAULT_FROM_EMAIL is empty", { id: "myapp.W001" })];
 *   }
 *   return [];
 * }, Tags.settings);
 * ```
 */
export function registerCheck(
  fn: CheckFunction,
  ...tagsOrOptions: Array<CheckTag | RegisterCheckOptions>
): CheckFunction {
  return checkRegistry.register(fn, ...tagsOrOptions);
}

/**
 * Unregister a check function from the global {@link checkRegistry}.
 */
export function unregisterCheck(fn: CheckFunction): boolean {
  return checkRegistry.unregister(fn);
}

/**
 * Run all matching checks on the global {@link checkRegistry}.
 */
export function runChecks(
  options: RunChecksOptions = {},
): Promise<CheckMessage[]> {
  return checkRegistry.runChecks(options);
}

/**
 * Run all matching checks on the global {@link checkRegistry} and return both
 * emitted messages and the count of silenced checks.
 */
export function runChecksWithSummary(
  options: RunChecksOptions = {},
): Promise<RunChecksResult> {
  return checkRegistry.runChecksWithSummary(options);
}

/**
 * Return all checks registered on the global {@link checkRegistry}.
 */
export function getRegisteredChecks(
  includeDeploymentChecks = false,
): RegisteredCheck[] {
  return checkRegistry.getChecks(includeDeploymentChecks);
}

/**
 * Return the set of all tags available on the global {@link checkRegistry}.
 */
export function tagsAvailable(includeDeploymentChecks = false): Set<string> {
  return checkRegistry.tagsAvailable(includeDeploymentChecks);
}
