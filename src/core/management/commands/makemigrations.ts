/**
 * Makemigrations Command
 *
 * Generate migration templates based on model changes.
 *
 * @module @alexi/core/commands/makemigrations
 */

import { BaseCommand, failure, success } from "../base_command.ts";
import type {
  CommandOptions,
  CommandResult,
  IArgumentParser,
} from "../types.ts";
import {
  buildProjectStateFromMigrations,
  type Change,
  formatChange,
  MigrationLoader,
  ProjectState,
  StateComparator,
} from "../../db/migrations/mod.ts";
import { isAbstractModel, Model, ModelRegistry } from "../../db/models/mod.ts";

// =============================================================================
// MakemigrationsCommand Class
// =============================================================================

/**
 * Generate migration templates
 *
 * Creates a new migration file with detected changes as comments.
 * The developer then fills in the forwards() and backwards() implementations.
 *
 * @example Create a new migration
 * ```bash
 * deno run -A manage.ts makemigrations users --name add_email
 * ```
 *
 * @example Check for unmigrated changes without creating files
 * ```bash
 * deno run -A manage.ts makemigrations --check
 * ```
 *
 * @example Show what would be generated
 * ```bash
 * deno run -A manage.ts makemigrations users --dry-run
 * ```
 */
export class MakemigrationsCommand extends BaseCommand {
  readonly name = "makemigrations";
  readonly help = "Generate new migration file";
  override readonly description =
    "Creates a new migration file with a template. Detected model changes " +
    "are added as comments to guide implementation.";

  override readonly examples = [
    "manage.ts makemigrations users                - Create migration for 'users' app",
    "manage.ts makemigrations users --name add_email - Create with custom name",
    "manage.ts makemigrations --check               - Check for unmigrated changes",
    "manage.ts makemigrations --empty users         - Create empty migration",
    "manage.ts makemigrations --dry-run             - Show what would be generated",
  ];

  // ===========================================================================
  // Argument Configuration
  // ===========================================================================

  override addArguments(parser: IArgumentParser): void {
    parser.addArgument("app", {
      type: "string",
      required: false,
      help: "App label to create migration for",
    });

    parser.addArgument("--name", {
      type: "string",
      alias: "-n",
      help: "Custom migration name suffix (e.g., 'add_email')",
    });

    parser.addArgument("--empty", {
      type: "boolean",
      default: false,
      help: "Create an empty migration template",
    });

    parser.addArgument("--check", {
      type: "boolean",
      default: false,
      help: "Check for unmigrated changes without creating files",
    });

    parser.addArgument("--dry-run", {
      type: "boolean",
      default: false,
      help: "Show what would be generated without writing files",
    });

    parser.addArgument("--migrations-dir", {
      type: "string",
      required: false,
      help: "Path to migrations directory",
    });
  }

  /** Optional injected models map (`appLabel -> Model[]`) for programmatic use/tests. */
  private _modelsOverride?: Map<string, Array<new () => Model>>;

  /** Optional injected previous migration state for programmatic use/tests. */
  private _fromStateOverride?: ProjectState;

  /**
   * Inject explicit models map (`appLabel -> Model[]`) instead of scanning disk
   * or the global `ModelRegistry` (useful for tests and custom tooling).
   */
  setModels(models: Map<string, Array<new () => Model>>): void {
    this._modelsOverride = models;
  }

  /**
   * Inject an explicit prior migration {@link ProjectState} for comparison.
   */
  setMigrationState(state: ProjectState): void {
    this._fromStateOverride = state;
  }

  /**
   * Compare the schema reconstructed from existing migrations against current
   * model definitions using {@link StateComparator}.
   */
  async detectChanges(options?: {
    appLabel?: string;
    migrationsDir?: string;
    fromState?: ProjectState;
    models?: Map<string, Array<new () => Model>>;
  }): Promise<Change[]> {
    const appLabel = options?.appLabel;
    const baseDir = options?.migrationsDir ?? Deno.cwd();

    // 1. Build prior state from existing migrations (or override)
    let fromState = options?.fromState ?? this._fromStateOverride;
    if (!fromState) {
      const loader = new MigrationLoader();
      try {
        await loader.loadFromDirectory(baseDir);
        const ordered = loader.getOrderedMigrations();
        fromState = await buildProjectStateFromMigrations(ordered);
      } catch {
        fromState = ProjectState.empty();
      }
    }

    // 2. Build target state from current model definitions
    const modelsMap = options?.models ??
      this._modelsOverride ??
      await this._discoverModels(baseDir, appLabel);
    const toState = ProjectState.fromModels(modelsMap);

    // 3. Compare with StateComparator
    const comparator = new StateComparator();
    const allChanges = comparator.compare(fromState, toState);

    if (appLabel) {
      return allChanges.filter((c) => c.appLabel === appLabel);
    }
    return allChanges;
  }

