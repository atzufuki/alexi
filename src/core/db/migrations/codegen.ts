/**
 * Migration TypeScript Code Generator
 *
 * Generates immediately runnable, type-safe, self-contained Django-style
 * TypeScript migration files from detected schema {@link Change}s and
 * {@link ProjectState} snapshots.
 *
 * @module @alexi/core/db/migrations/codegen
 */

import {
  type Change,
  type CreateModelChange,
  type DeleteModelChange,
  formatChange,
} from "./comparator.ts";
import type { MigrationDependency } from "./migration.ts";
import { type FieldState, ModelState, type ProjectState } from "./state.ts";

// ============================================================================
// Public Types
// ============================================================================

/**
 * Options for generating a runnable TypeScript migration file.
 */
export interface GenerateMigrationOptions {
  /** App label (e.g., `"blog"`, `"users"`). */
  appLabel: string;
  /** Migration name including numeric prefix (e.g., `"0001_initial"`). */
  migrationName: string;
  /** Migration dependencies (same-app names or `[appLabel, name]` tuples). */
  dependencies?: MigrationDependency[];
  /** Detected schema changes to emit in `forwards()`. */
  changes: Change[];
  /**
   * Prior project state (before this migration).
   * Used to look up model snapshots for `delete_model` and fallback lookups.
   */
  fromState?: ProjectState;
  /**
   * Target project state (after this migration).
   * Used to emit frozen snapshot model definitions and resolve relation targets.
   */
  toState?: ProjectState;
  /**
   * When `true`, emit a clean empty migration skeleton for manual data/SQL
   * migrations (`--empty`).
   */
  isEmpty?: boolean;
  /** Optional ISO timestamp string override (for deterministic output). */
  createdAt?: string;
}

/**
 * Result of serializing a {@link FieldState} to a TypeScript expression.
 */
export interface SerializedFieldResult {
  /** TypeScript constructor expression (e.g., `new CharField({ maxLength: 200 })`). */
  expression: string;
  /** Symbols required from `@alexi/core/db` (e.g., `CharField`, `OnDelete`). */
  imports: string[];
  /** Non-serializable option TODO notes to emit as comments. */
  todos: string[];
}

/**
 * Options for serializing a single {@link FieldState}.
 */
export interface SerializeFieldOptions {
  /** Field property name (used in TODO comments for non-serializable options). */
  fieldName?: string;
  /** Set of snapshot model class names declared in the generated file. */
  availableModelNames?: ReadonlySet<string>;
}

// ============================================================================
// Constants
// ============================================================================

const BASE_FIELD_DEFAULTS: Record<string, unknown> = {
  null: false,
  blank: false,
  primaryKey: false,
  unique: false,
  dbIndex: false,
  editable: true,
};

const DEFAULT_IMAGE_EXTENSIONS: readonly string[] = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".svg",
];

const DEFAULT_IMAGE_MIME_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
];

const VALID_ON_DELETE_VALUES: ReadonlySet<string> = new Set([
  "CASCADE",
  "PROTECT",
  "SET_NULL",
  "SET_DEFAULT",
  "DO_NOTHING",
]);

const RELATION_FIELD_TYPES: ReadonlySet<string> = new Set([
  "ForeignKey",
  "OneToOneField",
  "ManyToManyField",
]);

const OPTION_KEY_ORDER: readonly string[] = [
  "primaryKey",
  "maxLength",
  "maxDigits",
  "decimalPlaces",
  "onDelete",
  "relatedName",
  "toField",
  "through",
  "autoCreated",
  "autoNow",
  "autoNowAdd",
  "uploadTo",
  "maxSize",
  "allowedExtensions",
  "allowedMimeTypes",
  "storage",
  "null",
  "blank",
  "default",
  "unique",
  "dbIndex",
  "dbColumn",
  "choices",
  "verboseName",
  "helpText",
  "editable",
];

const VALID_JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ============================================================================
// Main Entry Point
// ============================================================================

/**
 * Generate a complete, runnable, type-safe TypeScript migration file.
 *
 * Emits:
 * - Exact minimal imports from `@alexi/core/db/migrations` and `@alexi/core/db`
 *   (zero unused imports so `deno lint` and `deno check` pass cleanly)
 * - Frozen snapshot `Model` subclasses for all models referenced by `changes`
 *   and their relation targets (topologically ordered)
 * - Executable `forwards(schema: MigrationSchemaEditor)` calls using real
 *   `MigrationSchemaEditor` methods in safe topological/DDL order
 * - No `backwards()` override by default so `MigrationExecutor` uses
 *   `autoReverse()` automatically
 */
