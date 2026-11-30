/**
 * Loaddata Management Command (`manage.ts loaddata`)
 *
 * Mirrors Django's `manage.py loaddata` command. Loads one or more JSON
 * fixture files into the configured database inside an `atomic()` transaction
 * with ForeignKey dependency ordering and clear contextual error reporting.
 *
 * @module @alexi/core/management/commands/loaddata
 */

import { BaseCommand, failure, success } from "../base_command.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "../types.ts";
import { configure, isConfigured } from "../settings_utils.ts";
import { getBackend, getBackendByName, isInitialized } from "../../db/mod.ts";
import type { DatabaseBackend } from "../../db/mod.ts";
import type { Model } from "../../db/models/mod.ts";
import {
  type FixtureInput,
  loadFixtures,
  parseFixtureJson,
} from "../fixtures.ts";
import { discoverAppModels } from "../model_discovery.ts";

// =============================================================================
// LoaddataCommand Class
// =============================================================================

/**
 * Built-in command for loading JSON fixtures into the database inside an
 * `atomic()` transaction.
 *
 * @example Load a single fixture file
 * ```bash
 * deno run -A --unstable-kv manage.ts loaddata fixtures/initial.json --settings ./project/settings.ts
 * ```
 *
 * @example Load multiple fixtures in one atomic transaction
 * ```bash
 * deno run -A --unstable-kv manage.ts loaddata fixtures/authors.json fixtures/posts.json --settings ./project/settings.ts
 * ```
 */
export class LoaddataCommand extends BaseCommand {
  readonly name = "loaddata";
  readonly help = "Install the named JSON fixture(s) in the database";
  override readonly description =
    "Loads one or more Django-style JSON fixture files into the configured " +
    "database inside an atomic() transaction, ordering models by ForeignKey " +
    "dependencies automatically.";

  override readonly examples = [
    "manage.ts loaddata fixtures/initial.json --settings ./project/settings.ts  - Load a JSON fixture",
    "manage.ts loaddata a.json b.json --settings ./project/settings.ts          - Load multiple fixtures atomically",
    "manage.ts loaddata data.json --app blog --settings ./project/settings.ts   - Load only records from 'blog'",
    "manage.ts loaddata data.json --exclude auth --ignorenonexistent            - Exclude an app and ignore unknown fields",
  ];

  private _modelsOverride?: Map<string, Array<new () => Model>>;
  private _backendOverride?: DatabaseBackend;

  /**
   * Inject an explicit `appLabel -> Model[]` map instead of discovering models
   * from installed apps (useful in tests and custom tooling).
   */
  setModels(models: Map<string, Array<new () => Model>>): void {
    this._modelsOverride = models;
  }

  /**
   * Inject an explicit database backend instead of resolving via settings
   * (useful in tests).
   */
  setBackend(backend: DatabaseBackend): void {
    this._backendOverride = backend;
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

    parser.addArgument("--database", {
      type: "string",
      required: false,
      help:
        "Named database backend from DATABASES settings (defaults to 'default')",
    });

    parser.addArgument("--app", {
      type: "string",
      required: false,
      help: "Only load fixture records belonging to the specified app label",
    });

    parser.addArgument("--exclude", {
      type: "array",
      alias: "-e",
      required: false,
      help:
        "App label or app.Model to skip while loading (may be repeated or comma-separated)",
    });

    parser.addArgument("--ignorenonexistent", {
      type: "boolean",
      alias: "-i",
      default: false,
      help:
        "Ignore fields in fixture files that do not exist on the target model",
    });
  }

  // ===========================================================================
  // Command Execution
  // ===========================================================================

  async handle(options: CommandOptions): Promise<CommandResult> {
    const settingsArg = options.args.settings as string | undefined;
    const databaseName = options.args.database as string | undefined;
    const appLabel = options.args.app as string | undefined;
    const exclude = options.args.exclude as string[] | undefined;
    const ignoreNonexistent = Boolean(options.args.ignorenonexistent);
    const fixturePaths = options.args._ ?? [];

    if (fixturePaths.length === 0) {
      const msg =
        "No database fixture specified. Please provide the path of at least one fixture in the command line.";
      this.error(msg);
      return failure(msg);
    }

    try {
      // Configure settings & database if not already injected/configured
      if (!this._backendOverride) {
        const hasSettingsSource = Boolean(
          settingsArg ?? Deno.env.get("ALEXI_SETTINGS_MODULE"),
        );
        if (hasSettingsSource && !isConfigured()) {
          await this.runConfigure(settingsArg);
        } else if (settingsArg) {
          await this.runConfigure(settingsArg);
        }
      }

      const backend = this._resolveBackend(databaseName);
      if (!backend) {
        const msg = databaseName
          ? `Unknown database backend '${databaseName}'. Check your DATABASES settings.`
          : "No database backend configured. Check your DATABASES settings.";
        this.error(msg);
        return failure(msg);
      }

      if (!backend.isConnected) {
        await backend.connect();
      }

      // Read and parse every fixture file before opening the transaction
      const parsedFixtures: FixtureInput[] = [];
      for (const fixturePath of fixturePaths) {
        let content: string;
        try {
          content = await Deno.readTextFile(fixturePath);
        } catch (err) {
          throw new Error(
            `Could not read fixture file '${fixturePath}': ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        const records = parseFixtureJson(content, fixturePath);
        parsedFixtures.push({ source: fixturePath, records });
      }

      const models = this._modelsOverride ?? await discoverAppModels();

      const result = await loadFixtures(parsedFixtures, {
        models,
        backend,
        appLabel,
        exclude,
        ignoreNonexistent,
      });

      this.stdout.log(
        `Installed ${result.loadedCount} object(s) from ${result.fixtureCount} fixture(s)`,
      );

      return success();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.error(message);
      return failure(message);
    }
  }

  private _resolveBackend(databaseName?: string): DatabaseBackend | null {
    if (this._backendOverride) {
      return this._backendOverride;
    }
    if (databaseName) {
      return getBackendByName(databaseName) ?? null;
    }
    if (isInitialized()) {
      return getBackend();
    }
    return null;
  }

  /**
   * Load settings and register database backends.
   * Extracted as a protected method so tests can override it cleanly.
   */
  protected async runConfigure(settingsArg?: string): Promise<void> {
    await configure(settingsArg);
  }
}