  // ===========================================================================
  // Command Execution
  // ===========================================================================

  async handle(options: CommandOptions): Promise<CommandResult> {
    const appLabel = options.args.app as string | undefined;
    const customName = options.args.name as string | undefined;
    const isEmpty = options.args.empty as boolean;
    const checkOnly = options.args.check as boolean;
    const dryRun = options.args["dry-run"] as boolean;
    const migrationsDir = options.args["migrations-dir"] as string | undefined;

    try {
      // Validate app label for creating migrations
      if (!appLabel && !checkOnly) {
        return failure("Please provide an app label: makemigrations <app>");
      }

      // Get existing migrations to determine next number
      const existingMigrations = await this._findExistingMigrations(
        appLabel ?? "",
        migrationsDir,
      );

      // Run StateComparator change detection (skipped only for --empty)
      const detectedChanges = isEmpty
        ? []
        : await this.detectChanges({ appLabel, migrationsDir });

      if (checkOnly) {
        if (detectedChanges.length > 0) {
          this.stdout.log("Unmigrated changes detected:");
          for (const change of detectedChanges) {
            this.stdout.log(`  - ${formatChange(change)}`);
          }
          return failure("Unmigrated changes detected.");
        }
        this.stdout.log("No changes detected.");
        return success();
      }

      // When not creating an --empty migration and no explicit --name is given,
      // exit cleanly if StateComparator found zero changes (matching Django).
      if (!isEmpty && detectedChanges.length === 0 && !customName) {
        this.stdout.log("No changes detected.");
        return success();
      }

      // Generate migration number and descriptive name
      const nextNum = this._getNextMigrationNumber(existingMigrations);
      const migrationName = customName ??
        (isEmpty
          ? "auto"
          : this._inferMigrationName(detectedChanges, existingMigrations));
      const fullName = `${nextNum}_${migrationName}`;

      // Generate migration content with detected changes wired into template
      const content = this._generateMigrationTemplate(
        appLabel!,
        fullName,
        existingMigrations,
        isEmpty,
        detectedChanges,
      );

      // Output or write
      if (dryRun) {
        this.stdout.log(`\nWould create migration: ${fullName}.ts\n`);
        this.stdout.log("```typescript");
        this.stdout.log(content);
        this.stdout.log("```");
        return success();
      }

      // Determine output path
      const outputPath = await this._getMigrationPath(
        appLabel!,
        fullName,
        migrationsDir,
      );

      // Ensure directory exists
      await this._ensureDirectory(outputPath);

      // Write file
      await Deno.writeTextFile(outputPath, content);

      this.success(`Created migration: ${outputPath}`);
      return success();
    } catch (error) {
      this.error(
        error instanceof Error ? error.message : String(error),
      );
      return failure();
    }
  }

  // ===========================================================================
  // Helper Methods
  // ===========================================================================