export function generateMigrationFile(
  options: GenerateMigrationOptions,
): string {
  const {
    appLabel,
    migrationName,
    dependencies = [],
    changes,
    fromState,
    toState,
    isEmpty = false,
    createdAt = new Date().toISOString(),
  } = options;

  const className = buildMigrationClassName(migrationName);
  const depsLiteral = formatDependencies(dependencies);

  // Empty migration skeleton (--empty or explicitly named empty migration)
  if (isEmpty || changes.length === 0) {
    return buildEmptyMigrationTemplate({
      appLabel,
      migrationName,
      className,
      depsLiteral,
      createdAt,
    });
  }

  // Order operations safely (topological create_model, safe DDL phases, reverse delete_model)
  const orderedChanges = orderChangesTopologically(changes, toState, fromState);

  // Collect all snapshot models required by operations and relation targets
  const snapshotModels = collectSnapshotModels(
    orderedChanges,
    toState,
    fromState,
  );
  const orderedModels = sortModelsTopologically(snapshotModels);
  const availableModelNames = new Set(orderedModels.map((m) => m.name));

  // Track exact symbols imported from @alexi/core/db
  const dbImports = new Set<string>();
  if (orderedModels.length > 0) {
    dbImports.add("Model");
  }

  // Serialize snapshot model classes
  const modelBlocks: string[] = [];
  for (const modelState of orderedModels) {
    const { code, imports } = serializeSnapshotModel(
      modelState,
      availableModelNames,
    );
    for (const sym of imports) {
      dbImports.add(sym);
    }
    modelBlocks.push(code);
  }

  // Serialize forwards() operation statements
  const forwardsLines: string[] = [];
  const unimplementedOps: string[] = [];
  for (const change of orderedChanges) {
    const { lines, imports, unimplemented } = serializeChangeOperation(
      change,
      availableModelNames,
      fromState,
      toState,
    );
    for (const sym of imports) {
      dbImports.add(sym);
    }
    forwardsLines.push(...lines);
    if (unimplemented) {
      unimplementedOps.push(unimplemented);
    }
  }

  if (unimplementedOps.length > 0) {
    const referencesSchema = forwardsLines.some((line) =>
      line.includes("schema.")
    );
    if (!referencesSchema) {
      forwardsLines.push("    void schema;");
    }
    const errMsg = `Unimplemented migration operation(s): ${
      unimplementedOps.join("; ")
    }. Replace this error with explicit migration operations before applying.`;
    forwardsLines.push(`    throw new Error(${JSON.stringify(errMsg)});`);
  }

  // Build file sections
  const sections: string[] = [];

  // Header JSDoc with detected changes summary
  const changesSummary = orderedChanges
    .map((c) => ` * - ${formatChange(c)}`)
    .join("\n");
  sections.push(
    `/**\n` +
      ` * Migration: ${migrationName}\n` +
      ` *\n` +
      ` * App: ${appLabel}\n` +
      ` * Created: ${createdAt}\n` +
      ` *\n` +
      ` * Detected changes:\n` +
      `${changesSummary}\n` +
      ` */`,
  );

  // Imports
  const importLines: string[] = [
    `import { Migration } from "@alexi/core/db/migrations";`,
    `import type {`,
    `  MigrationDependency,`,
    `  MigrationSchemaEditor,`,
    `} from "@alexi/core/db/migrations";`,
  ];

  if (dbImports.size > 0) {
    const sortedImports = [...dbImports].sort((a, b) => a.localeCompare(b));
    importLines.push(formatNamedImport(sortedImports, "@alexi/core/db"));
  }

  sections.push(importLines.join("\n"));

  // Snapshot models section
  if (modelBlocks.length > 0) {
    sections.push(
      `// ============================================================================\n` +
        `// Snapshot Models (frozen at this migration's point in time)\n` +
        `// ============================================================================\n\n` +
        modelBlocks.join("\n\n"),
    );
  }

  // Migration class section
  const forwardsBody = forwardsLines.length > 0
    ? forwardsLines.join("\n")
    : "    // No schema operations";

  sections.push(
    `// ============================================================================\n` +
      `// Migration\n` +
      `// ============================================================================\n\n` +
      `export default class ${className} extends Migration {\n` +
      `  readonly name: string = ${JSON.stringify(migrationName)};\n` +
      `  override dependencies: MigrationDependency[] = ${depsLiteral};\n\n` +
      `  async forwards(schema: MigrationSchemaEditor): Promise<void> {\n` +
      `${forwardsBody}\n` +
      `  }\n\n` +
      `  // backwards() is auto-generated from the forwards() operation log:\n` +
      `  // - createModel  → deprecateModel  |  deprecateModel  → restoreModel\n` +
      `  // - addField     → deprecateField  |  deprecateField  → restoreField\n` +
      `  // - alterField   → restore previous field definition\n` +
      `  // - createIndex  → dropIndex\n` +
      `  // Override backwards() only if forwards() uses schema.executeSQL().\n` +
      `}`,
  );

  return sections.join("\n\n") + "\n";
}

// ============================================================================
// Topological & Phase Ordering
// ============================================================================

/**
 * Order schema changes into safe DDL phases with topological FK ordering:
 *
 * 1. `create_model` — referenced models before referencing models
 * 2. `add_field` — columns added before indexes reference them
 * 3. `alter_field`
 * 4. `remove_index` — before `add_index` (so same-name replacements recreate cleanly) and before columns/tables are removed
 * 5. `add_index` — after models and columns exist
 * 6. `alter_unique_together` — after added columns exist and before removed columns are dropped
 * 7. `remove_field`
 * 8. `delete_model` — reverse topological order (referencing before referenced)
 * 9. Other changes (`rename_model`, `rename_field`)
 */
