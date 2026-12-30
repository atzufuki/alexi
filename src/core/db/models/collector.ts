/**
 * ORM Deletion Collector & `OnDelete` Enforcement
 *
 * Mirrors Django's `django.db.models.deletion.Collector`:
 * recursively walks incoming `ForeignKey` / `OneToOneField` relationships on
 * registered models and enforces `CASCADE`, `PROTECT`, `SET_NULL`,
 * `SET_DEFAULT`, and `DO_NOTHING`, emitting `preDelete` / `postDelete` signals
 * for every deleted instance.
 *
 * @module
 */

import type { DatabaseBackend } from "../backends/backend.ts";
import { unwrapTransactionBackend } from "../transaction.ts";
import { type Model, ModelRegistry } from "./model.ts";
import { serializePrimaryKeyValue } from "../fields/composite_pk.ts";
import { ManyToManyField, OnDelete } from "../fields/relations.ts";
import { postDelete, preDelete } from "../../signals/mod.ts";

// ============================================================================
// ProtectedError
// ============================================================================

/**
 * Raised when attempting to delete a model instance that is referenced by
 * one or more objects via a `ForeignKey` with `onDelete: OnDelete.PROTECT`.
 *
 * Mirrors Django's `django.db.models.ProtectedError`.
 */
export class ProtectedError extends Error {
  /** The dependent model instances preventing deletion. */
  readonly protectedObjects: Model[];

  constructor(message: string, protectedObjects: Model[]) {
    super(message);
    this.name = "ProtectedError";
    this.protectedObjects = protectedObjects;
  }
}

// ============================================================================
// Collector
// ============================================================================

interface FieldUpdate {
  instance: Model;
  fieldName: string;
  value: unknown;
}

/**
 * Result returned by {@link Collector.delete}.
 */
export interface CollectorDeleteResult {
  /** Total number of model instances deleted (including cascades). */
  totalDeleted: number;
  /** Number of deleted instances keyed by model class name. */
  deletedByModel: Record<string, number>;
}

/**
 * Collects dependent objects for deletion and applies `OnDelete` policies
 * (`CASCADE`, `PROTECT`, `SET_NULL`, `SET_DEFAULT`, `DO_NOTHING`).
 */
export class Collector {
  private _backend: DatabaseBackend;
  private _using?: string;

  /** Map of `modelName -> Map<pkKey, Model>` for objects queued for deletion. */
  private _toDelete: Map<string, Map<string, Model>> = new Map();

  /** Ordered list of `(modelName, pkKey)` pairs with dependents appearing BEFORE parents. */
  private _deleteOrder: Array<{ modelName: string; pkKey: string }> = [];

  /** Pending `SET_NULL` / `SET_DEFAULT` field updates to run before deletion. */
  private _fieldUpdates: FieldUpdate[] = [];

  /** Dependent objects that blocked deletion due to `OnDelete.PROTECT`. */
  private _protectedObjects: Model[] = [];

  constructor(backend: DatabaseBackend, using?: string) {
    this._backend = backend;
    this._using = using;
  }

  /**
   * Collect the given model instances and recursively inspect all incoming
   * foreign-key references to enforce `OnDelete` policies.
   *
   * @throws {ProtectedError} If any referenced object has `OnDelete.PROTECT`.
   */
  async collect(instances: Model[]): Promise<void> {
    await this._collectRecursive(instances);

    // Filter out any "protected" objects that ended up being deleted themselves
    // (e.g. via another CASCADE path in the same deletion batch).
    const remainingProtected = this._protectedObjects.filter((obj) => {
      const name = obj.constructor.name;
      const pk = obj.pk;
      if (pk === null || pk === undefined) return false;
      return !this._toDelete.get(name)?.has(serializePrimaryKeyValue(pk));
    });

    if (remainingProtected.length > 0) {
      const sample = remainingProtected[0];
      throw new ProtectedError(
        `Cannot delete referenced object because it is protected by ` +
          `${remainingProtected.length} related ${sample.constructor.name} instance(s).`,
        remainingProtected,
      );
    }
  }

