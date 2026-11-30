/**
 * JSON Fixture Serialization & Deserialization Engine
 *
 * Implements Django-style deterministic JSON fixture serialization (`dumpdata`)
 * and transactional, FK-ordered deserialization (`loaddata`) with support for:
 * - Deterministic model ordering (FK topological order, tie-broken alphabetically)
 * - Deterministic record ordering (by primary key) and sorted field keys
 * - Natural foreign keys (`naturalKey()` / `getByNaturalKey()`)
 * - `DateField`, `DateTimeField`, `JSONField`, `BinaryField` (base64),
 *   `ForeignKey`, `OneToOneField`, and auto-created `ManyToManyField`
 * - Transactional loading inside `backend.atomic()` with self-referential FK
 *   ordering and clear contextual error messages
 *
 * @module @alexi/core/management/fixtures
 */

import type { DatabaseBackend, QueryState } from "../db/backends/backend.ts";
import {
  BinaryField,
  DateField,
  DateTimeField,
  ForeignKey,
  JSONField,
  ManyToManyField,
} from "../db/fields/mod.ts";
import type { Field } from "../db/fields/mod.ts";
import { isAbstractModel, Model } from "../db/models/mod.ts";
import type { ConcreteModelConstructor } from "./model_discovery.ts";

// =============================================================================
// Public Types
// =============================================================================

/**
 * A single serialized record in a Django-style JSON fixture.
 */
export interface FixtureRecord {
  /** Lowercase `<appLabel>.<modelName>` identifier (e.g. `"blog.postmodel"`). */
  model: string;
  /** Primary key value (omitted when `--natural-primary` is used). */
  pk?: unknown;
  /** Serialized field values keyed by model field property name. */
  fields: Record<string, unknown>;
}

/**
 * Optional interface implemented by models that support natural keys
 * (mirrors Django's `Model.natural_key()`).
 */
export interface NaturalKeyModel {
  naturalKey?(): unknown[];
  natural_key?(): unknown[];
}

/**
 * Optional interface implemented by managers (or model classes) that resolve
 * natural keys back into model instances (mirrors Django's
 * `Manager.get_by_natural_key()`).
 */
export interface NaturalKeyManager<T extends Model = Model> {
  getByNaturalKey?(...args: unknown[]): Promise<T | null> | T | null;
  get_by_natural_key?(...args: unknown[]): Promise<T | null> | T | null;
}

/**
 * Metadata describing a concrete model discovered for fixture operations.
 */
export interface ModelDescriptor {
  /** Application label (e.g. `"blog"`). */
  appLabel: string;
  /** Model class name (e.g. `"PostModel"`). */
  modelName: string;
  /** Canonical lowercase fixture label (`"<appLabel>.<modelName>"`). */
  label: string;
  /** Concrete model constructor. */
  model: ConcreteModelConstructor;
}

/**
 * Options for {@link serializeModels} and {@link dumpFixtures}.
 */
export interface DumpFixturesOptions {
  /** Map from `appLabel` to model constructors. */
  models: Map<string, Array<new () => Model>>;
  /** Connected database backend to read records from. */
  backend: DatabaseBackend;
  /** Optional `[app[.Model] ...]` target filters (dumps all when omitted/empty). */
  targets?: string[];
  /** Optional `app` or `app.Model` labels to exclude. */
  exclude?: string[];
  /** Emit natural keys for FK/O2O/M2M targets that define `naturalKey()`. */
  naturalForeign?: boolean;
  /** Omit `pk` for models that define `naturalKey()`. */
  naturalPrimary?: boolean;
  /** Restrict output to specific primary keys (only valid when dumping a single model). */
  pks?: string[];
  /** Number of spaces for JSON indentation (omitted = compact JSON). */
  indent?: number;
}

/**
 * A parsed fixture source ready for {@link loadFixtures}.
 */
export interface FixtureInput {
  /** Human-readable source label (typically the file path) used in error messages. */
  source: string;
  /** Parsed fixture records. */
  records: FixtureRecord[];
}

/**
 * Options for {@link loadFixtures}.
 */
