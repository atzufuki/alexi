/**
 * System Check Management Command (`manage.ts check`)
 *
 * Mirrors Django's `manage.py check` command. Runs registered system checks
 * (models, settings, databases, storages, custom app checks, and optional
 * `--deploy` security checks) and reports issues with appropriate exit codes.
 *
 * @module @alexi/core/management/commands/check
 */

import { BaseCommand, failure, success } from "../base_command.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "../types.ts";
import { configure, isConfigured } from "../settings_utils.ts";
import { conf, isSettingsConfigured } from "../../conf.ts";
import type { GetApplicationSettings } from "../../get_application.ts";
import { apps } from "../../apps/mod.ts";
import type { AppConfig } from "../../apps/mod.ts";
import type { Model } from "../../db/models/mod.ts";
import {
  CheckLevel,
  CheckRegistry,
  checkRegistry,
  resolveCheckLevel,
} from "../checks/mod.ts";
import {
  discoverAppModels,
  flattenDiscoveredModels,
} from "../model_discovery.ts";

// =============================================================================
// CheckCommand Class
// =============================================================================

/**
 * Built-in command for running Alexi's system check framework.
 *
 * @example Run all standard checks
 * ```bash
 * deno run -A --unstable-kv manage.ts check --settings ./project/settings.ts
 * ```
 *
 * @example Include deployment security checks
 * ```bash
 * deno run -A --unstable-kv manage.ts check --deploy --settings ./project/production.ts
 * ```
 *
 * @example Fail on warnings as well as errors
 * ```bash
 * deno run -A --unstable-kv manage.ts check --deploy --fail-level WARNING --settings ./project/production.ts
 * ```
 */
export class CheckCommand extends BaseCommand {
  readonly name = "check";
  readonly help = "Check the entire Alexi project for potential problems";
  override readonly description =
    "Uses the system check framework to inspect models, settings, databases, " +
    "storages, and (with --deploy) production security configuration.";

  override readonly examples = [
    "manage.ts check --settings ./project/settings.ts                        - Run standard system checks",
    "manage.ts check --deploy --settings ./project/production.ts             - Include deployment security checks",
    "manage.ts check --tag models --settings ./project/settings.ts           - Run only checks tagged 'models'",
    "manage.ts check --list-tags                                             - List available check tags",
    "manage.ts check --deploy --fail-level WARNING --settings ./project/production.ts - Exit non-zero on warnings",
  ];

  private _registry: CheckRegistry = checkRegistry;
  private _modelsOverride?: Array<new () => Model>;
  private _settingsOverride?: GetApplicationSettings;

  /**
   * Override the check registry instance used by this command (useful in tests).
   */
  setRegistry(registry: CheckRegistry): void {
    this._registry = registry;
  }

  /**
   * Inject explicit models to check instead of discovering from installed apps
   * or `ModelRegistry` (useful in tests).
   */
  setModels(models: Array<new () => Model>): void {
    this._modelsOverride = models;
  }

  /**
   * Inject an explicit settings object instead of loading via `configure()`
   * (useful in tests).
   */
  setSettings(settings: GetApplicationSettings): void {
    this._settingsOverride = settings;
  }

  // ===========================================================================
  // Argument Configuration
  // ===========================================================================

  override addArguments(parser: IArgumentParser): void {
    parser.addArgument("--settings", {
      type: "string",
      alias: "-s",
      required: false,
      help: "Settings module to use (e.g. ./project/settings.ts)",
    });

    parser.addArgument("--deploy", {
      type: "boolean",
      default: false,
      help: "Check deployment security settings",
    });

    parser.addArgument("--tag", {
      type: "array",
      alias: "-t",
      required: false,
      help: "Run only checks labeled with the specified tag(s)",
    });

    parser.addArgument("--list-tags", {
      type: "boolean",
      default: false,
      help: "List available check tags and exit",
    });

    parser.addArgument("--fail-level", {
      type: "string",
      default: "ERROR",
      choices: ["CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"],
      help:
        "Message level that causes the command to exit with a non-zero status",
    });

    parser.addArgument("--database", {
      type: "array",
      required: false,
      help: "Run database checks against specific database alias(es)",
    });
  }

  // ===========================================================================
  // Command Execution
  // ===========================================================================

