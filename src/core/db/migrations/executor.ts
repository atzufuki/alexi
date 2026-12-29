/**
 * Migration Executor
 *
 * Executes migrations forward and backward, handling dependencies
 * and recording applied migrations.
 *
 * @module
 */

import {
  DataMigration,
  type Migration,
  type MigrationOptions,
} from "./migration.ts";
import type { LoadedMigration, MigrationLoader } from "./loader.ts";
import {
  type IBackendSchemaEditor,
  MigrationSchemaEditor,
} from "./schema_editor.ts";
import type { DatabaseBackend } from "../backends/backend.ts";
import type {
  IDeprecationRecorder,
  IMigrationRecorder,
} from "./recorders/interfaces.ts";
import {
  createDeprecationRecorder,
  createMigrationRecorder,
} from "./recorders/factory.ts";

// ============================================================================
// Types
// ============================================================================

/**
 * Result of a migration execution
 */
export interface MigrationResult {
  /** The migration that was executed */
  migration: Migration;
  /** Whether it was applied (forward) or unapplied (backward) */
  direction: "forward" | "backward";
  /** Whether execution succeeded */
  success: boolean;
  /** Error message if failed */
  error?: string;
  /** Time taken in milliseconds */
  duration: number;
}

/**
 * Execution plan showing what will be done
 */
export interface ExecutionPlan {
  /** Migrations to apply (forward) */
  toApply: LoadedMigration[];
  /** Migrations to unapply (backward) */
  toUnapply: LoadedMigration[];
  /** Total operations count */
  totalOperations: number;
}

/**
 * Factory function to create a backend schema editor
 */
export type SchemaEditorFactory = (
  backend: DatabaseBackend,
  migrationName: string,
  options?: { dryRun?: boolean; verbosity?: number },
) => IBackendSchemaEditor;

// ============================================================================
// Migration Executor
// ============================================================================

/**
 * Migration Executor
 *
 * Runs migrations forward and backward, handling dependencies and tracking.
 *
 * @example
 * ```ts
 * const loader = new MigrationLoader();
 * await loader.loadFromDirectory("./project");
 *
 * const executor = new MigrationExecutor(backend, loader);
 *
 * // Apply all pending migrations
 * await executor.migrate();
 *
 * // Roll back to a specific migration
 * await executor.migrate({ to: "users.0002_add_email" });
 *
 * // Roll back all migrations
 * await executor.migrate({ to: "zero" });
 *
 * // Show what would be done
 * const plan = await executor.plan();
 * ```
 */
export class MigrationExecutor {
  private _backend: DatabaseBackend;
  private _loader: MigrationLoader;
  private _recorder: IMigrationRecorder;
  private _deprecationRecorder: IDeprecationRecorder;
  private _schemaEditorFactory: SchemaEditorFactory | null = null;

  constructor(backend: DatabaseBackend, loader: MigrationLoader) {
    this._backend = backend;
    this._loader = loader;
    this._recorder = createMigrationRecorder(backend);
    this._deprecationRecorder = createDeprecationRecorder(backend);
  }

  /**
   * Set a custom schema editor factory
   *
   * @param factory - Factory function to create schema editors
   */
  setSchemaEditorFactory(factory: SchemaEditorFactory): void {
    this._schemaEditorFactory = factory;
  }

  /**
   * Override the migration recorder (useful for testing)
   *
   * @param recorder - Custom recorder implementation
   */
  setRecorder(recorder: IMigrationRecorder): void {
    this._recorder = recorder;
  }

  // ==========================================================================
  // Planning
  // ==========================================================================

  /**
   * Plan what migrations need to be applied/unapplied, respecting cross-app
   * dependency graphs in both forward and backward directions.
   *
   * - Forward (`plan()` / `plan({ appLabel })` / `plan({ to })`): includes
   *   all transitive unapplied dependencies across all apps in topological order.
   * - Backward (`to: "zero"` or rolling back to an already-applied target):
   *   includes all transitive applied dependents across all apps in reverse
   *   topological order.
   *
   * @param options - Planning options
   */
  async plan(options?: {
    to?: string;
    appLabel?: string;
  }): Promise<ExecutionPlan> {
    const appliedMigrations = await this._recorder.getAppliedMigrations();
    const appliedSet = new Set(appliedMigrations.map((m) => m.name));

    const allMigrations = this._loader.getOrderedMigrations();

    // Helper: collect a migration and all its transitive dependencies
    const collectDependencies = (
      seeds: LoadedMigration[],
    ): Set<string> => {
      const result = new Set<string>();
      const queue = seeds.map((m) => m.migration.getFullName());
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (result.has(current)) continue;
        result.add(current);
        for (const dep of this._loader.getDependencies(current)) {
          const depName = dep.migration.getFullName();
          if (!result.has(depName)) {
            queue.push(depName);
          }
        }
      }
      return result;
    };