export function orderChangesTopologically(
  changes: Change[],
  toState?: ProjectState,
  fromState?: ProjectState,
): Change[] {
  const createModels: CreateModelChange[] = [];
  const addFields: Change[] = [];
  const alterFields: Change[] = [];
  const addIndexes: Change[] = [];
  const alterUniqueTogethers: Change[] = [];
  const removeIndexes: Change[] = [];
  const removeFields: Change[] = [];
  const deleteModels: DeleteModelChange[] = [];
  const others: Change[] = [];

  for (const change of changes) {
    switch (change.type) {
      case "create_model":
        createModels.push(change);
        break;
      case "add_field":
        addFields.push(change);
        break;
      case "alter_field":
        alterFields.push(change);
        break;
      case "add_index":
        addIndexes.push(change);
        break;
      case "alter_unique_together":
        alterUniqueTogethers.push(change);
        break;
      case "remove_index":
        removeIndexes.push(change);
        break;
      case "remove_field":
        removeFields.push(change);
        break;
      case "delete_model":
        deleteModels.push(change);
        break;
      default:
        others.push(change);
        break;
    }
  }

  const orderedCreates = sortModelChangesTopologically(
    createModels,
    toState,
    false,
  );
  const orderedDeletes = sortModelChangesTopologically(
    deleteModels,
    fromState,
    true,
  );

  return [
    ...orderedCreates,
    ...addFields,
    ...alterFields,
    ...removeIndexes,
    ...addIndexes,
    ...alterUniqueTogethers,
    ...removeFields,
    ...orderedDeletes,
    ...others,
  ];
}

function sortModelChangesTopologically<
  T extends CreateModelChange | DeleteModelChange,
>(
  changes: T[],
  state: ProjectState | undefined,
  reverse: boolean,
): T[] {
  if (changes.length <= 1) {
    return [...changes];
  }

  const byName = new Map<string, T>();
  const modelStates: ModelState[] = [];

  for (const change of changes) {
    byName.set(change.modelName, change);
    const ms = isValidModelState(change.model)
      ? change.model
      : state?.getModel(`${change.appLabel}.${change.modelName}`) ??
        createMinimalModelState(change.appLabel, change.modelName);
    modelStates.push(ms);
  }

  const sortedModels = sortModelsTopologically(modelStates);
  const ordered = sortedModels
    .map((m) => byName.get(m.name))
    .filter((c): c is T => c !== undefined);

  return reverse ? ordered.reverse() : ordered;
}

/**
 * Topologically sort {@link ModelState} instances so that referenced models
 * appear before models that reference them via `ForeignKey`, `OneToOneField`,
 * or `ManyToManyField`.
 *
 * Ties preserve input order; circular dependencies are broken deterministically.
 */
function sortModelsTopologically(models: ModelState[]): ModelState[] {
  if (models.length <= 1) {
    return [...models];
  }

  const modelMap = new Map<string, ModelState>();
  const indexOrder = new Map<string, number>();
  models.forEach((m, idx) => {
    modelMap.set(m.name, m);
    indexOrder.set(m.name, idx);
  });

  // Edge: dep -> dependent (dep must come before dependent)
  const dependents = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const m of models) {
    dependents.set(m.name, new Set());
    inDegree.set(m.name, 0);
  }

  for (const m of models) {
    const deps = getModelRelationTargets(m);
    for (const depName of deps) {
      if (depName === m.name || !modelMap.has(depName)) continue;
      const depSet = dependents.get(depName)!;
      if (!depSet.has(m.name)) {
        depSet.add(m.name);
        inDegree.set(m.name, (inDegree.get(m.name) ?? 0) + 1);
      }
    }
  }

  // Kahn's algorithm with deterministic tie-breaking by original index
  const queue: string[] = [];
  for (const m of models) {
    if ((inDegree.get(m.name) ?? 0) === 0) {
      queue.push(m.name);
    }
  }

  const result: ModelState[] = [];
  const visited = new Set<string>();

  while (queue.length > 0) {
    queue.sort((a, b) => (indexOrder.get(a) ?? 0) - (indexOrder.get(b) ?? 0));
    const current = queue.shift()!;
    visited.add(current);
    result.push(modelMap.get(current)!);

    for (const dependent of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(dependent) ?? 1) - 1;
      inDegree.set(dependent, nextDeg);
      if (nextDeg === 0) {
        queue.push(dependent);
      }
    }
  }

  // Append any remaining models involved in circular references in original order
  for (const m of models) {
    if (!visited.has(m.name)) {
      result.push(m);
    }
  }

  return result;
}

// ============================================================================
// Snapshot Model Collection
// ============================================================================