export interface LoadFixturesOptions {
  /** Map from `appLabel` to model constructors. */
  models: Map<string, Array<new () => Model>>;
  /** Connected database backend to write records into. */
  backend: DatabaseBackend;
  /** Optional app label filter — only load records belonging to this app. */
  appLabel?: string;
  /** Optional `app` or `app.Model` labels to exclude while loading. */
  exclude?: string[];
  /** Ignore fields present in the fixture that do not exist on the target model. */
  ignoreNonexistent?: boolean;
}

/**
 * Summary returned by {@link loadFixtures}.
 */
export interface LoadFixturesResult {
  /** Total number of model objects saved across all fixtures. */
  loadedCount: number;
  /** Number of fixture inputs processed. */
  fixtureCount: number;
  /** Per-model count of loaded records keyed by canonical fixture label. */
  modelCounts: Record<string, number>;
}

// =============================================================================
// Base64 Helpers (Pure TS — zero external deps)
// =============================================================================

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// =============================================================================
// Model Descriptor & Dependency Ordering Helpers
// =============================================================================

/**
 * Build deduplicated {@link ModelDescriptor} entries from an
 * `appLabel -> Model[]` map.
 */
export function buildModelDescriptors(
  modelsMap: Map<string, Array<new () => Model>>,
): ModelDescriptor[] {
  const descriptors: ModelDescriptor[] = [];
  const seen = new Set<unknown>();

  for (const [appLabel, modelList] of modelsMap.entries()) {
    for (const modelClass of modelList) {
      if (
        typeof modelClass !== "function" ||
        !(modelClass.prototype instanceof Model) ||
        isAbstractModel(modelClass) ||
        seen.has(modelClass)
      ) {
        continue;
      }
      seen.add(modelClass);
      const concrete = modelClass as ConcreteModelConstructor;
      descriptors.push({
        appLabel,
        modelName: concrete.name,
        label: `${appLabel.toLowerCase()}.${concrete.name.toLowerCase()}`,
        model: concrete,
      });
    }
  }

  return descriptors;
}

/**
 * Sort {@link ModelDescriptor} items topologically so that models referenced by
 * `ForeignKey` / `OneToOneField` always precede the models referencing them.
 *
 * Ties are broken deterministically in lexicographical order of `label`.
 * Circular dependencies (if any) are appended deterministically at the end.
 */