  private async _discoverModels(
    baseDir: string,
    appLabel?: string,
  ): Promise<Map<string, Array<new () => Model>>> {
    const modelsMap = new Map<string, Array<new () => Model>>();

    const loadModelsFile = async (
      filePath: string,
      label: string,
    ): Promise<boolean> => {
      try {
        const realPath = Deno.realPathSync(filePath).replace(/\\/g, "/");
        const fileUrl = realPath.startsWith("/")
          ? `file://${realPath}`
          : `file:///${realPath}`;
        const mod = await import(fileUrl);
        const found: Array<new () => Model> = [];
        for (const exported of Object.values(mod)) {
          if (
            typeof exported === "function" &&
            exported.prototype instanceof Model &&
            !isAbstractModel(exported)
          ) {
            found.push(exported as new () => Model);
          }
        }
        if (found.length > 0) {
          const existing = modelsMap.get(label) ?? [];
          modelsMap.set(label, [...existing, ...found]);
          return true;
        }
      } catch {
        // File does not exist or failed to load
      }
      return false;
    };

    if (appLabel) {
      const candidates = [
        `${baseDir}/${appLabel}/models.ts`,
        `${baseDir}/${appLabel}/models/mod.ts`,
        `${baseDir}/apps/${appLabel}/models.ts`,
        `${baseDir}/apps/${appLabel}/models/mod.ts`,
      ];
      for (const candidate of candidates) {
        if (await loadModelsFile(candidate, appLabel)) {
          break;
        }
      }
    } else {
      // Scan subdirectories for `<app>/models.ts` or `<app>/models/mod.ts`
      const scanDirs = [baseDir, `${baseDir}/apps`];
      for (const dir of scanDirs) {
        try {
          for await (const entry of Deno.readDir(dir)) {
            if (!entry.isDirectory || entry.name.startsWith(".")) continue;
            if (
              !(await loadModelsFile(
                `${dir}/${entry.name}/models.ts`,
                entry.name,
              ))
            ) {
              await loadModelsFile(
                `${dir}/${entry.name}/models/mod.ts`,
                entry.name,
              );
            }
          }
        } catch {
          // Directory does not exist
        }
      }
    }

    // Fallback to globally registered models when no models file was discovered
    // and an appLabel was explicitly provided
    if (modelsMap.size === 0 && appLabel) {
      const registered: Array<new () => Model> = [];
      for (const modelClass of ModelRegistry.instance.getAll().values()) {
        if (
          typeof modelClass === "function" &&
          modelClass.prototype instanceof Model &&
          !isAbstractModel(modelClass)
        ) {
          registered.push(modelClass as new () => Model);
        }
      }
      if (registered.length > 0) {
        modelsMap.set(appLabel, registered);
      }
    }

    return modelsMap;
  }

  private _inferMigrationName(
    changes: Change[],
    existingMigrations: string[],
  ): string {
    if (existingMigrations.length === 0) {
      return "initial";
    }
    if (changes.length === 1) {
      const c = changes[0];
      switch (c.type) {
        case "create_model":
          return `create_${c.modelName.toLowerCase()}`;
        case "delete_model":
          return `delete_${c.modelName.toLowerCase()}`;
        case "add_field":
          return `add_${c.fieldName.toLowerCase()}`;
        case "remove_field":
          return `remove_${c.fieldName.toLowerCase()}`;
        case "alter_field":
          return `alter_${c.fieldName.toLowerCase()}`;
        case "rename_field":
          return `rename_${c.oldFieldName.toLowerCase()}_to_${c.newFieldName.toLowerCase()}`;
        case "rename_model":
          return `rename_${c.oldModelName.toLowerCase()}_to_${c.newModelName.toLowerCase()}`;
        case "add_index":
          return `add_index_${c.modelName.toLowerCase()}`;
        case "remove_index":
          return `remove_index_${c.modelName.toLowerCase()}`;
        case "alter_unique_together":
          return `alter_${c.modelName.toLowerCase()}_unique_together`;
      }
    }
    return "auto";
  }

  private async _findExistingMigrations(
    appLabel: string,
    migrationsDir?: string,
  ): Promise<string[]> {
    const baseDir = migrationsDir ?? Deno.cwd();
    const migrationPaths = [
      `${baseDir}/${appLabel}/migrations`,
      `${baseDir}/migrations/${appLabel}`,
      `${baseDir}/migrations`,
    ];

    const migrations: string[] = [];

    for (const dir of migrationPaths) {
      try {
        for await (const entry of Deno.readDir(dir)) {
          if (
            entry.isFile && entry.name.endsWith(".ts") &&
            !entry.name.startsWith("_")
          ) {
            migrations.push(entry.name.replace(".ts", ""));
          }
        }
        break; // Found migrations directory
      } catch {
        // Directory doesn't exist, try next
      }
    }

    return migrations.sort();
  }

  private _getNextMigrationNumber(existingMigrations: string[]): string {
    if (existingMigrations.length === 0) {
      return "0001";
    }

    // Extract numbers from existing migrations
    const numbers = existingMigrations
      .map((name) => {
        const match = name.match(/^(\d+)/);
        return match ? parseInt(match[1], 10) : 0;
      })
      .filter((n) => !isNaN(n));

    const maxNum = Math.max(...numbers, 0);
    return String(maxNum + 1).padStart(4, "0");
  }