function collectSnapshotModels(
  changes: Change[],
  toState?: ProjectState,
  fromState?: ProjectState,
): ModelState[] {
  const collected = new Map<string, ModelState>();

  const addModel = (model: ModelState): void => {
    if (!collected.has(model.name)) {
      collected.set(model.name, model);
    }
  };

  const resolveModelByName = (
    appLabel: string,
    modelName: string,
    preferFrom = false,
  ): ModelState | undefined => {
    const fullName = `${appLabel}.${modelName}`;
    const primary = preferFrom ? fromState : toState;
    const secondary = preferFrom ? toState : fromState;

    const exact = primary?.getModel(fullName) ?? secondary?.getModel(fullName);
    if (exact) return exact;

    // Cross-app lookup by class name
    for (const st of [primary, secondary]) {
      if (!st) continue;
      for (const m of st.getModels().values()) {
        if (m.name === modelName) {
          return m;
        }
      }
    }
    return undefined;
  };

  // 1. Collect directly referenced models
  const extraFieldRefs: Array<{ appLabel: string; field: FieldState }> = [];

  for (const change of changes) {
    switch (change.type) {
      case "create_model": {
        const ms = isValidModelState(change.model)
          ? change.model
          : resolveModelByName(change.appLabel, change.modelName) ??
            createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        break;
      }
      case "delete_model": {
        const ms = isValidModelState(change.model)
          ? change.model
          : resolveModelByName(change.appLabel, change.modelName, true) ??
            createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        break;
      }
      case "add_field": {
        const ms = resolveModelByName(change.appLabel, change.modelName) ??
          createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        extraFieldRefs.push({ appLabel: change.appLabel, field: change.field });
        break;
      }
      case "alter_field": {
        const ms = resolveModelByName(change.appLabel, change.modelName) ??
          createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        extraFieldRefs.push({
          appLabel: change.appLabel,
          field: change.newField,
        });
        break;
      }
      case "remove_field": {
        const ms = resolveModelByName(change.appLabel, change.modelName) ??
          createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        if (needsExplicitFieldForDeprecate(change.field)) {
          extraFieldRefs.push({
            appLabel: change.appLabel,
            field: change.field,
          });
        }
        break;
      }
      case "add_index":
      case "remove_index":
      case "alter_unique_together":
      case "rename_field": {
        const ms = resolveModelByName(change.appLabel, change.modelName) ??
          createMinimalModelState(change.appLabel, change.modelName);
        addModel(ms);
        break;
      }
      case "rename_model": {
        const ms = resolveModelByName(change.appLabel, change.newModelName) ??
          resolveModelByName(change.appLabel, change.oldModelName, true) ??
          createMinimalModelState(change.appLabel, change.oldModelName);
        addModel(ms);
        break;
      }
    }
  }

  // 2. Transitively collect relation target models (FK / O2O / M2M / through)
  const queue: ModelState[] = [...collected.values()];

  const enqueueTarget = (appLabel: string, targetName: string): void => {
    if (!targetName || targetName === "self" || collected.has(targetName)) {
      return;
    }
    const target = resolveModelByName(appLabel, targetName);
    if (target) {
      addModel(target);
      queue.push(target);
    }
  };

  for (const { appLabel, field } of extraFieldRefs) {
    for (const targetName of getFieldRelationTargets(field)) {
      enqueueTarget(appLabel, targetName);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const targetName of getModelRelationTargets(current)) {
      enqueueTarget(current.appLabel, targetName);
    }
  }

  return [...collected.values()];
}

function getFieldRelationTargets(field: FieldState): string[] {
  const targets: string[] = [];
  if (RELATION_FIELD_TYPES.has(field.type)) {
    const rel = field.relatedModel ??
      (typeof field.options?.relatedModel === "string"
        ? field.options.relatedModel
        : undefined);
    if (rel && rel !== "self") {
      targets.push(rel);
    }
    if (typeof field.options?.through === "string") {
      targets.push(field.options.through);
    }
  }
  return targets;
}

function getModelRelationTargets(model: ModelState): string[] {
  const targets = new Set<string>();
  for (const field of model.fields.values()) {
    for (const t of getFieldRelationTargets(field)) {
      targets.add(t);
    }
  }
  return [...targets];
}

function isValidModelState(model: unknown): model is ModelState {
  return Boolean(
    model &&
      typeof model === "object" &&
      "name" in model &&
      "dbTable" in model &&
      "fields" in model &&
      (model as ModelState).fields instanceof Map,
  );
}

function createMinimalModelState(
  appLabel: string,
  modelName: string,
): ModelState {
  return new ModelState({
    name: modelName,
    appLabel,
    dbTable: modelName.toLowerCase() + "s",
    fields: {},
    indexes: [],
    uniqueTogether: [],
    ordering: [],
    abstract: false,
  });
}

// ============================================================================
// Snapshot Model Serialization
// ============================================================================

function serializeSnapshotModel(
  model: ModelState,
  availableModelNames: ReadonlySet<string>,
): { code: string; imports: string[] } {
  const imports = new Set<string>(["Model"]);
  const bodyLines: string[] = [];

  // static override meta = { ... };
  bodyLines.push(...serializeModelMeta(model));

  // Field declarations
  const fieldEntries = [...model.fields.entries()];
  if (fieldEntries.length > 0) {
    bodyLines.push("");
    for (const [fieldName, fieldState] of fieldEntries) {
      const serialized = serializeFieldState(fieldState, {
        fieldName: `${model.name}.${fieldName}`,
        availableModelNames,
      });
      for (const sym of serialized.imports) {
        imports.add(sym);
      }
      for (const todo of serialized.todos) {
        bodyLines.push(`  // ${todo}`);
      }
      const propKey = VALID_JS_IDENTIFIER.test(fieldName)
        ? fieldName
        : JSON.stringify(fieldName);
      bodyLines.push(`  ${propKey} = ${serialized.expression};`);
    }
  }

  const code = `class ${model.name} extends Model {\n${
    bodyLines.join("\n")
  }\n}`;
  return { code, imports: [...imports] };
}