  private async _collectRecursive(instances: Model[]): Promise<void> {
    if (instances.length === 0) return;

    // Group new (not-yet-collected) instances by model class
    const newlyAddedByModel = new Map<
      string,
      { modelClass: new () => Model; items: Model[] }
    >();

    for (const instance of instances) {
      const pk = instance.pk;
      if (pk === null || pk === undefined) continue;

      const modelName = instance.constructor.name;
      const pkKey = serializePrimaryKeyValue(pk);

      let bucket = this._toDelete.get(modelName);
      if (!bucket) {
        bucket = new Map();
        this._toDelete.set(modelName, bucket);
      }

      if (bucket.has(pkKey)) {
        continue; // Already visited (prevents infinite cycles)
      }

      bucket.set(pkKey, instance);

      let group = newlyAddedByModel.get(modelName);
      if (!group) {
        group = {
          modelClass: instance.constructor as new () => Model,
          items: [],
        };
        newlyAddedByModel.set(modelName, group);
      }
      group.items.push(instance);
    }

    // Skip FK graph traversal on REST backends (server handles cascades)
    const isRest = this._backend.config.engine === "rest";

    for (const [modelName, { items }] of newlyAddedByModel) {
      if (!isRest) {
        const incomingFks = ModelRegistry.instance.getIncomingForeignKeys(
          modelName,
        );

        for (const fk of incomingFks) {
          if (fk.onDelete === OnDelete.DO_NOTHING) {
            continue;
          }

          const sourceModelClass = ModelRegistry.instance.get(
            fk.sourceModelName,
          ) as (new () => Model) | undefined;
          if (!sourceModelClass) continue;

          // Skip models whose table does not exist in this backend (e.g.
          // unrelated models registered in another test file)
          const sourceInstance = new sourceModelClass();
          const sourceTable = sourceInstance.getTableName();
          const exists = await this._backend.tableExists(sourceTable);
          if (!exists) continue;

          // Collect referenced key values (usually PK, or `toField`)
          const refValues: unknown[] = [];
          for (const item of items) {
            if (fk.toField && fk.toField !== "id") {
              const targetField = item.getFields()[fk.toField];
              const val = targetField ? targetField.get() : item.pk;
              if (val !== null && val !== undefined) refValues.push(val);
            } else if (item.pk !== null && item.pk !== undefined) {
              refValues.push(item.pk);
            }
          }
          if (refValues.length === 0) continue;

          // Query dependent rows in one batched query
          let rows: Record<string, unknown>[];
          try {
            rows = await this._backend.execute({
              model: sourceModelClass,
              filters: [
                {
                  field: fk.columnName,
                  lookup: "in",
                  value: refValues,
                  negated: false,
                },
              ],
              qFilters: [],
              ordering: [],
              selectFields: [],
              deferFields: [],
              selectRelated: [],
              prefetchRelated: [],
              annotations: {},
              distinctFields: [],
              limit: null,
              offset: null,
              reversed: false,
            });
          } catch {
            // If table schema differs (e.g. legacy test table), skip safely
            continue;
          }

          if (rows.length === 0) continue;

          const children: Model[] = rows.map((row) => {
            const child = new sourceModelClass();
            // deno-lint-ignore no-explicit-any
            (child as any)._backend = unwrapTransactionBackend(this._backend);
            child.fromDB(row);
            return child;
          });

          switch (fk.onDelete) {
            case OnDelete.PROTECT:
              this._protectedObjects.push(...children);
              break;

            case OnDelete.CASCADE:
              await this._collectRecursive(children);
              break;

            case OnDelete.SET_NULL:
              for (const child of children) {
                this._fieldUpdates.push({
                  instance: child,
                  fieldName: fk.fieldName,
                  value: null,
                });
              }
              break;

            case OnDelete.SET_DEFAULT: {
              const fieldObj = sourceInstance.getFields()[fk.fieldName];
              const defaultVal = fieldObj?.hasDefault()
                ? fieldObj.getDefault()
                : null;
              for (const child of children) {
                this._fieldUpdates.push({
                  instance: child,
                  fieldName: fk.fieldName,
                  value: defaultVal,
                });
              }
              break;
            }
          }
        }
      }

      // Append parent items AFTER all children have been appended so children
      // are deleted before parents (respecting SQL FK constraints).
      for (const item of items) {
        this._deleteOrder.push({
          modelName,
          pkKey: serializePrimaryKeyValue(item.pk),
        });
      }
    }
  }