  private _generateMigrationTemplate(
    appLabel: string,
    migrationName: string,
    existingMigrations: string[],
    isEmpty: boolean,
    detectedChanges: Change[] = [],
  ): string {
    const className = `Migration${migrationName.replace(/_/g, "")}`;
    const lastMigration = existingMigrations[existingMigrations.length - 1];
    const dependency = lastMigration ? `"${lastMigration}"` : "";

    // Format detected changes as comments
    let changesComment = "";
    if (!isEmpty && detectedChanges.length > 0) {
      changesComment = `
  // =========================================================================
  // Detected changes (implement these operations):
  // =========================================================================
  //
${detectedChanges.map((c) => `  // ${formatChange(c)}`).join("\n")}
  //
   // For forwards():
  // - Add new models with: await schema.createModel(ModelClass)
  // - Add fields with: await schema.addField(Model, "fieldName", new FieldType())
  // - Alter fields with: await schema.alterField(Model, "fieldName", new FieldType())
  // - Create indexes with: await schema.createIndex(Model, ["field1", "field2"])
  // - Remove models with: await schema.deprecateModel("table_name")
  // - Remove fields with: await schema.deprecateField(Model, "fieldName")
  //
  // backwards() is auto-generated from the forwards() operation log:
  // - createModel  → deprecateModel  |  deprecateModel  → restoreModel
  // - addField     → deprecateField  |  deprecateField  → restoreField
  // - alterField   → restore previous field definition
  // - createIndex  → dropIndex
  // Override backwards() only if forwards() uses schema.executeSQL().
  //
  // See: https://alexi.dev/docs/migrations
\`;
    } else if (!isEmpty) {
      changesComment = \`
  // TODO: Implement this migration
  //
   // For forwards():
  // - Add new models with: await schema.createModel(ModelClass)
  // - Add fields with: await schema.addField(Model, "fieldName", new FieldType())
  // - Alter fields with: await schema.alterField(Model, "fieldName", new FieldType())
  // - Create indexes with: await schema.createIndex(Model, ["field1", "field2"])
  // - Remove models with: await schema.deprecateModel("table_name")
  // - Remove fields with: await schema.deprecateField(Model, "fieldName")
  //
  // backwards() is auto-generated from the forwards() operation log:
  // - createModel  → deprecateModel  |  deprecateModel  → restoreModel
  // - addField     → deprecateField  |  deprecateField  → restoreField
  // - alterField   → restore previous field definition
  // - createIndex  → dropIndex
  // Override backwards() only if forwards() uses schema.executeSQL().
  //
  // See: https://alexi.dev/docs/migrations
`;
    }

    // Generate forwards() implementation hints based on changes
    const forwardsHints = this._generateForwardsHints(detectedChanges);

    return `/**
 * Migration: ${migrationName}
 *
 * App: ${appLabel}
 * Created: ${new Date().toISOString()}
 */

import { Migration } from "@alexi/core/db/migrations";
import type { MigrationSchemaEditor } from "@alexi/core/db/migrations";
// import { Model, AutoField, CharField, ... } from "@alexi/core/db";

// ============================================================================
// Snapshot Models (frozen at this migration's point in time)
// ============================================================================

// Define your models here as they should exist AFTER this migration runs.
// These are "snapshot" models - they won't change when you modify the actual
// model classes later.
//
// Example:
// class UserModel extends Model {
//   static meta = { dbTable: "users" };
//   id = new AutoField({ primaryKey: true });
//   email = new CharField({ maxLength: 255 });
// }

// ============================================================================
// Migration
// ============================================================================

export default class ${className} extends Migration {
  name = "${migrationName}";
  dependencies = [${dependency}];
${changesComment}
  async forwards(schema: MigrationSchemaEditor): Promise<void> {
${forwardsHints}
  }

  // backwards() is auto-generated from the forwards() operation log.
  // Override this method only if forwards() calls schema.executeSQL().
}
`;
  }