function serializeModelMeta(model: ModelState): string[] {
  const metaProps: string[] = [
    `    dbTable: ${JSON.stringify(model.dbTable)},`,
  ];

  if (model.ordering && model.ordering.length > 0) {
    const orderingList = model.ordering
      .map((o) => JSON.stringify(o))
      .join(", ");
    metaProps.push(`    ordering: [${orderingList}],`);
  }

  if (model.uniqueTogether && model.uniqueTogether.length > 0) {
    const tuples = model.uniqueTogether
      .map((t) => `[${t.map((f) => JSON.stringify(f)).join(", ")}]`)
      .join(", ");
    metaProps.push(`    uniqueTogether: [${tuples}],`);
  }

  if (model.indexes && model.indexes.length > 0) {
    metaProps.push(`    indexes: [`);
    for (const idx of model.indexes) {
      const parts: string[] = [
        `fields: [${idx.fields.map((f) => JSON.stringify(f)).join(", ")}]`,
      ];
      if (idx.name !== undefined) {
        parts.push(`name: ${JSON.stringify(idx.name)}`);
      }
      if (idx.unique) {
        parts.push(`unique: true`);
      }
      metaProps.push(`      { ${parts.join(", ")} },`);
    }
    metaProps.push(`    ],`);
  }

  return [
    `  static override meta = {`,
    ...metaProps,
    `  };`,
  ];
}

// ============================================================================
// Field Serialization
// ============================================================================

/**
 * Serialize a {@link FieldState} into a TypeScript `new <Field>(...)`
 * expression along with required `@alexi/core/db` imports and any `TODO`
 * warnings for non-serializable option values (e.g., functions).
 */
export function serializeFieldState(
  field: FieldState,
  options?: SerializeFieldOptions,
): SerializedFieldResult {
  const fieldType = field.type;
  const fieldLabel = options?.fieldName ?? fieldType;
  const availableModels = options?.availableModelNames ?? new Set<string>();
  const imports = new Set<string>([fieldType]);
  const todos: string[] = [];

  // CompositePrimaryKey takes variadic field names: new CompositePrimaryKey("a", "b")
  if (fieldType === "CompositePrimaryKey") {
    const compositeFields = field.compositeFields ??
      (Array.isArray(field.options?.fields)
        ? (field.options.fields as string[])
        : []);
    const args = compositeFields.map((f) => JSON.stringify(f)).join(", ");
    return {
      expression: `new CompositePrimaryKey(${args})`,
      imports: ["CompositePrimaryKey"],
      todos,
    };
  }

  const rawOptions: Record<string, unknown> = { ...(field.options ?? {}) };

  // Strip internal/redundant options already set by the field constructor
  const filteredEntries = filterDefaultFieldOptions(fieldType, rawOptions);

  // Order option keys cleanly
  const orderedKeys = sortOptionKeys(Object.keys(filteredEntries));

  // Serialize each option entry
  const serializedProps: string[] = [];
  let hasOnDelete = false;

  for (const key of orderedKeys) {
    const value = filteredEntries[key];
    if (value === undefined) continue;

    // Special handling for ForeignKey / OneToOneField `onDelete`
    if (key === "onDelete") {
      hasOnDelete = true;
      const enumVal = serializeOnDelete(value);
      if (enumVal) {
        imports.add("OnDelete");
        serializedProps.push(`onDelete: ${enumVal}`);
      } else {
        todos.push(
          `TODO: Option "onDelete" on "${fieldLabel}" has unrecognized value — set manually.`,
        );
      }
      continue;
    }

    // Special handling for ManyToManyField `through`
    if (key === "through") {
      if (typeof value === "string") {
        if (availableModels.has(value) && VALID_JS_IDENTIFIER.test(value)) {
          serializedProps.push(`through: ${value}`);
        } else {
          serializedProps.push(`through: ${JSON.stringify(value)}`);
        }
        continue;
      }
      if (typeof value === "function" && value.name) {
        if (
          availableModels.has(value.name) &&
          VALID_JS_IDENTIFIER.test(value.name)
        ) {
          serializedProps.push(`through: ${value.name}`);
        } else {
          serializedProps.push(`through: ${JSON.stringify(value.name)}`);
        }
        continue;
      }
    }

    const literal = serializeValue(value);
    if (!literal.ok) {
      todos.push(
        `TODO: Non-serializable option "${key}" (${literal.reason}) on "${fieldLabel}" was omitted — set manually if needed.`,
      );
      continue;
    }

    const propKey = VALID_JS_IDENTIFIER.test(key) ? key : JSON.stringify(key);
    serializedProps.push(`${propKey}: ${literal.code}`);
  }

  // Relation fields take `(RelatedModel, options)`
  if (RELATION_FIELD_TYPES.has(fieldType)) {
    const targetName = field.relatedModel ??
      (typeof rawOptions.relatedModel === "string"
        ? rawOptions.relatedModel
        : undefined);

    const isClassRef = Boolean(
      targetName &&
        targetName !== "self" &&
        availableModels.has(targetName) &&
        VALID_JS_IDENTIFIER.test(targetName),
    );
    const targetArg = isClassRef
      ? targetName!
      : JSON.stringify(targetName ?? "self");
    const typeArg = isClassRef ? `<${targetName}>` : "";

    if (fieldType === "ForeignKey" || fieldType === "OneToOneField") {
      if (!hasOnDelete) {
        imports.add("OnDelete");
        serializedProps.unshift("onDelete: OnDelete.CASCADE");
      }
      const optsLiteral = `{ ${serializedProps.join(", ")} }`;
      return {
        expression: `new ${fieldType}${typeArg}(${targetArg}, ${optsLiteral})`,
        imports: [...imports],
        todos,
      };
    }

    // ManyToManyField (second arg optional)
    if (serializedProps.length === 0) {
      return {
        expression: `new ${fieldType}${typeArg}(${targetArg})`,
        imports: [...imports],
        todos,
      };
    }
    const optsLiteral = `{ ${serializedProps.join(", ")} }`;
    return {
      expression: `new ${fieldType}${typeArg}(${targetArg}, ${optsLiteral})`,
      imports: [...imports],
      todos,
    };
  }

  // Standard fields
  if (serializedProps.length === 0) {
    return {
      expression: `new ${fieldType}()`,
      imports: [...imports],
      todos,
    };
  }

  return {
    expression: `new ${fieldType}({ ${serializedProps.join(", ")} })`,
    imports: [...imports],
    todos,
  };
}