  async handle(options: CommandOptions): Promise<CommandResult> {
    const settingsArg = options.args.settings as string | undefined;
    const deploy = Boolean(options.args.deploy);
    const listTags = Boolean(options.args["list-tags"]);
    const rawTags = options.args.tag as string[] | undefined;
    const failLevelArg = (options.args["fail-level"] as string | undefined) ??
      "ERROR";
    const databases = options.args.database as string[] | undefined;
    const appLabels = options.args._ ?? [];

    try {
      // Load settings when specified or available via env (unless overridden)
      if (!this._settingsOverride) {
        const hasSettingsSource = Boolean(
          settingsArg ?? Deno.env.get("ALEXI_SETTINGS_MODULE"),
        );
        if (hasSettingsSource || !isConfigured()) {
          if (hasSettingsSource) {
            await this.runConfigure(settingsArg);
          }
        }
      }

      // --list-tags: print sorted available tags and exit
      if (listTags) {
        const available = Array.from(this._registry.tagsAvailable(deploy))
          .sort();
        for (const tag of available) {
          this.stdout.log(tag);
        }
        return success();
      }

      // Validate --tag values against registered tags
      const tags = rawTags?.filter((t) => t.length > 0) ?? null;
      if (tags && tags.length > 0) {
        const available = this._registry.tagsAvailable(deploy);
        const invalid = tags.filter((t) => !available.has(t));
        if (invalid.length > 0) {
          const msg = `There is no system check with the '${
            invalid[0]
          }' tag. Available tags: ${Array.from(available).sort().join(", ")}.`;
          this.error(msg);
          return failure(msg);
        }
      }

      // Resolve appConfigs (optionally filtered by positional app labels)
      let appConfigs: AppConfig[] = apps.getAppConfigs();
      if (appLabels.length > 0) {
        const selected: AppConfig[] = [];
        for (const label of appLabels) {
          const cfg = apps.getAppConfig(label);
          if (!cfg) {
            const msg = `No installed app with label '${label}'.`;
            this.error(msg);
            return failure(msg);
          }
          selected.push(cfg);
        }
        appConfigs = selected;
      }

      // Discover models unless explicitly injected
      let models: Array<new () => Model>;
      if (this._modelsOverride !== undefined) {
        models = this._modelsOverride;
      } else {
        const discovered = await discoverAppModels({
          appConfigs,
          includeRegistry: appLabels.length === 0,
        });
        models = flattenDiscoveredModels(discovered);
      }

      const activeSettings = this._settingsOverride ??
        (isSettingsConfigured() ? conf : null);

      const failLevel = resolveCheckLevel(failLevelArg);

      const { messages, silencedCount } = await this._registry
        .runChecksWithSummary({
          appConfigs,
          models,
          settings: activeSettings,
          tags,
          includeDeploymentChecks: deploy,
          databases: databases && databases.length > 0 ? databases : null,
        });

      const silencedLabel = `(${silencedCount} silenced)`;

      if (messages.length === 0) {
        this.stdout.log(
          `System check identified no issues ${silencedLabel}.`,
        );
        return success();
      }

      const serious = messages.filter((m) => m.level >= failLevel);
      const header = serious.length > 0
        ? "SystemCheckError: System check identified some issues:"
        : "System check identified some issues:";

      const writer = serious.length > 0 ? this.stderr : this.stdout;

      if (serious.length > 0) {
        writer.error(header);
      } else {
        writer.log(header);
      }

      // Group output by severity (CRITICAL/ERROR first, then WARNING, INFO, DEBUG)
      const groups: Array<
        { heading: string; filter: (lvl: number) => boolean }
      > = [
        {
          heading: "ERRORS:",
          filter: (lvl) => lvl >= CheckLevel.ERROR,
        },
        {
          heading: "WARNINGS:",
          filter: (lvl) => lvl >= CheckLevel.WARNING && lvl < CheckLevel.ERROR,
        },
        {
          heading: "INFOS:",
          filter: (lvl) => lvl >= CheckLevel.INFO && lvl < CheckLevel.WARNING,
        },
        {
          heading: "DEBUGS:",
          filter: (lvl) => lvl < CheckLevel.INFO,
        },
      ];

      for (const group of groups) {
        const groupMsgs = messages.filter((m) => group.filter(m.level));
        if (groupMsgs.length === 0) continue;
        if (serious.length > 0) {
          writer.error(`\n${group.heading}`);
          for (const msg of groupMsgs) {
            writer.error(msg.toString());
          }
        } else {
          writer.log(`\n${group.heading}`);
          for (const msg of groupMsgs) {
            writer.log(msg.toString());
          }
        }
      }

      const summary = `System check identified ${messages.length} ${
        messages.length === 1 ? "issue" : "issues"
      } ${silencedLabel}.`;

      if (serious.length > 0) {
        writer.error(`\n${summary}`);
        return failure(summary);
      }

      writer.log(`\n${summary}`);
      return success();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.error(`System check failed: ${message}`);
      return failure(message);
    }
  }

  /**
   * Load settings and initialize apps/databases/storages.
   * Extracted as a protected method so tests can override it cleanly.
   */
  protected async runConfigure(settingsArg?: string): Promise<void> {
    await configure(settingsArg);
  }
}
