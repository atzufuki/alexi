/**
 * System Check Registry
 *
 * Extensible registry for Alexi system checks, mirroring Django's
 * `django.core.checks.registry.CheckRegistry`.
 *
 * @module @alexi/core/management/checks/registry
 */

import { apps } from "../../apps/mod.ts";
import type { AppConfig } from "../../apps/mod.ts";
import { conf, isSettingsConfigured } from "../../conf.ts";
import type { GetApplicationSettings } from "../../get_application.ts";
import type { Model } from "../../db/models/mod.ts";
import { CheckMessage } from "./messages.ts";

// =============================================================================
// Built-in Tags
// =============================================================================

/**
 * Standard system check tags mirroring Django's `django.core.checks.Tags`.
 */
export const Tags = {
  admin: "admin",
  caches: "caches",
  database: "database",
  files: "files",
  models: "models",
  security: "security",
  settings: "settings",
  staticfiles: "staticfiles",
  templates: "templates",
  urls: "urls",
} as const;

/** Tag string identifying a category of system checks. */
export type CheckTag = string;

// =============================================================================
// Types
// =============================================================================

/**
 * Execution context passed to every registered check function.
 */
export interface CheckContext {
  /** Installed app configurations (or explicit subset being checked). */
  appConfigs: AppConfig[];
  /**
   * Concrete models being checked, or `null` when callers did not supply an
   * explicit model list (allowing model checks to fall back to `ModelRegistry`).
   */
  models: Array<new () => Model> | null;
  /** Active settings snapshot (if configured or explicitly provided). */
  settings: GetApplicationSettings | null;
  /** Optional database alias filter (from `--database`). */
  databases: string[] | null;
}

/**
 * Signature of a system check callback.
 *
 * May be synchronous or asynchronous and returns an array of
 * {@link CheckMessage} instances describing any detected issues.
 */
export type CheckFunction = (
  context: CheckContext,
) => CheckMessage[] | Promise<CheckMessage[]>;

/**
 * Options passed to {@link CheckRegistry.register} / `registerCheck`.
 */
export interface RegisterCheckOptions {
  /**
   * When `true`, the check is only executed when deployment checks are
   * explicitly requested (e.g. `manage.ts check --deploy` or
   * `runChecks({ includeDeploymentChecks: true })`).
   *
   * @default false
   */
  deploy?: boolean;
}

/**
 * Internal metadata for a registered check function.
 */
export interface RegisteredCheck {
  /** The check callback. */
  fn: CheckFunction;
  /** Tags associated with this check. */
  tags: ReadonlySet<string>;
  /** Whether this is a deployment-only check. */
  deploy: boolean;
}

/**
 * Options for {@link CheckRegistry.runChecks}.
 */
export interface RunChecksOptions {
  /** Explicit app configs to check (defaults to `apps.getAppConfigs()`). */
  appConfigs?: AppConfig[] | null;
  /** Explicit model constructors to check. */
  models?: Array<new () => Model>;
  /** Explicit settings object (defaults to active `@alexi/core/conf` if configured). */
  settings?: GetApplicationSettings | null;
  /** Restrict execution to checks carrying at least one of these tags. */
  tags?: string[] | null;
  /** Whether to include deployment-only checks (`--deploy`). @default false */
  includeDeploymentChecks?: boolean;
  /** Optional database aliases to pass to checks. */
  databases?: string[] | null;
  /**
   * Override list of silenced check IDs.
   * Defaults to `settings.SILENCED_SYSTEM_CHECKS`.
   */
  silencedSystemChecks?: string[];
}

/**
 * Detailed result returned by {@link CheckRegistry.runChecksWithSummary}.
 */
export interface RunChecksResult {
  /** Non-silenced messages emitted by executed checks. */
  messages: CheckMessage[];
  /** Count of messages silenced via `SILENCED_SYSTEM_CHECKS`. */
  silencedCount: number;
}

// =============================================================================
// CheckRegistry Class
// =============================================================================

/**
 * Registry that stores and executes system checks.
 *
 * Mirrors Django's `django.core.checks.registry.CheckRegistry`.
 *
 * @example
 * ```ts
 * import { CheckRegistry, CheckWarning, Tags } from "@alexi/core/management";
 *
 * const registry = new CheckRegistry();
 * registry.register((ctx) => {
 *   if (ctx.settings?.DEBUG) {
 *     return [new CheckWarning("DEBUG is enabled", { id: "myapp.W001" })];
 *   }
 *   return [];
 * }, Tags.settings);
 *
 * const messages = await registry.runChecks({ settings: { DEBUG: true } });
 * ```
 */