function filterDefaultFieldOptions(
  fieldType: string,
  rawOptions: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(rawOptions)) {
    if (value === undefined) continue;

    // Never emit `relatedModel` inside options (it is the first constructor arg)
    if (key === "relatedModel" && RELATION_FIELD_TYPES.has(fieldType)) {
      continue;
    }

    // AutoField sets primaryKey: true and editable: false automatically;
    // keep primaryKey: true explicitly for clarity, omit editable: false.
    if (fieldType === "AutoField") {
      if (key === "primaryKey" && value === true) {
        result[key] = true;
        continue;
      }
      if (key === "editable" && value === false) {
        continue;
      }
    }

    // FileField / ImageField default to blank: true
    if (
      (fieldType === "FileField" || fieldType === "ImageField") &&
      key === "blank"
    ) {
      if (value === true) continue;
      result[key] = value;
      continue;
    }

    // ImageField sets default allowedExtensions and allowedMimeTypes
    if (fieldType === "ImageField") {
      if (
        key === "allowedExtensions" &&
        stringArraysEqual(value, DEFAULT_IMAGE_EXTENSIONS)
      ) {
        continue;
      }
      if (
        key === "allowedMimeTypes" &&
        stringArraysEqual(value, DEFAULT_IMAGE_MIME_TYPES)
      ) {
        continue;
      }
    }

    // OneToOneField enforces unique: true in its constructor
    if (fieldType === "OneToOneField" && key === "unique" && value === true) {
      continue;
    }

    // Strip standard Field base defaults
    if (key in BASE_FIELD_DEFAULTS && BASE_FIELD_DEFAULTS[key] === value) {
      continue;
    }

    result[key] = value;
  }

  // Ensure AutoField always explicitly shows `{ primaryKey: true }`
  if (fieldType === "AutoField" && !("primaryKey" in result)) {
    result.primaryKey = true;
  }

  return result;
}

function sortOptionKeys(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    const idxA = OPTION_KEY_ORDER.indexOf(a);
    const idxB = OPTION_KEY_ORDER.indexOf(b);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.localeCompare(b);
  });
}

function serializeOnDelete(value: unknown): string | null {
  if (typeof value === "string") {
    const upper = value.toUpperCase();
    if (VALID_ON_DELETE_VALUES.has(upper)) {
      return `OnDelete.${upper}`;
    }
  }
  return null;
}

function stringArraysEqual(
  value: unknown,
  expected: readonly string[],
): boolean {
  if (!Array.isArray(value) || value.length !== expected.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (value[i] !== expected[i]) return false;
  }
  return true;
}