export function sortModelsByDependencies(
  descriptors: ModelDescriptor[],
): ModelDescriptor[] {
  if (descriptors.length <= 1) {
    return [...descriptors];
  }

  const byConstructor = new Map<unknown, ModelDescriptor>();
  const byName = new Map<string, ModelDescriptor>();
  for (const desc of descriptors) {
    byConstructor.set(desc.model, desc);
    byName.set(desc.modelName, desc);
  }

  // Adjacency: target (referenced) -> dependents (referencing)
  const dependents = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const desc of descriptors) {
    dependents.set(desc.label, new Set());
    inDegree.set(desc.label, 0);
  }

  for (const desc of descriptors) {
    const sample = new desc.model();
    const fields = sample.getFields();

    for (const field of Object.values(fields)) {
      if (!(field instanceof ForeignKey)) continue;

      let targetDesc: ModelDescriptor | undefined;
      const relatedModel = field.getRelatedModel();
      if (relatedModel) {
        targetDesc = byConstructor.get(relatedModel) ??
          byName.get(relatedModel.name);
      } else if (typeof field.relatedModel === "string") {
        targetDesc = byName.get(field.relatedModel);
      }

      if (!targetDesc || targetDesc.label === desc.label) continue;

      const targetDeps = dependents.get(targetDesc.label)!;
      if (!targetDeps.has(desc.label)) {
        targetDeps.add(desc.label);
        inDegree.set(desc.label, (inDegree.get(desc.label) ?? 0) + 1);
      }
    }
  }

  const byLabel = new Map<string, ModelDescriptor>(
    descriptors.map((d) => [d.label, d]),
  );

  // Kahn's algorithm with deterministic alphabetical tie-breaking
  const ready: string[] = [];
  for (const [label, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(label);
  }
  ready.sort((a, b) => a.localeCompare(b));

  const ordered: ModelDescriptor[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(byLabel.get(current)!);

    const nextNodes = Array.from(dependents.get(current) ?? []);
    for (const next of nextNodes) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        ready.push(next);
        ready.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  // Append any remaining cyclic nodes deterministically
  if (ordered.length < descriptors.length) {
    const orderedLabels = new Set(ordered.map((d) => d.label));
    const remaining = descriptors
      .filter((d) => !orderedLabels.has(d.label))
      .sort((a, b) => a.label.localeCompare(b.label));
    ordered.push(...remaining);
  }

  return ordered;
}

/**
 * Filter model descriptors according to `--exclude` and positional
 * `[app[.Model] ...]` target arguments.
 */
function selectModelDescriptors(
  allDescriptors: ModelDescriptor[],
  targets?: string[],
  exclude?: string[],
): ModelDescriptor[] {
  let selected: ModelDescriptor[];

  if (targets && targets.length > 0) {
    const matched = new Map<string, ModelDescriptor>();
    for (const rawTarget of targets) {
      const target = rawTarget.trim();
      if (!target) continue;
      const lower = target.toLowerCase();

      if (lower.includes(".")) {
        const desc = allDescriptors.find((d) => d.label === lower);
        if (!desc) {
          const available = allDescriptors.map((d) => d.label).sort().join(
            ", ",
          );
          throw new Error(
            `Unknown model '${target}'.${
              available ? ` Available models: ${available}.` : ""
            }`,
          );
        }
        matched.set(desc.label, desc);
      } else {
        const appModels = allDescriptors.filter(
          (d) => d.appLabel.toLowerCase() === lower,
        );
        if (appModels.length === 0) {
          const availableApps = Array.from(
            new Set(allDescriptors.map((d) => d.appLabel)),
          ).sort().join(", ");
          throw new Error(
            `No installed app with label '${target}'.${
              availableApps ? ` Available apps: ${availableApps}.` : ""
            }`,
          );
        }
        for (const desc of appModels) {
          matched.set(desc.label, desc);
        }
      }
    }
    selected = Array.from(matched.values());
  } else {
    selected = [...allDescriptors];
  }

  if (exclude && exclude.length > 0) {
    const excludeSet = new Set(
      exclude.map((e) => e.trim().toLowerCase()).filter(Boolean),
    );
    selected = selected.filter((desc) => {
      if (excludeSet.has(desc.label)) return false;
      if (excludeSet.has(desc.appLabel.toLowerCase())) return false;
      return true;
    });
  }

  return selected;
}

// =============================================================================
// Natural Key Helpers
// =============================================================================

function getNaturalKeyFromInstance(instance: Model): unknown[] | null {
  const nk = instance as unknown as NaturalKeyModel;
  if (typeof nk.naturalKey === "function") {
    return nk.naturalKey();
  }
  if (typeof nk.natural_key === "function") {
    return nk.natural_key();
  }
  return null;
}

function modelSupportsNaturalKey(
  modelClass: ConcreteModelConstructor,
): boolean {
  const proto = modelClass.prototype as NaturalKeyModel | undefined;
  return Boolean(
    proto &&
      (typeof proto.naturalKey === "function" ||
        typeof proto.natural_key === "function"),
  );
}

async function resolveNaturalKeyForModel(
  modelClass: ConcreteModelConstructor,
  naturalKeyArgs: unknown[],
  backend: DatabaseBackend,
): Promise<Model | null> {
  // Check static `objects` manager first (Django convention), then static methods on the model class
  const clsRecord = modelClass as unknown as Record<string, unknown>;
  const manager = clsRecord.objects as NaturalKeyManager | undefined;

  if (manager && typeof manager.getByNaturalKey === "function") {
    return await manager.getByNaturalKey(...naturalKeyArgs);
  }
  if (manager && typeof manager.get_by_natural_key === "function") {
    return await manager.get_by_natural_key(...naturalKeyArgs);
  }
  if (typeof clsRecord.getByNaturalKey === "function") {
    return await (
      clsRecord.getByNaturalKey as (
        ...args: unknown[]
      ) => Promise<Model | null> | Model | null
    )(...naturalKeyArgs);
  }
  if (typeof clsRecord.get_by_natural_key === "function") {
    return await (
      clsRecord.get_by_natural_key as (
        ...args: unknown[]
      ) => Promise<Model | null> | Model | null
    )(...naturalKeyArgs);
  }

  // Fallback: scan instances on the backend and compare their naturalKey() output
  if (modelSupportsNaturalKey(modelClass)) {
    const rows = await backend.execute(createFullScanState(modelClass));
    const expectedJson = JSON.stringify(naturalKeyArgs);
    for (const row of rows) {
      const candidate = new modelClass();
      candidate.fromDB(row);
      const nk = getNaturalKeyFromInstance(candidate);
      if (nk && JSON.stringify(nk) === expectedJson) {
        return candidate;
      }
    }
    return null;
  }

  throw new Error(
    `Model '${modelClass.name}' does not define 'objects.getByNaturalKey()' or 'naturalKey()' to resolve natural key ${
      JSON.stringify(naturalKeyArgs)
    }.`,
  );
}

// =============================================================================
// Query & Sorting Helpers
// =============================================================================

function createFullScanState<T extends Model>(
  model: new () => T,
): QueryState<T> {
  return {
    model,
    filters: [],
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
  };
}

function comparePrimaryKeys(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  return String(a).localeCompare(String(b));
}

function compareSerializedItems(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  return JSON.stringify(a).localeCompare(JSON.stringify(b));
}

// =============================================================================
// Serialization (dumpdata)
// =============================================================================

/**
 * Serialize a single field value to a JSON-compatible fixture representation.
 */
async function serializeFieldValue(
  _instance: Model,
  // deno-lint-ignore no-explicit-any
  field: Field<any>,
  backend: DatabaseBackend,
  naturalForeign: boolean,
  relatedCache: Map<string, Model | null>,
): Promise<unknown> {
  if (field instanceof ForeignKey) {
    const fkId = field.id;
    if (fkId === null || fkId === undefined) return null;

    if (naturalForeign) {
      const targetModel = field.getRelatedModel() as
        | ConcreteModelConstructor
        | undefined;
      if (targetModel && modelSupportsNaturalKey(targetModel)) {
        const cacheKey = `${targetModel.name}:${String(fkId)}`;
        let targetInst = relatedCache.get(cacheKey);
        if (targetInst === undefined) {
          const row = await backend.getById(targetModel, fkId);
          if (row) {
            targetInst = new targetModel();
            targetInst.fromDB(row);
          } else {
            targetInst = null;
          }
          relatedCache.set(cacheKey, targetInst);
        }
        if (targetInst) {
          const nk = getNaturalKeyFromInstance(targetInst);
          if (nk !== null) {
            return nk;
          }
        }
      }
    }

    return fkId;
  }

  if (field instanceof ManyToManyField) {
    const relatedItems = await field.using(backend).all() as Model[];
    const values: unknown[] = [];

    for (const rel of relatedItems) {
      if (naturalForeign) {
        const nk = getNaturalKeyFromInstance(rel);
        if (nk !== null) {
          values.push(nk);
          continue;
        }
      }
      values.push(rel.pk);
    }

    values.sort(compareSerializedItems);
    return values;
  }

  const value = field.get();
  if (value === null || value === undefined) {
    return null;
  }

  if (field instanceof DateField) {
    return field.toDB(value as Date);
  }

  if (field instanceof DateTimeField) {
    return field.toDB(value as Date);
  }

  if (field instanceof JSONField) {
    return value;
  }

  if (field instanceof BinaryField) {
    return value instanceof Uint8Array ? bytesToBase64(value) : null;
  }

  return field.toDB(value as never);
}

/**
 * Serialize matching models from `options.backend` into deterministic
 * Django-style {@link FixtureRecord} objects.
 */
export async function serializeModels(
  options: DumpFixturesOptions,
): Promise<FixtureRecord[]> {
  const allDescriptors = buildModelDescriptors(options.models);
  const selected = selectModelDescriptors(
    allDescriptors,
    options.targets,
    options.exclude,
  );

  if (options.pks && options.pks.length > 0 && selected.length > 1) {
    throw new Error(
      "You can only use the --pks option with a single model.",
    );
  }

  const orderedDescriptors = sortModelsByDependencies(selected);
  const pkFilter = options.pks && options.pks.length > 0
    ? new Set(options.pks.map((p) => p.trim()))
    : null;
  const naturalForeign = options.naturalForeign === true;
  const naturalPrimary = options.naturalPrimary === true;

  const records: FixtureRecord[] = [];
  const relatedCache = new Map<string, Model | null>();

  for (const desc of orderedDescriptors) {
    const rows = await options.backend.execute(createFullScanState(desc.model));

    // Hydrate instances and sort deterministically by PK
    const instances: Model[] = rows.map((row) => {
      const inst = new desc.model();
      inst.fromDB(row);
      return inst;
    });
    instances.sort((a, b) => comparePrimaryKeys(a.pk, b.pk));

    const omitPk = naturalPrimary && modelSupportsNaturalKey(desc.model);

    for (const inst of instances) {
      const pk = inst.pk;
      if (pkFilter && !pkFilter.has(String(pk))) {
        continue;
      }

      const fields = inst.getFields();
      const sortedFieldNames = Object.keys(fields).sort((a, b) =>
        a.localeCompare(b)
      );
      const serializedFields: Record<string, unknown> = {};

      for (const fieldName of sortedFieldNames) {
        const field = fields[fieldName];
        // Primary key goes at top-level `pk`, not inside `fields`
        if (field.options.primaryKey) continue;

        // Skip M2M fields that use an explicit `through` model (the through
        // model itself is serialized as a first-class model)
        if (field instanceof ManyToManyField && field.through) {
          continue;
        }

        serializedFields[fieldName] = await serializeFieldValue(
          inst,
          field,
          options.backend,
          naturalForeign,
          relatedCache,
        );
      }

      const record: FixtureRecord = omitPk
        ? { model: desc.label, fields: serializedFields }
        : { model: desc.label, pk, fields: serializedFields };

      records.push(record);
    }
  }

  return records;
}

/**
 * Serialize matching models into a deterministic JSON fixture string.
 */
export async function dumpFixtures(
  options: DumpFixturesOptions,
): Promise<string> {
  const records = await serializeModels(options);
  return options.indent !== undefined
    ? JSON.stringify(records, null, options.indent)
    : JSON.stringify(records);
}

// =============================================================================
// Parsing & Deserialization (loaddata)
// =============================================================================

/**
 * Parse and structurally validate a raw JSON fixture string.
 *
 * @param jsonText - Raw JSON content read from a fixture file.
 * @param source - Human-readable fixture filename/identifier for error reporting.
 * @returns Validated array of {@link FixtureRecord} items.
 */
export function parseFixtureJson(
  jsonText: string,
  source = "<fixture>",
): FixtureRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `Problem installing fixture '${source}': Invalid JSON — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new Error(
      `Problem installing fixture '${source}': Fixture root must be a JSON array.`,
    );
  }

  const records: FixtureRecord[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(
        `Problem installing fixture '${source}' (entry #${
          i + 1
        }): Expected a JSON object.`,
      );
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.model !== "string" || obj.model.trim().length === 0) {
      throw new Error(
        `Problem installing fixture '${source}' (entry #${
          i + 1
        }): Missing or invalid 'model' string.`,
      );
    }
    if (
      !obj.fields ||
      typeof obj.fields !== "object" ||
      Array.isArray(obj.fields)
    ) {
      throw new Error(
        `Problem installing fixture '${source}' (entry #${
          i + 1
        }, model '${obj.model}'): Missing or invalid 'fields' object.`,
      );
    }

    records.push({
      model: obj.model,
      pk: obj.pk,
      fields: obj.fields as Record<string, unknown>,
    });
  }

  return records;
}

interface PendingEntry {
  source: string;
  entryIndex: number;
  descriptor: ModelDescriptor;
  record: FixtureRecord;
}

interface DeferredM2M {
  source: string;
  entryIndex: number;
  instance: Model;
  fieldName: string;
  field: ManyToManyField<unknown>;
  rawValues: unknown[];
}

/**
 * Order entries within a single model when the model has self-referential
 * `ForeignKey` fields so that parent records are saved before children.
 */
function sortSelfReferentialEntries(
  descriptor: ModelDescriptor,
  entries: PendingEntry[],
): PendingEntry[] {
  if (entries.length <= 1) return entries;

  const sample = new descriptor.model();
  const fields = sample.getFields();
  const selfFkFields: string[] = [];

  for (const [fieldName, field] of Object.entries(fields)) {
    if (!(field instanceof ForeignKey)) continue;
    const target = field.getRelatedModel();
    const isSelf = (target && target === descriptor.model) ||
      (target && target.name === descriptor.modelName) ||
      (typeof field.relatedModel === "string" &&
        field.relatedModel === descriptor.modelName);
    if (isSelf) {
      selfFkFields.push(fieldName);
    }
  }

  if (selfFkFields.length === 0) return entries;

  // Map PK string -> entry index within `entries`
  const pkToIdx = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const pk = entries[i].record.pk;
    if (pk !== null && pk !== undefined) {
      pkToIdx.set(String(pk), i);
    }
  }

  const dependents = new Map<number, number[]>();
  const inDegree = new Array<number>(entries.length).fill(0);

  for (let i = 0; i < entries.length; i++) {
    for (const fkField of selfFkFields) {
      const parentVal = entries[i].record.fields[fkField];
      if (
        parentVal === null ||
        parentVal === undefined ||
        Array.isArray(parentVal)
      ) {
        continue;
      }
      const parentIdx = pkToIdx.get(String(parentVal));
      if (parentIdx !== undefined && parentIdx !== i) {
        const list = dependents.get(parentIdx) ?? [];
        list.push(i);
        dependents.set(parentIdx, list);
        inDegree[i]++;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (inDegree[i] === 0) queue.push(i);
  }

  const ordered: PendingEntry[] = [];
  while (queue.length > 0) {
    const idx = queue.shift()!;
    ordered.push(entries[idx]);
    for (const childIdx of dependents.get(idx) ?? []) {
      inDegree[childIdx]--;
      if (inDegree[childIdx] === 0) {
        queue.push(childIdx);
      }
    }
  }

  // Append any cyclic records preserving original order
  if (ordered.length < entries.length) {
    const seen = new Set(ordered);
    for (const entry of entries) {
      if (!seen.has(entry)) ordered.push(entry);
    }
  }

  return ordered;
}

/**
 * Deserialize a single field value from JSON into the value expected by
 * `field.set(...)`.
 */
async function deserializeFieldValue(
  fieldName: string,
  // deno-lint-ignore no-explicit-any
  field: Field<any>,
  rawValue: unknown,
  backend: DatabaseBackend,
  ctxLabel: string,
): Promise<unknown> {
  if (rawValue === null || rawValue === undefined) {
    return null;
  }

  if (field instanceof ForeignKey) {
    if (Array.isArray(rawValue)) {
      const targetModel = field.getRelatedModel() as
        | ConcreteModelConstructor
        | undefined;
      if (!targetModel) {
        throw new Error(
          `${ctxLabel}: Cannot resolve natural key ${
            JSON.stringify(rawValue)
          } for field '${fieldName}' because related model '${
            String(field.relatedModel)
          }' is not registered.`,
        );
      }
      const resolved = await resolveNaturalKeyForModel(
        targetModel,
        rawValue,
        backend,
      );
      if (!resolved) {
        throw new Error(
          `${ctxLabel}: Could not resolve natural key ${
            JSON.stringify(rawValue)
          } on model '${targetModel.name}' for field '${fieldName}'.`,
        );
      }
      return resolved.pk;
    }
    return rawValue;
  }

  if (field instanceof DateField || field instanceof DateTimeField) {
    const date = field.fromDB(rawValue);
    if (date === null) {
      throw new Error(
        `${ctxLabel}: Invalid date/time value '${
          String(rawValue)
        }' for field '${fieldName}'.`,
      );
    }
    return date;
  }

  if (field instanceof BinaryField) {
    if (typeof rawValue === "string") {
      try {
        return base64ToBytes(rawValue);
      } catch (err) {
        throw new Error(
          `${ctxLabel}: Invalid base64 value for BinaryField '${fieldName}': ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (rawValue instanceof Uint8Array) {
      return rawValue;
    }
    throw new Error(
      `${ctxLabel}: Expected base64 string for BinaryField '${fieldName}'.`,
    );
  }

  if (field instanceof JSONField) {
    return rawValue;
  }

  return field.fromDB(rawValue);
}

/**
 * Load one or more parsed fixtures into `options.backend` inside a single
 * `backend.atomic()` transaction with topological FK ordering.
 *
 * All fixture structures, model labels, and field names are validated before
 * any database write occurs. On SQL backends, any failure during persistence
 * automatically rolls back the entire transaction.
 */
export async function loadFixtures(
  fixtures: FixtureInput[],
  options: LoadFixturesOptions,
): Promise<LoadFixturesResult> {
  const allDescriptors = buildModelDescriptors(options.models);
  const descriptorByLabel = new Map<string, ModelDescriptor>();
  for (const desc of allDescriptors) {
    descriptorByLabel.set(desc.label, desc);
  }

  const appFilter = options.appLabel?.trim().toLowerCase() || null;
  const excludeSet = new Set(
    (options.exclude ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  const ignoreNonexistent = options.ignoreNonexistent === true;

  // Phase 1: Validate all entries & group by canonical model label before writing
  const entriesByModel = new Map<string, PendingEntry[]>();
  const usedDescriptors = new Map<string, ModelDescriptor>();

  for (const fixture of fixtures) {
    for (let i = 0; i < fixture.records.length; i++) {
      const record = fixture.records[i];
      const normalizedModel = record.model.trim().toLowerCase();
      const [recordApp] = normalizedModel.split(".");

      if (appFilter && recordApp !== appFilter) {
        continue;
      }
      if (
        excludeSet.has(normalizedModel) ||
        (recordApp && excludeSet.has(recordApp))
      ) {
        continue;
      }

      const desc = descriptorByLabel.get(normalizedModel);
      if (!desc) {
        const available = Array.from(descriptorByLabel.keys()).sort().join(
          ", ",
        );
        throw new Error(
          `Problem installing fixture '${fixture.source}' (entry #${
            i + 1
          }): Unknown model '${record.model}'.${
            available ? ` Available models: ${available}.` : ""
          }`,
        );
      }

      // Validate field names up front unless --ignorenonexistent is enabled
      const sample = new desc.model();
      const modelFields = sample.getFields();
      if (!ignoreNonexistent) {
        for (const fieldName of Object.keys(record.fields)) {
          if (!(fieldName in modelFields)) {
            throw new Error(
              `Problem installing fixture '${fixture.source}' (entry #${
                i + 1
              }, ${desc.label} pk=${
                String(record.pk ?? "null")
              }): Field '${fieldName}' does not exist on model '${desc.modelName}'.`,
            );
          }
        }
      }

      usedDescriptors.set(desc.label, desc);
      const bucket = entriesByModel.get(desc.label) ?? [];
      bucket.push({
        source: fixture.source,
        entryIndex: i + 1,
        descriptor: desc,
        record,
      });
      entriesByModel.set(desc.label, bucket);
    }
  }

  // Phase 2: Sort models topologically by ForeignKey dependencies
  const orderedModels = sortModelsByDependencies(
    Array.from(usedDescriptors.values()),
  );

  // Phase 3: Persist all records & M2M links inside an atomic() transaction
  const modelCounts: Record<string, number> = {};
  let loadedCount = 0;

  await options.backend.atomic(async () => {
    const deferredM2M: DeferredM2M[] = [];

    for (const desc of orderedModels) {
      const rawEntries = entriesByModel.get(desc.label) ?? [];
      const sortedEntries = sortSelfReferentialEntries(desc, rawEntries);

      for (const entry of sortedEntries) {
        const ctxLabel =
          `Problem installing fixture '${entry.source}' (entry #${entry.entryIndex}, ${desc.label} pk=${
            String(entry.record.pk ?? "null")
          })`;

        try {
          const instance = new desc.model();
          const fields = instance.getFields();
          const pkField = instance.getPrimaryKeyField();

          // Assign primary key if present
          const hasPk = entry.record.pk !== null &&
            entry.record.pk !== undefined;
          if (hasPk && pkField) {
            const deserializedPk = pkField.fromDB(entry.record.pk);
            instance.pk = deserializedPk;
          }

          // Assign regular / FK fields and defer ManyToMany fields
          for (
            const [fieldName, rawValue] of Object.entries(
              entry.record.fields,
            )
          ) {
            const field = fields[fieldName];
            if (!field) {
              if (ignoreNonexistent) continue;
              throw new Error(
                `${ctxLabel}: Field '${fieldName}' does not exist on model '${desc.modelName}'.`,
              );
            }

            if (field instanceof ManyToManyField) {
              if (rawValue !== null && rawValue !== undefined) {
                if (!Array.isArray(rawValue)) {
                  throw new Error(
                    `${ctxLabel}: Expected array for ManyToManyField '${fieldName}'.`,
                  );
                }
                deferredM2M.push({
                  source: entry.source,
                  entryIndex: entry.entryIndex,
                  instance,
                  fieldName,
                  field,
                  rawValues: rawValue,
                });
              }
              continue;
            }

            const value = await deserializeFieldValue(
              fieldName,
              field,
              rawValue,
              options.backend,
              ctxLabel,
            );
            field.set(value as never);
          }

          // Upsert: update if record with this PK already exists, otherwise insert
          if (hasPk) {
            const exists = await options.backend.existsById(
              desc.model,
              instance.pk,
            );
            if (exists) {
              await instance.save({
                using: options.backend,
                forceUpdate: true,
              });
            } else {
              await instance.save({
                using: options.backend,
                forceInsert: true,
              });
            }
          } else {
            await instance.save({ using: options.backend });
          }

          loadedCount++;
          modelCounts[desc.label] = (modelCounts[desc.label] ?? 0) + 1;
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.startsWith("Problem installing fixture")
          ) {
            throw err;
          }
          throw new Error(
            `${ctxLabel}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    // Phase 4: Populate ManyToMany relations now that all target records exist
    for (const m2m of deferredM2M) {
      const ctxLabel =
        `Problem installing fixture '${m2m.source}' (entry #${m2m.entryIndex}, field '${m2m.fieldName}')`;
      const targetModel = m2m.field.getRelatedModel() as
        | ConcreteModelConstructor
        | undefined;

      const resolvedPks: unknown[] = [];
      for (const item of m2m.rawValues) {
        if (Array.isArray(item)) {
          if (!targetModel) {
            throw new Error(
              `${ctxLabel}: Cannot resolve natural key ${
                JSON.stringify(item)
              } because related model '${
                String(m2m.field.relatedModel)
              }' is not registered.`,
            );
          }
          const resolved = await resolveNaturalKeyForModel(
            targetModel,
            item,
            options.backend,
          );
          if (!resolved) {
            throw new Error(
              `${ctxLabel}: Could not resolve natural key ${
                JSON.stringify(item)
              } on model '${targetModel.name}'.`,
            );
          }
          resolvedPks.push(resolved.pk);
        } else {
          resolvedPks.push(item);
        }
      }

      await m2m.field.using(options.backend).set(resolvedPks);
    }
  });

  return {
    loadedCount,
    fixtureCount: fixtures.length,
    modelCounts,
  };
}