export class CheckRegistry {
  private _registeredChecks: Map<CheckFunction, RegisteredCheck> = new Map();
  private _deploymentChecks: Map<CheckFunction, RegisteredCheck> = new Map();

  /**
   * Register a system check function with zero or more tags and optional
   * {@link RegisterCheckOptions}.
   *
   * Mirrors Django's `register(check, *tags, deploy=False)`.
   *
   * @param fn - Check function to register.
   * @param tagsOrOptions - Tag strings and/or a `{ deploy: true }` options object.
   * @returns The registered check function (allowing inline usage).
   */
  register(
    fn: CheckFunction,
    ...tagsOrOptions: Array<CheckTag | RegisterCheckOptions>
  ): CheckFunction {
    const tags = new Set<string>();
    let deploy = false;

    for (const item of tagsOrOptions) {
      if (typeof item === "string") {
        tags.add(item);
      } else if (item && typeof item === "object") {
        if (item.deploy === true) {
          deploy = true;
        }
      }
    }

    const entry: RegisteredCheck = { fn, tags, deploy };
    if (deploy) {
      this._deploymentChecks.set(fn, entry);
      this._registeredChecks.delete(fn);
    } else {
      this._registeredChecks.set(fn, entry);
      this._deploymentChecks.delete(fn);
    }

    return fn;
  }

  /**
   * Unregister a previously registered check function.
   *
   * @returns `true` if the check was present and removed, `false` otherwise.
   */
  unregister(fn: CheckFunction): boolean {
    const removedNormal = this._registeredChecks.delete(fn);
    const removedDeploy = this._deploymentChecks.delete(fn);
    return removedNormal || removedDeploy;
  }

  /**
   * Return all registered checks (optionally including deployment checks).
   */
  getChecks(includeDeploymentChecks = false): RegisteredCheck[] {
    const checks = Array.from(this._registeredChecks.values());
    if (includeDeploymentChecks) {
      checks.push(...this._deploymentChecks.values());
    }
    return checks;
  }

  /**
   * Return the set of all tags present on registered checks.
   */
  tagsAvailable(includeDeploymentChecks = false): Set<string> {
    const tags = new Set<string>();
    for (const check of this.getChecks(includeDeploymentChecks)) {
      for (const tag of check.tags) {
        tags.add(tag);
      }
    }
    return tags;
  }

  /**
   * Execute matching checks and return both active messages and silenced count.
   */
  async runChecksWithSummary(
    options: RunChecksOptions = {},
  ): Promise<RunChecksResult> {
    const includeDeploy = options.includeDeploymentChecks === true;
    const requestedTags = options.tags && options.tags.length > 0
      ? new Set(options.tags)
      : null;

    const settings: GetApplicationSettings | null =
      options.settings !== undefined
        ? options.settings
        : (isSettingsConfigured() ? conf : null);

    const appConfigs = options.appConfigs ?? apps.getAppConfigs();
    const models = options.models ?? null;
    const databases = options.databases ?? null;

    const context: CheckContext = {
      appConfigs,
      models,
      settings,
      databases,
    };

    const checksToRun = this.getChecks(includeDeploy).filter((entry) => {
      if (!requestedTags) return true;
      for (const tag of entry.tags) {
        if (requestedTags.has(tag)) return true;
      }
      return false;
    });

    const silencedIds = options.silencedSystemChecks ??
      settings?.SILENCED_SYSTEM_CHECKS ??
      [];

    const messages: CheckMessage[] = [];
    let silencedCount = 0;

    for (const entry of checksToRun) {
      const emitted = await entry.fn(context);
      if (!Array.isArray(emitted)) {
        throw new globalThis.Error(
          `System check '${
            entry.fn.name || "anonymous"
          }' must return an array of CheckMessage instances.`,
        );
      }
      for (const msg of emitted) {
        if (!(msg instanceof CheckMessage)) {
          throw new globalThis.Error(
            `System check '${
              entry.fn.name || "anonymous"
            }' returned a non-CheckMessage value.`,
          );
        }
        if (msg.isSilenced(silencedIds)) {
          silencedCount++;
        } else {
          messages.push(msg);
        }
      }
    }

    return { messages, silencedCount };
  }

  /**
   * Execute matching checks and return all non-silenced {@link CheckMessage}
   * instances.
   */
  async runChecks(options: RunChecksOptions = {}): Promise<CheckMessage[]> {
    const { messages } = await this.runChecksWithSummary(options);
    return messages;
  }

  /**
   * Remove all registered checks from this registry instance.
   */
  clear(): void {
    this._registeredChecks.clear();
    this._deploymentChecks.clear();
  }
}