    // Helper: collect a set of migrations and all their transitive dependents
    const collectDependents = (
      seeds: LoadedMigration[],
    ): Set<string> => {
      const result = new Set<string>();
      const queue = seeds.map((m) => m.migration.getFullName());
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (result.has(current)) continue;
        result.add(current);
        for (const dep of this._loader.getDependents(current)) {
          const depName = dep.migration.getFullName();
          if (!result.has(depName)) {
            queue.push(depName);
          }
        }
      }
      return result;
    };

    // Case 1: Roll back to "zero" (all apps, or a specific app + its cross-app dependents)
    if (options?.to === "zero") {
      let toUnapplySet: Set<string>;
      if (options.appLabel) {
        const appApplied = allMigrations.filter(
          (m) =>
            m.appLabel === options.appLabel &&
            appliedSet.has(m.migration.getFullName()),
        );
        toUnapplySet = collectDependents(appApplied);
      } else {
        toUnapplySet = new Set(
          allMigrations
            .map((m) => m.migration.getFullName())
            .filter((name) => appliedSet.has(name)),
        );
      }

      const toUnapply = allMigrations
        .filter((m) => {
          const fn = m.migration.getFullName();
          return toUnapplySet.has(fn) && appliedSet.has(fn);
        })
        .reverse();

      return {
        toApply: [],
        toUnapply,
        totalOperations: toUnapply.length,
      };
    }

    // Case 2: Migrate to a specific target migration
    if (options?.to) {
      const candidates = options.appLabel
        ? allMigrations.filter((m) => m.appLabel === options.appLabel)
        : allMigrations;

      const target = candidates.find(
        (m) =>
          m.migration.getFullName() === options.to ||
          m.migration.name === options.to,
      );

      if (!target) {
        throw new Error(`Migration '${options.to}' not found`);
      }

      const targetApp = options.appLabel ?? target.appLabel;

      // Forward closure: target + all its transitive dependencies across apps
      const neededForward = collectDependencies([target]);
      const toApply = allMigrations.filter((m) => {
        const fn = m.migration.getFullName();
        return neededForward.has(fn) && !appliedSet.has(fn);
      });

      // Backward closure: any applied migration in targetApp that is NOT in
      // target's forward closure (i.e. comes after target in that app), PLUS
      // any transitive applied dependents across all apps.
      const appPostTargetApplied = allMigrations.filter((m) => {
        const fn = m.migration.getFullName();
        return (
          m.appLabel === targetApp &&
          !neededForward.has(fn) &&
          appliedSet.has(fn)
        );
      });

      const unapplyClosure = collectDependents(appPostTargetApplied);
      const toUnapply = allMigrations
        .filter((m) => {
          const fn = m.migration.getFullName();
          return unapplyClosure.has(fn) && appliedSet.has(fn);
        })
        .reverse();

      return {
        toApply,
        toUnapply,
        totalOperations: toApply.length + toUnapply.length,
      };
    }

    // Case 3: Apply all pending migrations for a specific app (including cross-app dependencies)
    if (options?.appLabel) {
      const appMigrations = allMigrations.filter(
        (m) => m.appLabel === options.appLabel,
      );
      const closure = collectDependencies(appMigrations);
      const toApply = allMigrations.filter((m) => {
        const fn = m.migration.getFullName();
        return closure.has(fn) && !appliedSet.has(fn);
      });

      return {
        toApply,
        toUnapply: [],
        totalOperations: toApply.length,
      };
    }

    // Case 4: Apply all pending migrations across all apps in topological order
    const toApply = allMigrations.filter(
      (m) => !appliedSet.has(m.migration.getFullName()),
    );

    return {
      toApply,
      toUnapply: [],
      totalOperations: toApply.length,
    };
  }

  // ==========================================================================
  // Execution
  // ==========================================================================

  /**
   * Execute migrations
   *
   * @param options - Execution options
   */
  async migrate(options?: {
    to?: string;
    appLabel?: string;
    dryRun?: boolean;
    verbosity?: number;
    testMode?: boolean;
  }): Promise<MigrationResult[]> {
    const results: MigrationResult[] = [];

    // Get execution plan
    const plan = await this.plan({
      to: options?.to,
      appLabel: options?.appLabel,
    });

    if (plan.totalOperations === 0) {
      if (options?.verbosity !== 0) {
        console.log("No migrations to apply.");
      }
      return results;
    }

    // First, unapply any migrations that need to be rolled back
    for (const loaded of plan.toUnapply) {
      const result = await this._unapplyMigration(loaded, {
        dryRun: options?.dryRun,
        verbosity: options?.verbosity,
      });
      results.push(result);

      if (!result.success) {
        return results; // Stop on first error
      }
    }

    // Then, apply pending migrations
    for (const loaded of plan.toApply) {
      const result = await this._applyMigration(loaded, {
        dryRun: options?.dryRun,
        verbosity: options?.verbosity,
      });
      results.push(result);

      if (!result.success) {
        return results; // Stop on first error
      }
    }

    // Test mode: verify reversibility
    if (options?.testMode) {
      const testResults = await this._testReversibility(plan.toApply, options);
      results.push(...testResults);
    }

    return results;
  }

  /**
   * Apply a single migration
   */
  private async _applyMigration(
    loaded: LoadedMigration,
    options?: MigrationOptions,
  ): Promise<MigrationResult> {
    const { migration } = loaded;
    const fullName = migration.getFullName();
    const startTime = Date.now();

    // Warn if migration explicitly declares it cannot be reversed (DataMigration)
    if (!migration.canReverse() && options?.verbosity !== 0) {
      console.warn(
        `Warning: Migration ${fullName} is a DataMigration and cannot be reversed`,
      );
    }

    if (options?.verbosity !== 0) {
      console.log(`Applying ${fullName}...`);
    }

    try {
      // Create schema editor
      const schemaEditor = this._createSchemaEditor(
        migration.name,
        options,
      );

      // Run forwards (inside a transaction when supported and migration.atomic !== false)
      if (!options?.dryRun) {
        const useTx = migration.atomic !== false &&
          this._backend.supportsTransactionalDDL;

        const runWork = async (): Promise<void> => {
          await migration.forwards(schemaEditor);

          // Verify any deferred/suspended constraints (e.g. SQLite FK check)
          // before committing or recording the migration as applied.
          await schemaEditor.checkConstraints();

          // Record deprecations
          const deprecations = schemaEditor.getDeprecations();
          if (deprecations.length > 0) {
            await this._deprecationRecorder.recordMany(deprecations);
          }

          // Record the migration
          await this._recorder.recordApplied(fullName, loaded.appLabel);
        };

        const suspendConstraints = !(migration instanceof DataMigration);
        if (suspendConstraints) {
          await schemaEditor.beginMigration();
        }
        let succeeded = false;
        try {
          if (useTx) {
            // Ensure tracking tables exist outside the migration transaction so
            // a rollback does not drop the tracking table itself.
            await this._recorder.ensureTable();
            await this._deprecationRecorder.ensureTable();
            await this._backend.atomic(runWork);
          } else {
            await runWork();
          }
          succeeded = true;
        } finally {
          if (suspendConstraints) {
            await schemaEditor.endMigration(succeeded);
          }
        }
      }

      const duration = Date.now() - startTime;

      if (options?.verbosity !== 0) {
        console.log(`  Applied ${fullName} (${duration}ms)`);
      }

      return {
        migration,
        direction: "forward",
        success: true,
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);

      console.error(`  Failed to apply ${fullName}: ${errorMessage}`);

      return {
        migration,
        direction: "forward",
        success: false,
        error: errorMessage,
        duration,
      };
    }
  }

  /**
   * Unapply (roll back) a single migration
   */
  private async _unapplyMigration(
    loaded: LoadedMigration,
    options?: MigrationOptions,
  ): Promise<MigrationResult> {
    const { migration } = loaded;
    const fullName = migration.getFullName();
    const startTime = Date.now();

    // Error if migration cannot be reversed (DataMigration without override)
    if (!migration.canReverse()) {
      const errorMessage =
        `Cannot rollback ${fullName}: migration has no backwards() method`;
      console.error(errorMessage);

      return {
        migration,
        direction: "backward",
        success: false,
        error: errorMessage,
        duration: Date.now() - startTime,
      };
    }

    if (options?.verbosity !== 0) {
      console.log(`Unapplying ${fullName}...`);
    }

    try {
      // Create schema editor for actual execution
      const schemaEditor = this._createSchemaEditor(
        migration.name,
        options,
      );

      if (!options?.dryRun) {
        const useTx = migration.atomic !== false &&
          this._backend.supportsTransactionalDDL;

        const runWork = async (): Promise<void> => {
          if (migration.backwards) {
            // Explicit backwards() — use it directly
            await migration.backwards(schemaEditor);
          } else {
            // Auto-reversal: record the forwards() operation log without
            // executing SQL, then replay in reverse using autoReverse()
            const recordingEditor = this._createSchemaEditor(migration.name, {
              ...options,
              recordOnly: true,
              verbosity: 0,
            });
            await migration.forwards(recordingEditor);
            const log = recordingEditor.getOperationLog();

            if (recordingEditor.hasRawSQL()) {
              throw new Error(
                `Cannot auto-reverse ${fullName}: forwards() contains executeSQL() calls. ` +
                  `Override backwards() manually or use DataMigration.`,
              );
            }

            await schemaEditor.autoReverse(log);
          }

          // Verify any deferred/suspended constraints (e.g. SQLite FK check)
          // before committing or recording the migration as unapplied.
          await schemaEditor.checkConstraints();

          // Record deprecations produced by backwards() / autoReverse()
          const deprecations = schemaEditor.getDeprecations();
          if (deprecations.length > 0) {
            await this._deprecationRecorder.recordMany(deprecations);
          }

          // Remove the migration record
          await this._recorder.recordUnapplied(fullName);
        };

        const suspendConstraints = !(migration instanceof DataMigration);
        if (suspendConstraints) {
          await schemaEditor.beginMigration();
        }
        let succeeded = false;
        try {
          if (useTx) {
            await this._recorder.ensureTable();
            await this._deprecationRecorder.ensureTable();
            await this._backend.atomic(runWork);
          } else {
            await runWork();
          }
          succeeded = true;
        } finally {
          if (suspendConstraints) {
            await schemaEditor.endMigration(succeeded);
          }
        }
      }

      const duration = Date.now() - startTime;

      if (options?.verbosity !== 0) {
        console.log(`  Unapplied ${fullName} (${duration}ms)`);
      }

      return {
        migration,
        direction: "backward",
        success: true,
        duration,
      };
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error
        ? error.message
        : String(error);

      console.error(`  Failed to unapply ${fullName}: ${errorMessage}`);

      return {
        migration,
        direction: "backward",
        success: false,
        error: errorMessage,
        duration,
      };
    }
  }

  /**
   * Test reversibility by running forward -> backward -> forward
   *
   * Only migrations that were actually rolled back in the backward pass are
   * re-applied in the forward pass. Non-reversible migrations (DataMigration
   * subclasses without a custom `backwards()`) are skipped in both passes to
   * avoid double-applying them.
   */
  private async _testReversibility(
    migrations: LoadedMigration[],
    options?: MigrationOptions,
  ): Promise<MigrationResult[]> {
    const results: MigrationResult[] = [];

    console.log("\nTesting reversibility...");

    // Track which migrations were actually rolled back so the forward re-apply
    // pass only re-applies those — not ones that were skipped.
    const rolledBack: LoadedMigration[] = [];

    // Roll back in reverse order
    for (const loaded of [...migrations].reverse()) {
      if (!loaded.migration.canReverse()) {
        console.warn(
          `  Skipping ${loaded.migration.getFullName()} (no backwards() method)`,
        );
        continue;
      }

      const result = await this._unapplyMigration(loaded, {
        ...options,
        verbosity: 2,
      });
      results.push(result);

      if (!result.success) {
        console.error("  Reversibility test failed!");
        return results;
      }

      // Prepend so the list stays in forward (dependency) order.
      rolledBack.unshift(loaded);
    }

    // Re-apply only the migrations that were actually rolled back.
    for (const loaded of rolledBack) {
      const result = await this._applyMigration(loaded, {
        ...options,
        verbosity: 2,
      });
      results.push(result);

      if (!result.success) {
        console.error("  Reversibility test failed on re-apply!");
        return results;
      }
    }

    console.log("  Reversibility test passed!");
    return results;
  }

  /**
   * Resolve the unified backend schema editor for migrations and cleanup.
   */
  private _getBackendSchemaEditor(
    migrationName: string,
    options?: MigrationOptions & { recordOnly?: boolean },
  ): IBackendSchemaEditor {
    if (this._schemaEditorFactory) {
      return this._schemaEditorFactory(
        this._backend,
        migrationName,
        options,
      );
    }

    const b = this._backend as unknown as {
      getMigrationSchemaEditor?: (
        opts?: { dryRun?: boolean },
      ) => IBackendSchemaEditor;
    };
    if (typeof b.getMigrationSchemaEditor === "function") {
      return b.getMigrationSchemaEditor({ dryRun: options?.dryRun });
    }
    return this._backend
      .getSchemaEditor() as unknown as IBackendSchemaEditor;
  }

  /**
   * Create a schema editor for a migration
   */
  private _createSchemaEditor(
    migrationName: string,
    options?: MigrationOptions & { recordOnly?: boolean },
  ): MigrationSchemaEditor {
    const backendEditor = this._getBackendSchemaEditor(migrationName, options);

    return new MigrationSchemaEditor(
      this._backend,
      backendEditor,
      migrationName,
      options,
    );
  }

  // ==========================================================================
  // Cleanup Operations
  // ==========================================================================

  /**
   * Clean up deprecated items older than a certain age.
   *
   * Permanently deletes deprecated tables and columns using the backend's
   * unified schema editor (works identically across SQLite, PostgreSQL, and
   * DenoKV without dialect-specific raw SQL).
   *
   * @param options - Cleanup options
   */
  async cleanup(options?: {
    minAgeDays?: number;
    dryRun?: boolean;
    verbosity?: number;
  }): Promise<void> {
    const minAgeDays = options?.minAgeDays ?? 30;
    const dryRun = options?.dryRun ?? false;
    const silent = options?.verbosity === 0;

    const pending = await this._deprecationRecorder.getPendingCleanup(
      minAgeDays,
    );

    if (pending.length === 0) {
      if (!silent) {
        console.log("No deprecations ready for cleanup.");
      }
      return;
    }

    if (!silent) {
      console.log(`Found ${pending.length} deprecations ready for cleanup:`);
    }

    const backendEditor = this._getBackendSchemaEditor("cleanup", { dryRun });

    for (const dep of pending) {
      const ageInDays = Math.floor(
        (Date.now() - dep.deprecatedAt.getTime()) / (1000 * 60 * 60 * 24),
      );

      if (!silent) {
        console.log(
          `  ${dep.type}: ${dep.deprecatedName} (${ageInDays} days old)`,
        );
      }

      if (!dryRun) {
        if (dep.type === "model") {
          if (await backendEditor.tableExists(dep.deprecatedName)) {
            await backendEditor.dropTable(dep.deprecatedName);
          }
        } else {
          if (
            await backendEditor.columnExists(dep.tableName, dep.deprecatedName)
          ) {
            await backendEditor.dropColumn(dep.tableName, dep.deprecatedName);
          }
        }

        // Mark as cleaned up
        await this._deprecationRecorder.markCleanedUp(dep.deprecatedName);

        if (!silent) {
          console.log(`    Cleaned up ${dep.deprecatedName}`);
        }
      }
    }

    if (dryRun && !silent) {
      console.log("\n(Dry run - no changes made)");
    }
  }

  // ==========================================================================
  // Utility Methods
  // ==========================================================================

  /**
   * Get the migration recorder
   */
  getRecorder(): IMigrationRecorder {
    return this._recorder;
  }

  /**
   * Get the deprecation recorder
   */
  getDeprecationRecorder(): IDeprecationRecorder {
    return this._deprecationRecorder;
  }
}