function serializeValue(
  value: unknown,
): { ok: true; code: string } | { ok: false; reason: string } {
  if (value === null) {
    return { ok: true, code: "null" };
  }
  if (typeof value === "string") {
    return { ok: true, code: JSON.stringify(value) };
  }
  if (typeof value === "boolean") {
    return { ok: true, code: value ? "true" : "false" };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, reason: `non-finite number ${String(value)}` };
    }
    return { ok: true, code: String(value) };
  }
  if (typeof value === "function") {
    return { ok: false, reason: "function" };
  }
  if (typeof value === "symbol" || typeof value === "bigint") {
    return { ok: false, reason: typeof value };
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return { ok: false, reason: "invalid Date" };
    }
    return {
      ok: true,
      code: `new Date(${JSON.stringify(value.toISOString())})`,
    };
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const serialized = serializeValue(item);
      if (!serialized.ok) {
        return { ok: false, reason: `array containing ${serialized.reason}` };
      }
      items.push(serialized.code);
    }
    return { ok: true, code: `[${items.join(", ")}]` };
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const ctorName = (value as { constructor?: { name?: string } })
        .constructor?.name ?? "object instance";
      return { ok: false, reason: ctorName };
    }
    const entries: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      const serialized = serializeValue(v);
      if (!serialized.ok) {
        return {
          ok: false,
          reason: `object property "${k}" (${serialized.reason})`,
        };
      }
      const keyCode = VALID_JS_IDENTIFIER.test(k) ? k : JSON.stringify(k);
      entries.push(`${keyCode}: ${serialized.code}`);
    }
    return {
      ok: true,
      code: entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`,
    };
  }
  return { ok: false, reason: typeof value };
}

// ============================================================================
// Change -> forwards() Operation Serialization
// ============================================================================

function needsExplicitFieldForDeprecate(field: FieldState): boolean {
  return (
    field.type === "ForeignKey" ||
    field.type === "OneToOneField" ||
    Boolean(field.options?.dbColumn)
  );
}

function resolveFieldStateColumnName(
  fieldName: string,
  field: FieldState,
): string {
  const dbColumn = field.options?.dbColumn;
  if (typeof dbColumn === "string" && dbColumn.length > 0) {
    return dbColumn;
  }
  if (field.type === "ForeignKey" || field.type === "OneToOneField") {
    return `${fieldName}_id`;
  }
  return fieldName;
}

function resolveModelStateFromProject(
  state: ProjectState | undefined,
  appLabel: string,
  modelName: string,
): ModelState | undefined {
  if (!state) return undefined;
  const exact = state.getModel(`${appLabel}.${modelName}`);
  if (exact) return exact;
  for (const m of state.getModels().values()) {
    if (m.name === modelName) {
      return m;
    }
  }
  return undefined;
}

function serializeChangeOperation(
  change: Change,
  availableModelNames: ReadonlySet<string>,
  fromState?: ProjectState,
  toState?: ProjectState,
): { lines: string[]; imports: string[]; unimplemented?: string } {
  const imports: string[] = [];
  const lines: string[] = [];
  let unimplemented: string | undefined;

  switch (change.type) {
    case "create_model":
      lines.push(`    await schema.createModel(${change.modelName});`);
      break;

    case "delete_model":
      lines.push(`    await schema.deprecateModel(${change.modelName});`);
      break;

    case "add_field": {
      if (change.field.type === "CompositePrimaryKey") {
        lines.push(
          `    // TODO: Adding CompositePrimaryKey ${change.modelName}.${change.fieldName} requires recreating the table or using schema.executeSQL().`,
        );
        unimplemented =
          `add CompositePrimaryKey ${change.modelName}.${change.fieldName}`;
        break;
      }
      const fieldRes = serializeFieldState(change.field, {
        fieldName: `${change.modelName}.${change.fieldName}`,
        availableModelNames,
      });
      imports.push(...fieldRes.imports);
      for (const todo of fieldRes.todos) {
        lines.push(`    // ${todo}`);
      }
      lines.push(
        `    await schema.addField(${change.modelName}, ${
          JSON.stringify(change.fieldName)
        }, ${fieldRes.expression});`,
      );
      break;
    }

    case "remove_field": {
      if (change.field.type === "CompositePrimaryKey") {
        lines.push(
          `    // TODO: Removing CompositePrimaryKey ${change.modelName}.${change.fieldName} requires recreating the table or using schema.executeSQL().`,
        );
        unimplemented =
          `remove CompositePrimaryKey ${change.modelName}.${change.fieldName}`;
        break;
      }
      if (needsExplicitFieldForDeprecate(change.field)) {
        const fieldRes = serializeFieldState(change.field, {
          fieldName: `${change.modelName}.${change.fieldName}`,
          availableModelNames,
        });
        imports.push(...fieldRes.imports);
        for (const todo of fieldRes.todos) {
          lines.push(`    // ${todo}`);
        }
        lines.push(
          `    await schema.deprecateField(${change.modelName}, ${
            JSON.stringify(change.fieldName)
          }, ${fieldRes.expression});`,
        );
      } else {
        lines.push(
          `    await schema.deprecateField(${change.modelName}, ${
            JSON.stringify(change.fieldName)
          });`,
        );
      }
      break;
    }

    case "alter_field": {
      if (
        change.oldField.type === "CompositePrimaryKey" ||
        change.newField.type === "CompositePrimaryKey"
      ) {
        lines.push(
          `    // TODO: Altering CompositePrimaryKey ${change.modelName}.${change.fieldName} requires recreating the table or using schema.executeSQL().`,
        );
        unimplemented =
          `alter CompositePrimaryKey ${change.modelName}.${change.fieldName}`;
        break;
      }
      const fieldRes = serializeFieldState(change.newField, {
        fieldName: `${change.modelName}.${change.fieldName}`,
        availableModelNames,
      });
      imports.push(...fieldRes.imports);
      for (const todo of fieldRes.todos) {
        lines.push(`    // ${todo}`);
      }
      lines.push(
        `    await schema.alterField(${change.modelName}, ${
          JSON.stringify(change.fieldName)
        }, ${fieldRes.expression});`,
      );
      break;
    }

    case "add_index": {
      const fieldsLiteral = `[${
        change.fields.map((f) => JSON.stringify(f)).join(", ")
      }]`;
      const optParts: string[] = [];
      if (change.indexName) {
        optParts.push(`name: ${JSON.stringify(change.indexName)}`);
      }
      if (change.unique) {
        optParts.push(`unique: true`);
      }
      if (optParts.length > 0) {
        lines.push(
          `    await schema.createIndex(${change.modelName}, ${fieldsLiteral}, { ${
            optParts.join(", ")
          } });`,
        );
      } else {
        lines.push(
          `    await schema.createIndex(${change.modelName}, ${fieldsLiteral});`,
        );
      }
      break;
    }

    case "remove_index": {
      lines.push(
        `    await schema.dropIndex(${change.modelName}, ${
          JSON.stringify(change.indexName)
        });`,
      );
      break;
    }

    case "rename_field": {
      lines.push(
        `    // TODO: Rename field ${change.modelName}.${change.oldFieldName} → ${change.newFieldName} (use executeSQL or addField + copy + deprecateField)`,
      );
      unimplemented =
        `rename field ${change.modelName}.${change.oldFieldName} -> ${change.newFieldName}`;
      break;
    }

    case "rename_model": {
      lines.push(
        `    // TODO: Rename model ${change.oldModelName} → ${change.newModelName}`,
      );
      unimplemented =
        `rename model ${change.oldModelName} -> ${change.newModelName}`;
      break;
    }

    case "alter_unique_together": {
      const targetModel = resolveModelStateFromProject(
        toState,
        change.appLabel,
        change.modelName,
      );
      const priorModel = resolveModelStateFromProject(
        fromState,
        change.appLabel,
        change.modelName,
      );

      const fieldColumns: Record<string, string> = {};
      if (priorModel) {
        const referencedFields = new Set<string>();
        for (const tuple of change.oldUniqueTogether) {
          for (const f of tuple) referencedFields.add(f);
        }
        for (const tuple of change.newUniqueTogether) {
          for (const f of tuple) referencedFields.add(f);
        }

        for (const fieldName of referencedFields) {
          if (targetModel?.fields.has(fieldName)) continue;
          const priorField = priorModel.fields.get(fieldName);
          if (!priorField) continue;
          const colName = resolveFieldStateColumnName(fieldName, priorField);
          if (colName !== fieldName) {
            fieldColumns[fieldName] = colName;
          }
        }
      }

      const fieldColumnEntries = Object.entries(fieldColumns);
      if (fieldColumnEntries.length > 0) {
        const optsLiteral = `{ fieldColumns: ${JSON.stringify(fieldColumns)} }`;
        lines.push(
          `    await schema.alterUniqueTogether(${change.modelName}, ${
            JSON.stringify(change.newUniqueTogether)
          }, ${JSON.stringify(change.oldUniqueTogether)}, ${optsLiteral});`,
        );
      } else {
        lines.push(
          `    await schema.alterUniqueTogether(${change.modelName}, ${
            JSON.stringify(change.newUniqueTogether)
          }, ${JSON.stringify(change.oldUniqueTogether)});`,
        );
      }
      break;
    }
  }

  return { lines, imports, unimplemented };
}