  /**
   * Execute the collected updates and deletions, firing `preDelete` and
   * `postDelete` signals.
   */
  async delete(): Promise<CollectorDeleteResult> {
    const orderedInstances: Model[] = [];
    for (const { modelName, pkKey } of this._deleteOrder) {
      const inst = this._toDelete.get(modelName)?.get(pkKey);
      if (inst) {
        orderedInstances.push(inst);
      }
    }

    if (orderedInstances.length === 0) {
      return { totalDeleted: 0, deletedByModel: {} };
    }

    const executeWork = async (
      backend: DatabaseBackend,
    ): Promise<CollectorDeleteResult> => {
      // 1. Emit preDelete signals
      for (const instance of orderedInstances) {
        await preDelete.send(instance.constructor, {
          instance,
          using: this._using,
        });
      }

      // 2. Apply SET_NULL / SET_DEFAULT updates on surviving dependent objects
      for (const update of this._fieldUpdates) {
        const depName = update.instance.constructor.name;
        const depPk = update.instance.pk;
        if (
          depPk !== null &&
          depPk !== undefined &&
          this._toDelete.get(depName)?.has(serializePrimaryKeyValue(depPk))
        ) {
          // Dependent object is also being deleted; skip updating it
          continue;
        }
        const field = update.instance.getFields()[update.fieldName];
        if (field) {
          field.set(update.value as never);
          await backend.partialUpdate(update.instance, [
            update.fieldName,
          ]);
        }
      }

      // 3. Clean up auto-created M2M through table entries for deleted objects
      if (backend.config.engine !== "rest") {
        for (const instance of orderedInstances) {
          const fields = instance.getFields();
          for (const [fieldName, field] of Object.entries(fields)) {
            if (field instanceof ManyToManyField && field.autoCreated) {
              const throughInfo = field.getThroughInfo(
                instance.constructor as typeof Model,
                fieldName,
              );
              if (
                throughInfo &&
                (await backend.tableExists(throughInfo.tableName))
              ) {
                await backend.deleteMany({
                  model: throughInfo.throughModel,
                  filters: [
                    {
                      field: throughInfo.sourceColumn,
                      lookup: "exact",
                      value: instance.pk,
                      negated: false,
                    },
                  ],
                  qFilters: [],
                  ordering: [],
                  selectFields: [],
                  deferFields: [],
                  selectRelated: [],
                  prefetchRelated: [],
                  annotations: {},
                  distinctFields: [],
                  limit: null,
                  offset: null,
                  reversed: false,
                });
              }
            }
          }
        }
      }

      // 4. Delete collected instances (children before parents)
      const deletedByModel: Record<string, number> = {};
      let totalDeleted = 0;

      for (const instance of orderedInstances) {
        await backend.delete(instance);
        // deno-lint-ignore no-explicit-any
        (instance as any)._persisted = false;
        const name = instance.constructor.name;
        deletedByModel[name] = (deletedByModel[name] ?? 0) + 1;
        totalDeleted++;
      }

      // 5. Emit postDelete signals
      for (const instance of orderedInstances) {
        await postDelete.send(instance.constructor, {
          instance,
          using: this._using,
        });
      }

      return { totalDeleted, deletedByModel };
    };

    if (this._backend.supportsTransactionalDDL) {
      return await this._backend.atomic(async (tx) =>
        await executeWork(this._backend.withTransaction(tx))
      );
    }

    return await executeWork(this._backend);
  }
}