  /**
   * Generate forwards() implementation hints based on detected changes
   */
  private _generateForwardsHints(changes: Change[]): string {
    if (changes.length === 0) {
      return '    // Implement forward migration here\n    throw new Error("Migration not implemented");';
    }

    const lines: string[] = [];

    for (const change of changes) {
      switch (change.type) {
        case "create_model":
          lines.push(
            `    // await schema.createModel(${change.modelName}Model);`,
          );
          break;
        case "delete_model":
          lines.push(
            `    // await schema.deprecateModel(${change.modelName}Model);`,
          );
          break;
        case "add_field":
          lines.push(
            `    // await schema.addField(${change.modelName}Model, "${change.fieldName}", new ${change.field.type}(${
              JSON.stringify(change.field.options)
            }));`,
          );
          break;
        case "remove_field":
          lines.push(
            `    // await schema.deprecateField(${change.modelName}Model, "${change.fieldName}");`,
          );
          break;
        case "alter_field":
          lines.push(
            `    // await schema.alterField(${change.modelName}Model, "${change.fieldName}", new ${change.newField.type}(${
              JSON.stringify(change.newField.options)
            }));`,
          );
          break;
        case "rename_field":
          lines.push(
            `    // await schema.renameField(${change.modelName}Model, "${change.oldFieldName}", "${change.newFieldName}");`,
          );
          break;
        case "rename_model":
          lines.push(
            `    // await schema.renameModel(${change.oldModelName}Model, "${change.newModelName}");`,
          );
          break;
        case "add_index":
          lines.push(
            `    // await schema.addIndex(${change.modelName}Model, ${
              JSON.stringify(change.fields)
            }${change.unique ? ", { unique: true }" : ""});`,
          );
          break;
        case "remove_index":
          lines.push(
            `    // await schema.removeIndex(${change.modelName}Model, ${
              JSON.stringify(change.fields)
            });`,
          );
          break;
      }
    }

    if (lines.length > 0) {
      lines.push("");
      lines.push(
        '    throw new Error("Migration not implemented - uncomment and verify the operations above");',
      );
    }

    return lines.join("\n");
  }

  /**
   * Generate backwards() implementation hints based on detected changes
   */
  private _generateBackwardsHints(changes: Change[]): string {
    if (changes.length === 0) {
      return '    // Implement backward migration here (undo forwards)\n    throw new Error("Migration backwards not implemented");';
    }

    const lines: string[] = [];

    // Reverse the order for backwards
    const reversedChanges = [...changes].reverse();

    for (const change of reversedChanges) {
      switch (change.type) {
        case "create_model":
          lines.push(
            `    // await schema.deprecateModel(${change.modelName}Model);`,
          );
          break;
        case "delete_model":
          lines.push(
            `    // await schema.restoreModel("${change.modelName.toLowerCase()}");`,
          );
          break;
        case "add_field":
          lines.push(
            `    // await schema.deprecateField(${change.modelName}Model, "${change.fieldName}");`,
          );
          break;
        case "remove_field":
          lines.push(
            `    // await schema.restoreField(${change.modelName}Model, "${change.fieldName}");`,
          );
          break;
        case "alter_field":
          lines.push(
            `    // await schema.alterField(${change.modelName}Model, "${change.fieldName}", new ${change.oldField.type}(${
              JSON.stringify(change.oldField.options)
            }));`,
          );
          break;
        case "rename_field":
          lines.push(
            `    // await schema.renameField(${change.modelName}Model, "${change.newFieldName}", "${change.oldFieldName}");`,
          );
          break;
        case "rename_model":
          lines.push(
            `    // await schema.renameModel(${change.newModelName}Model, "${change.oldModelName}");`,
          );
          break;
        case "add_index":
          lines.push(
            `    // await schema.removeIndex(${change.modelName}Model, ${
              JSON.stringify(change.fields)
            });`,
          );
          break;
        case "remove_index":
          lines.push(
            `    // await schema.addIndex(${change.modelName}Model, ${
              JSON.stringify(change.fields)
            });`,
          );
          break;
      }
    }

    if (lines.length > 0) {
      lines.push("");
      lines.push(
        '    throw new Error("Migration backwards not implemented - uncomment and verify the operations above");',
      );
    }

    return lines.join("\n");
  }

  private async _getMigrationPath(
    appLabel: string,
    migrationName: string,
    migrationsDir?: string,
  ): Promise<string> {
    const baseDir = migrationsDir ?? Deno.cwd();

    // Try common directory structures
    const possibleDirs = [
      `${baseDir}/${appLabel}/migrations`,
      `${baseDir}/migrations/${appLabel}`,
      `${baseDir}/apps/${appLabel}/migrations`,
    ];

    // Check which one exists
    for (const dir of possibleDirs) {
      try {
        const stat = await Deno.stat(dir);
        if (stat.isDirectory) {
          return `${dir}/${migrationName}.ts`;
        }
      } catch {
        // Directory doesn't exist
      }
    }

    // Default: create in first location
    return `${possibleDirs[0]}/${migrationName}.ts`;
  }

  private async _ensureDirectory(filePath: string): Promise<void> {
    const dir = filePath.substring(0, filePath.lastIndexOf("/"));
    try {
      await Deno.mkdir(dir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) {
        throw error;
      }
    }
  }
}