// ============================================================================
// Formatting Helpers
// ============================================================================

function buildEmptyMigrationTemplate(params: {
  appLabel: string;
  migrationName: string;
  className: string;
  depsLiteral: string;
  createdAt: string;
}): string {
  const { appLabel, migrationName, className, depsLiteral, createdAt } = params;

  return `/**
 * Migration: ${migrationName}
 *
 * App: ${appLabel}
 * Created: ${createdAt}
 */

import { Migration } from "@alexi/core/db/migrations";
import type {
  MigrationDependency,
  MigrationSchemaEditor,
} from "@alexi/core/db/migrations";

export default class ${className} extends Migration {
  readonly name: string = ${JSON.stringify(migrationName)};
  override dependencies: MigrationDependency[] = ${depsLiteral};

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    // Implement custom schema or data migration operations here
    void schema;
  }

  // backwards() is auto-generated from the forwards() operation log:
  // - createModel  → deprecateModel  |  deprecateModel  → restoreModel
  // - addField     → deprecateField  |  deprecateField  → restoreField
  // - alterField   → restore previous field definition
  // - createIndex  → dropIndex
  // Override backwards() only if forwards() uses schema.executeSQL().
}
`;
}

function buildMigrationClassName(migrationName: string): string {
  const parts = migrationName
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  return `Migration${parts.join("") || "Auto"}`;
}

function formatDependencies(dependencies: MigrationDependency[]): string {
  if (dependencies.length === 0) {
    return "[]";
  }
  const items = dependencies.map((dep) => {
    if (typeof dep === "string") {
      return JSON.stringify(dep);
    }
    return `[${JSON.stringify(dep[0])}, ${JSON.stringify(dep[1])}]`;
  });
  return `[${items.join(", ")}]`;
}

function formatNamedImport(symbols: string[], specifier: string): string {
  const singleLine = `import { ${symbols.join(", ")} } from "${specifier}";`;
  if (singleLine.length <= 80) {
    return singleLine;
  }
  const indented = symbols.map((s) => `  ${s},`).join("\n");
  return `import {\n${indented}\n} from "${specifier}";`;
}
