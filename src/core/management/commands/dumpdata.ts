/**
 * Dumpdata Management Command (`manage.ts dumpdata`)
 *
 * Mirrors Django's `manage.py dumpdata` command. Serializes model records
 * from the configured database backend to deterministic Django-style JSON
 * fixtures.
 *
 * @module @alexi/core/management/commands/dumpdata
 */

import { dirname } from "@std/path";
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
import { dumpFixtures } from "../fixtures.ts";
import { discoverAppModels } from "../model_discovery.ts";

// =============================================================================
// DumpdataCommand Class
// =============================================================================

/**
 * Built-in command for serializing database records to Django-style JSON
 * fixtures.
 *
 * @example Dump all models with 2-space indentation
 * ```bash
 * deno run -A --unstable-kv manage.ts dumpdata --indent 2 --settings ./project/settings.ts
 * ```
 *
 * @example Dump specific app/model to a file with natural foreign keys
 * ```bash
 * deno run -A --unstable-kv manage.ts dumpdata blog.Post --natural-foreign --indent 2 --output fixtures/posts.json --settings ./project/settings.ts
 * ```
 */
export class DumpdataCommand extends BaseCommand {
  readonly name = "dumpdata";
  readonly help = "Output the contents of the database as a JSON fixture";
  override readonly description =
    "Serializes database records for all installed apps (or specified " +
    "[app[.Model] ...] targets) into deterministic Django-style JSON fixtures.";

  override readonly examples = [
    "manage.ts dumpdata --settings ./project/settings.ts                           - Dump all models to stdout",
    "manage.ts dumpdata blog --indent 2 --settings ./project/settings.ts           - Dump all models in 'blog' app",
    "manage.ts dumpdata blog.Post --output posts.json --indent 2                   - Write fixture to file",
    "manage.ts dumpdata --exclude auth --exclude sessions --indent 2               - Exclude apps or models",
    "manage.ts dumpdata --natural-foreign --indent 2                               - Serialize FKs via naturalKey()",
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

    parser.addArgument("--indent", {
      type: "number",
      required: false,
      help: "Number of spaces to indent pretty-printed JSON output",
    });

    parser.addArgument("--output", {
      type: "string",
      alias: "-o",
      required: false,
      help:
        "Write serialized JSON fixture to the given file path instead of stdout",
    });

    parser.addArgument("--exclude", {
      type: "array",
      alias: "-e",
      required: false,
      help:
        "App label or app.Model to exclude (may be repeated or comma-separated)",
    });

    parser.addArgument("--natural-foreign", {
      type: "boolean",
      default: false,
      help:
        "Use natural keys for foreign key and many-to-many relations when available",
    });

    parser.addArgument("--natural-primary", {
      type: "boolean",
      default: false,
      help: "Omit primary keys for models that define naturalKey()",
    });

    parser.addArgument("--pks", {
      type: "array",
      required: false,
      help:
        "Only dump objects with the specified primary key(s) (single model only)",
    });
  }

  // ===========================================================================
  // Command Execution
  // ===========================================================================

  async handle(options: CommandOptions): Promise<CommandResult> {
    const settingsArg = options.args.settings as string | undefined;
    const databaseName = options.args.database as string | undefined;
    const indent = options.args.indent as number | undefined;
    const outputPath = options.args.output as string | undefined;
    const exclude = options.args.exclude as string[] | undefined;
    const naturalForeign = Boolean(options.args["natural-foreign"]);
    const naturalPrimary = Boolean(options.args["natural-primary"]);
    const pks = options.args.pks as string[] | undefined;
    const targets = options.args._ ?? [];

    try {
      if (
        indent !== undefined &&
        (!Number.isInteger(indent) || indent < 0)
      ) {
        const msg = `--indent must be a non-negative integer (got ${indent}).`;
        this.error(msg);
        return failure(msg);
      }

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

      const models = this._modelsOverride ?? await discoverAppModels();

      const json = await dumpFixtures({
        models,
        backend,
        targets: targets.length > 0 ? targets : undefined,
        exclude,
        naturalForeign,
        naturalPrimary,
        pks,
        indent,
      });

      if (outputPath) {
        const parentDir = dirname(outputPath);
        if (parentDir && parentDir !== ".") {
          await Deno.mkdir(parentDir, { recursive: true });
        }
        await Deno.writeTextFile(outputPath, `${json}\n`);
        this.success(`Wrote fixture data to ${outputPath}`);
      } else {
        this.stdout.log(json);
      }

      return success();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.error(`dumpdata failed: ${message}`);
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
