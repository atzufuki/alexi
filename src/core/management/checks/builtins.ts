/**
 * Built-in System Checks for Alexi Core
 *
 * Implements built-in checks for:
 * - Models (`models` tag): duplicate table names, invalid `ModelMeta` fields /
 *   indexes / uniqueTogether, multiple primary keys, `ForeignKey` `SET_NULL`
 *   nullability, unresolved relation references, invalid `CharField.maxLength`.
 * - Settings / Databases / Storages (`settings`, `database`, `files`,
 *   `staticfiles` tags): unconfigured `DATABASES` / `STORAGES`, missing
 *   `default` aliases, trailing slashes on `STATIC_URL` / `MEDIA_URL`.
 * - Deployment Security (`security` tag, `deploy: true`): `DEBUG === true`,
 *   missing/weak `SECRET_KEY`, empty or wildcard `ALLOWED_HOSTS`, missing
 *   `SecurityMiddleware` / `CsrfViewMiddleware`, HSTS, `SECURE_SSL_REDIRECT`,
 *   `SECURE_CONTENT_TYPE_NOSNIFF`, and `SESSION_COOKIE_SECURE`.
 *
 * @module @alexi/core/management/checks/builtins
 */

import { isAbstractModel, Model, ModelRegistry } from "../../db/models/mod.ts";
import type { ModelMeta } from "../../db/models/mod.ts";
import {
  AutoField,
  CharField,
  CompositePrimaryKey,
  ForeignKey,
  ManyToManyField,
  OnDelete,
} from "../../db/fields/mod.ts";
import { isInitialized as isDbInitialized } from "../../db/setup.ts";
import { getStorageAliases } from "../../storage/setup.ts";
import {
  CsrfViewMiddleware,
  SecurityMiddleware,
} from "../../middleware/mod.ts";
import { CheckError, CheckMessage, CheckWarning } from "./messages.ts";
import { CheckRegistry, Tags } from "./registry.ts";
import type { CheckContext } from "./registry.ts";

// =============================================================================
// Constants
// =============================================================================

/** Minimum recommended length for a production `SECRET_KEY` (matches Django). */
const SECRET_KEY_MIN_LENGTH = 50;

/** Minimum unique character count for a production `SECRET_KEY` (matches Django). */
const SECRET_KEY_MIN_UNIQUE_CHARS = 5;

/** Known insecure prefixes used in scaffolded/development secret keys. */
const SECRET_KEY_INSECURE_PREFIXES = [
  "alexi-insecure-",
  "django-insecure-",
];

/** Common placeholder secret keys that must never be used in production. */
const SECRET_KEY_KNOWN_WEAK = new Set([
  "secret",
  "dev-secret",
  "dev-secret-key",
  "changeme",
  "change-me",
  "password",
  "test",
  "testing",
  "insecure",
]);

// =============================================================================
// Model Checks
// =============================================================================

/**
 * Validate concrete ORM models for structural and metadata errors:
 * - `models.E028`: duplicate `dbTable` across multiple models
 * - `models.E026`: multiple fields declaring `primaryKey: true`
 * - `models.E015`: `meta.ordering` references nonexistent or M2M field
 * - `models.E012` / `models.E013`: `meta.indexes` or `meta.uniqueTogether`
 *   references nonexistent, empty, or M2M field
 * - `fields.E121`: `CharField` has invalid `maxLength`
 * - `fields.E300`: `ForeignKey` / `ManyToManyField` has unresolved string model
 * - `fields.E320`: `ForeignKey` specifies `OnDelete.SET_NULL` without `null: true`
 */
export function checkModels(context: CheckContext): CheckMessage[] {
  const messages: CheckMessage[] = [];

  // Collect concrete models (explicit context models when provided, else ModelRegistry)
  const rawModels: Array<new () => Model> = context.models !== null
    ? context.models
    : Array.from(ModelRegistry.instance.getAll().values()).filter(
      (m): m is new () => Model =>
        typeof m === "function" && m.prototype instanceof Model,
    );

  // Deduplicate by constructor and skip abstract models
  const concreteModels: Array<(new () => Model) & typeof Model> = [];
  const seen = new Set<unknown>();
  for (const model of rawModels) {
    if (seen.has(model) || isAbstractModel(model)) continue;
    seen.add(model);
    concreteModels.push(model as (new () => Model) & typeof Model);
  }

  // Known models by name (from provided models + global ModelRegistry)
  const knownModelNames = new Set<string>();
  const knownModelsByName = new Map<string, (new () => Model) & typeof Model>();
  for (const [name, m] of ModelRegistry.instance.getAll().entries()) {
    knownModelNames.add(name);
    if (typeof m === "function" && m.prototype instanceof Model) {
      knownModelsByName.set(name, m as (new () => Model) & typeof Model);
    }
  }
  for (const model of concreteModels) {
    knownModelNames.add(model.name);
    knownModelsByName.set(model.name, model);
  }

  // 1. Check for duplicate table names across concrete models
  const tableToModels = new Map<
    string,
    Array<(new () => Model) & typeof Model>
  >();
  for (const modelClass of concreteModels) {
    const tableName = modelClass.getTableName();
    const list = tableToModels.get(tableName) ?? [];
    list.push(modelClass);
    tableToModels.set(tableName, list);
  }

  for (const [tableName, modelsSharingTable] of tableToModels.entries()) {
    if (modelsSharingTable.length > 1) {
      const names = modelsSharingTable.map((m) => m.name).sort().join(", ");
      messages.push(
        new CheckError(
          `dbTable '${tableName}' is used by multiple models: ${names}.`,
          {
            hint: "Set a unique 'meta.dbTable' on each model.",
            obj: modelsSharingTable[0],
            id: "models.E028",
          },
        ),
      );
    }
  }

  // 2. Per-model field & ModelMeta checks
  for (const modelClass of concreteModels) {
    let instance: Model;
    try {
      instance = new modelClass();
    } catch (err) {
      messages.push(
        new CheckError(
          `Model '${modelClass.name}' could not be instantiated: ${
            err instanceof Error ? err.message : String(err)
          }`,
          {
            obj: modelClass,
            id: "models.E001",
          },
        ),
      );
      continue;
    }

    const fields = instance.getFields();
    const fieldNames = new Set(Object.keys(fields));
    const columnNames = new Set<string>();
    const pkFields: string[] = [];

    for (const [fieldName, field] of Object.entries(fields)) {
      if (field.contributesToColumns()) {
        columnNames.add(field.getColumnName());
      }
      if (field.options.primaryKey) {
        pkFields.push(fieldName);
      }

      // CharField maxLength validation
      if (field instanceof CharField) {
        if (
          typeof field.maxLength !== "number" ||
          !Number.isInteger(field.maxLength) ||
          field.maxLength <= 0
        ) {
          messages.push(
            new CheckError(
              `'CharField' '${fieldName}' must define a positive integer 'maxLength'.`,
              {
                hint:
                  "Pass a positive integer maxLength, e.g. new CharField({ maxLength: 100 }).",
                obj: `${modelClass.name}.${fieldName}`,
                id: "fields.E121",
              },
            ),
          );
        }
      }

      // ForeignKey checks
      if (field instanceof ForeignKey) {
        if (field.onDelete === OnDelete.SET_NULL && !field.options.null) {
          messages.push(
            new CheckError(
              `Field '${fieldName}' specifies 'onDelete: OnDelete.SET_NULL', so it must also set 'null: true'.`,
              {
                hint:
                  "Set 'null: true' on this ForeignKey or choose another OnDelete policy.",
                obj: `${modelClass.name}.${fieldName}`,
                id: "fields.E320",
              },
            ),
          );
        }

        const resolvedTarget = field.getRelatedModel() ??
          (typeof field.relatedModel === "string"
            ? knownModelsByName.get(field.relatedModel)
            : undefined);

        if (
          typeof field.relatedModel === "string" &&
          !resolvedTarget &&
          !knownModelNames.has(field.relatedModel)
        ) {
          messages.push(
            new CheckError(
              `Field '${fieldName}' defines a relation with model '${field.relatedModel}', which is either not installed or is abstract.`,
              {
                hint:
                  "Ensure the related model is imported/registered or pass the model class directly.",
                obj: `${modelClass.name}.${fieldName}`,
                id: "fields.E300",
              },
            ),
          );
        } else if (resolvedTarget) {
          try {
            const targetInst = new resolvedTarget() as Model;
            const targetPk = targetInst.getPrimaryKeyField();
            if (targetPk instanceof CompositePrimaryKey) {
              const targetField = field.toField
                ? targetInst.getFields()[field.toField]
                : undefined;
              const validSingleUniqueTarget = Boolean(
                field.toField &&
                  field.toField !== targetPk.name &&
                  targetField &&
                  !(targetField instanceof CompositePrimaryKey) &&
                  targetField.contributesToColumns() &&
                  targetField.options.unique,
              );
              if (!validSingleUniqueTarget) {
                messages.push(
                  new CheckError(
                    `Field '${fieldName}' cannot reference '${resolvedTarget.name}' because it uses a CompositePrimaryKey (${
                      targetPk.fields.join(", ")
                    }).`,
                    {
                      hint:
                        "ForeignKey targeting a composite primary key is not supported (Django 5.2 limitation). Use a single-column AutoField/UUIDField primary key + meta.uniqueTogether on the target model, or specify 'toField' pointing to a single unique field.",
                      obj: `${modelClass.name}.${fieldName}`,
                      id: "fields.E347",
                    },
                  ),
                );
              }
            }
          } catch {
            // Skip if target model cannot be instantiated
          }
        }
      }

      // ManyToManyField unresolved target & composite PK checks
      if (field instanceof ManyToManyField) {
        const resolvedTarget = field.getRelatedModel() ??
          (typeof field.relatedModel === "string"
            ? knownModelsByName.get(field.relatedModel)
            : undefined);

        if (
          typeof field.relatedModel === "string" &&
          !resolvedTarget &&
          !knownModelNames.has(field.relatedModel)
        ) {
          messages.push(
            new CheckError(
              `Field '${fieldName}' defines a relation with model '${field.relatedModel}', which is either not installed or is abstract.`,
              {
                hint:
                  "Ensure the related model is imported/registered or pass the model class directly.",
                obj: `${modelClass.name}.${fieldName}`,
                id: "fields.E300",
              },
            ),
          );
        } else if (resolvedTarget) {
          try {
            const targetInst = new resolvedTarget() as Model;
            const targetPk = targetInst.getPrimaryKeyField();
            if (targetPk instanceof CompositePrimaryKey) {
              messages.push(
                new CheckError(
                  `ManyToManyField '${fieldName}' cannot reference '${resolvedTarget.name}' because it uses a CompositePrimaryKey (${
                    targetPk.fields.join(", ")
                  }).`,
                  {
                    hint:
                      "ManyToManyField targeting a composite primary key is not supported (Django 5.2 limitation).",
                    obj: `${modelClass.name}.${fieldName}`,
                    id: "fields.E347",
                  },
                ),
              );
            }
          } catch {
            // Skip if target model cannot be instantiated
          }
        }

        if (instance.hasCompositePrimaryKey()) {
          messages.push(
            new CheckError(
              `ManyToManyField '${fieldName}' cannot be defined on '${modelClass.name}' because it uses a CompositePrimaryKey.`,
              {
                hint:
                  "ManyToManyField is not supported on models with a CompositePrimaryKey (Django 5.2 limitation).",
                obj: `${modelClass.name}.${fieldName}`,
                id: "fields.E347",
              },
            ),
          );
        }
      }

      // CompositePrimaryKey constituent field validation
      if (field instanceof CompositePrimaryKey) {
        for (const memberName of field.fields) {
          const memberField = fields[memberName];
          if (!memberField) {
            messages.push(
              new CheckError(
                `CompositePrimaryKey '${fieldName}' refers to nonexistent field '${memberName}'.`,
                {
                  hint: `Available fields on ${modelClass.name}: ${
                    Array.from(fieldNames).filter((n) => n !== fieldName).join(
                      ", ",
                    ) || "(none)"
                  }.`,
                  obj: `${modelClass.name}.${fieldName}`,
                  id: "models.E042",
                },
              ),
            );
          } else if (
            memberField instanceof CompositePrimaryKey ||
            !memberField.contributesToColumns()
          ) {
            messages.push(
              new CheckError(
                `CompositePrimaryKey '${fieldName}' cannot include non-column field '${memberName}' (${memberField.constructor.name}).`,
                {
                  obj: `${modelClass.name}.${fieldName}`,
                  id: "models.E042",
                },
              ),
            );
          } else if (memberField instanceof AutoField) {
            messages.push(
              new CheckError(
                `CompositePrimaryKey '${fieldName}' cannot include AutoField '${memberName}'.`,
                {
                  hint:
                    "Use concrete non-auto fields (e.g. IntegerField, CharField, UUIDField, ForeignKey) in CompositePrimaryKey.",
                  obj: `${modelClass.name}.${fieldName}`,
                  id: "models.E042",
                },
              ),
            );
          } else if (memberField.options.null) {
            messages.push(
              new CheckError(
                `CompositePrimaryKey '${fieldName}' field '${memberName}' cannot have 'null: true'.`,
                {
                  hint:
                    "Remove 'null: true' from fields participating in a CompositePrimaryKey.",
                  obj: `${modelClass.name}.${fieldName}`,
                  id: "models.E042",
                },
              ),
            );
          }
        }
      }
    }

    // Multiple primary keys check
    if (pkFields.length > 1) {
      messages.push(
        new CheckError(
          `The model cannot have more than one field with 'primaryKey: true' (found: ${
            pkFields.join(", ")
          }).`,
          {
            hint: "Keep 'primaryKey: true' on a single primary key field.",
            obj: modelClass,
            id: "models.E026",
          },
        ),
      );
    }

    // Helper to check whether a referenced field name exists on the model
    const hasFieldOrColumn = (name: string): boolean =>
      fieldNames.has(name) || columnNames.has(name);

    const meta = (Object.prototype.hasOwnProperty.call(modelClass, "meta")
      ? modelClass.meta
      : undefined) as ModelMeta | undefined;

    if (!meta) {
      continue;
    }

    // meta.ordering validation
    if (meta.ordering !== undefined) {
      if (!Array.isArray(meta.ordering)) {
        messages.push(
          new CheckError(
            `'meta.ordering' must be an array of field names.`,
            {
              obj: modelClass,
              id: "models.E014",
            },
          ),
        );
      } else {
        for (const rawEntry of meta.ordering) {
          const cleanName = rawEntry.replace(/^[+-]/, "");
          if (!cleanName || !hasFieldOrColumn(cleanName)) {
            messages.push(
              new CheckError(
                `'meta.ordering' refers to the nonexistent field '${rawEntry}'.`,
                {
                  hint: `Available fields on ${modelClass.name}: ${
                    Array.from(fieldNames).join(", ") || "(none)"
                  }.`,
                  obj: modelClass,
                  id: "models.E015",
                },
              ),
            );
          } else if (fields[cleanName] instanceof ManyToManyField) {
            messages.push(
              new CheckError(
                `'meta.ordering' refers to '${rawEntry}', which is a ManyToManyField and cannot be used for ordering.`,
                {
                  obj: modelClass,
                  id: "models.E015",
                },
              ),
            );
          }
        }
      }
    }

    // meta.indexes validation
    if (meta.indexes !== undefined) {
      if (!Array.isArray(meta.indexes)) {
        messages.push(
          new CheckError(
            `'meta.indexes' must be an array of index definitions.`,
            {
              obj: modelClass,
              id: "models.E012",
            },
          ),
        );
      } else {
        for (const indexDef of meta.indexes) {
          if (
            !indexDef ||
            !Array.isArray(indexDef.fields) ||
            indexDef.fields.length === 0
          ) {
            messages.push(
              new CheckError(
                `'meta.indexes' entry '${
                  indexDef?.name ?? "(unnamed)"
                }' must specify at least one field.`,
                {
                  obj: modelClass,
                  id: "models.E012",
                },
              ),
            );
            continue;
          }

          for (const rawField of indexDef.fields) {
            const cleanName = rawField.replace(/^[+-]/, "");
            if (!cleanName || !hasFieldOrColumn(cleanName)) {
              messages.push(
                new CheckError(
                  `'meta.indexes' refers to the nonexistent field '${rawField}'.`,
                  {
                    hint: `Available fields on ${modelClass.name}: ${
                      Array.from(fieldNames).join(", ") || "(none)"
                    }.`,
                    obj: modelClass,
                    id: "models.E012",
                  },
                ),
              );
            } else if (fields[cleanName] instanceof ManyToManyField) {
              messages.push(
                new CheckError(
                  `'meta.indexes' refers to a ManyToManyField '${rawField}', but ManyToManyFields are not permitted in 'meta.indexes'.`,
                  {
                    obj: modelClass,
                    id: "models.E013",
                  },
                ),
              );
            }
          }
        }
      }
    }

    // meta.uniqueTogether validation
    if (meta.uniqueTogether !== undefined) {
      if (!Array.isArray(meta.uniqueTogether)) {
        messages.push(
          new CheckError(
            `'meta.uniqueTogether' must be an array of field-name arrays.`,
            {
              obj: modelClass,
              id: "models.E010",
            },
          ),
        );
      } else {
        for (const tuple of meta.uniqueTogether) {
          if (!Array.isArray(tuple) || tuple.length === 0) {
            messages.push(
              new CheckError(
                `'meta.uniqueTogether' contains an empty field tuple.`,
                {
                  obj: modelClass,
                  id: "models.E012",
                },
              ),
            );
            continue;
          }

          for (const fieldName of tuple) {
            if (!hasFieldOrColumn(fieldName)) {
              messages.push(
                new CheckError(
                  `'meta.uniqueTogether' refers to the nonexistent field '${fieldName}'.`,
                  {
                    hint: `Available fields on ${modelClass.name}: ${
                      Array.from(fieldNames).join(", ") || "(none)"
                    }.`,
                    obj: modelClass,
                    id: "models.E012",
                  },
                ),
              );
            } else if (fields[fieldName] instanceof ManyToManyField) {
              messages.push(
                new CheckError(
                  `'meta.uniqueTogether' refers to a ManyToManyField '${fieldName}', but ManyToManyFields are not permitted in 'meta.uniqueTogether'.`,
                  {
                    obj: modelClass,
                    id: "models.E013",
                  },
                ),
              );
            }
          }
        }
      }
    }
  }

  return messages;
}

// =============================================================================
// Database & Storage Settings Checks
// =============================================================================

/**
 * Validate `DATABASES` configuration in active settings.
 */
export function checkDatabaseSettings(context: CheckContext): CheckMessage[] {
  const settings = context.settings;
  if (!settings) return [];

  const messages: CheckMessage[] = [];
  const databases = settings.DATABASES;
  const keys = databases ? Object.keys(databases) : [];

  if (keys.length === 0 && !isDbInitialized()) {
    messages.push(
      new CheckWarning(
        "No databases are configured in settings.DATABASES.",
        {
          hint:
            "Configure DATABASES = { default: ... } in your settings module.",
          obj: "settings.DATABASES",
          id: "databases.W001",
        },
      ),
    );
  } else if (keys.length > 0 && !("default" in databases!)) {
    messages.push(
      new CheckWarning(
        "settings.DATABASES does not define a 'default' database alias.",
        {
          hint: "Add a 'default' entry to DATABASES in your settings module.",
          obj: "settings.DATABASES",
          id: "databases.W002",
        },
      ),
    );
  }

  return messages;
}

/**
 * Validate `STORAGES` configuration in active settings.
 */
export function checkStorageSettings(context: CheckContext): CheckMessage[] {
  const settings = context.settings;
  if (!settings) return [];

  const messages: CheckMessage[] = [];
  const storagesConfig = settings.STORAGES;
  const legacyStorage = settings.DEFAULT_FILE_STORAGE;
  const storageKeys = storagesConfig
    ? Object.keys(storagesConfig).filter((k) => storagesConfig[k] !== undefined)
    : [];

  if (
    storageKeys.length === 0 &&
    !legacyStorage &&
    getStorageAliases().length === 0
  ) {
    messages.push(
      new CheckWarning(
        "No storage backends are configured in settings.STORAGES.",
        {
          hint:
            "Configure STORAGES = { default: ..., staticfiles: ... } in your settings module.",
          obj: "settings.STORAGES",
          id: "files.W001",
        },
      ),
    );
  } else if (
    storageKeys.length > 0 &&
    !storageKeys.includes("default") &&
    !legacyStorage
  ) {
    messages.push(
      new CheckWarning(
        "settings.STORAGES does not define a 'default' storage alias.",
        {
          hint: "Add a 'default' entry to STORAGES in your settings module.",
          obj: "settings.STORAGES",
          id: "files.W002",
        },
      ),
    );
  }

  if (legacyStorage && !storagesConfig) {
    messages.push(
      new CheckWarning(
        "settings.DEFAULT_FILE_STORAGE is deprecated.",
        {
          hint:
            "Migrate to Django 4.2+ STORAGES = { default: { BACKEND: ... } }.",
          obj: "settings.DEFAULT_FILE_STORAGE",
          id: "files.W003",
        },
      ),
    );
  }

  return messages;
}

/**
 * Validate `STATIC_URL` and `MEDIA_URL` formatting.
 */
export function checkUrlSettings(context: CheckContext): CheckMessage[] {
  const settings = context.settings;
  if (!settings) return [];

  const messages: CheckMessage[] = [];

  if (
    typeof settings.STATIC_URL === "string" &&
    settings.STATIC_URL.length > 0 &&
    !settings.STATIC_URL.endsWith("/")
  ) {
    messages.push(
      new CheckWarning(
        `settings.STATIC_URL ('${settings.STATIC_URL}') should end with a slash ('/').`,
        {
          hint: `Set STATIC_URL = "${settings.STATIC_URL}/".`,
          obj: "settings.STATIC_URL",
          id: "staticfiles.W001",
        },
      ),
    );
  }

  if (
    typeof settings.MEDIA_URL === "string" &&
    settings.MEDIA_URL.length > 0 &&
    !settings.MEDIA_URL.endsWith("/")
  ) {
    messages.push(
      new CheckWarning(
        `settings.MEDIA_URL ('${settings.MEDIA_URL}') should end with a slash ('/').`,
        {
          hint: `Set MEDIA_URL = "${settings.MEDIA_URL}/".`,
          obj: "settings.MEDIA_URL",
          id: "files.W004",
        },
      ),
    );
  }

  return messages;
}

// =============================================================================
// Deployment Security Checks (--deploy)
// =============================================================================

/**
 * Return `true` if `middlewareList` contains `TargetClass` or any subclass of
 * `TargetClass` (which also matches middleware factories like
 * `securityMiddleware(...)` and `csrfMiddleware(...)`).
 */
function hasMiddlewareClass(
  middlewareList: unknown[] | undefined,
  // deno-lint-ignore no-explicit-any
  TargetClass: new (...args: any[]) => unknown,
): boolean {
  if (!Array.isArray(middlewareList)) return false;
  return middlewareList.some((entry) => {
    if (entry === TargetClass) return true;
    if (
      typeof entry === "function" &&
      entry.prototype instanceof TargetClass
    ) {
      return true;
    }
    return false;
  });
}

/**
 * Return `true` if `secretKey` is missing, empty, or fails minimum entropy
 * heuristics for production deployments.
 */
function isWeakSecretKey(
  secretKey: unknown,
): { weak: boolean; reason: string } {
  if (typeof secretKey !== "string" || secretKey.trim().length === 0) {
    return { weak: true, reason: "SECRET_KEY is empty or not set." };
  }
  const trimmed = secretKey.trim();
  const lower = trimmed.toLowerCase();
  if (SECRET_KEY_KNOWN_WEAK.has(lower)) {
    return {
      weak: true,
      reason: "SECRET_KEY uses a well-known placeholder value.",
    };
  }
  for (const prefix of SECRET_KEY_INSECURE_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return {
        weak: true,
        reason:
          `SECRET_KEY starts with the insecure development prefix '${prefix}'.`,
      };
    }
  }
  if (trimmed.length < SECRET_KEY_MIN_LENGTH) {
    return {
      weak: true,
      reason:
        `SECRET_KEY has fewer than ${SECRET_KEY_MIN_LENGTH} characters (got ${trimmed.length}).`,
    };
  }
  const uniqueChars = new Set(trimmed).size;
  if (uniqueChars < SECRET_KEY_MIN_UNIQUE_CHARS) {
    return {
      weak: true,
      reason:
        `SECRET_KEY has fewer than ${SECRET_KEY_MIN_UNIQUE_CHARS} unique characters (got ${uniqueChars}).`,
    };
  }
  return { weak: false, reason: "" };
}

/**
 * Run Django-style production deployment security checks (`--deploy`).
 *
 * Emits warnings for:
 * - `security.W001`: `SecurityMiddleware` missing from `MIDDLEWARE`
 * - `security.W003`: `CsrfViewMiddleware` missing from `MIDDLEWARE`
 * - `security.W004`: `SECURE_HSTS_SECONDS` not set / `<= 0`
 * - `security.W005`: `SECURE_HSTS_INCLUDE_SUBDOMAINS` not `true` when HSTS enabled
 * - `security.W006`: `SECURE_CONTENT_TYPE_NOSNIFF` explicitly disabled
 * - `security.W008`: `SECURE_SSL_REDIRECT` not `true`
 * - `security.W009`: missing or weak `SECRET_KEY`
 * - `security.W012`: `SESSION_COOKIE_SECURE` not `true`
 * - `security.W018`: `DEBUG === true`
 * - `security.W020`: `ALLOWED_HOSTS` empty
 * - `security.W021`: `SECURE_HSTS_PRELOAD` not `true` when HSTS enabled
 * - `security.W025`: `ALLOWED_HOSTS` contains wildcard `"*"`
 */
export function checkSecurityDeploy(context: CheckContext): CheckMessage[] {
  const settings = context.settings;
  if (!settings) return [];

  const messages: CheckMessage[] = [];
  const middleware = settings.MIDDLEWARE ?? [];

  // security.W001 — SecurityMiddleware
  if (!hasMiddlewareClass(middleware, SecurityMiddleware)) {
    messages.push(
      new CheckWarning(
        "You do not have 'SecurityMiddleware' in your MIDDLEWARE so the SECURE_HSTS_SECONDS, SECURE_CONTENT_TYPE_NOSNIFF, SECURE_REFERRER_POLICY, SECURE_SSL_REDIRECT, and ALLOWED_HOSTS checks will not be enforced.",
        {
          hint:
            "Add SecurityMiddleware (from '@alexi/core/middleware') near the top of settings.MIDDLEWARE.",
          obj: "settings.MIDDLEWARE",
          id: "security.W001",
        },
      ),
    );
  }

  // security.W003 — CsrfViewMiddleware
  if (!hasMiddlewareClass(middleware, CsrfViewMiddleware)) {
    messages.push(
      new CheckWarning(
        "You don't appear to be using Alexi's built-in cross-site request forgery protection via the middleware ('CsrfViewMiddleware' is not in your MIDDLEWARE).",
        {
          hint:
            "Add CsrfViewMiddleware (from '@alexi/core/middleware') to settings.MIDDLEWARE.",
          obj: "settings.MIDDLEWARE",
          id: "security.W003",
        },
      ),
    );
  }

  // security.W004 / W005 / W021 — HSTS
  const hstsSeconds = settings.SECURE_HSTS_SECONDS ?? 0;
  if (hstsSeconds <= 0) {
    messages.push(
      new CheckWarning(
        "You have not set a value for the SECURE_HSTS_SECONDS setting. If your entire site is served only over SSL, you may want to consider setting a value and enabling HTTP Strict Transport Security.",
        {
          hint:
            "Set SECURE_HSTS_SECONDS (e.g. 31536000) in production settings once HTTPS is verified.",
          obj: "settings.SECURE_HSTS_SECONDS",
          id: "security.W004",
        },
      ),
    );
  } else {
    if (!settings.SECURE_HSTS_INCLUDE_SUBDOMAINS) {
      messages.push(
        new CheckWarning(
          "You have not set the SECURE_HSTS_INCLUDE_SUBDOMAINS setting to true. Without this, your site is potentially vulnerable to attack via an insecure connection to a subdomain.",
          {
            hint:
              "Set SECURE_HSTS_INCLUDE_SUBDOMAINS = true if all subdomains support HTTPS.",
            obj: "settings.SECURE_HSTS_INCLUDE_SUBDOMAINS",
            id: "security.W005",
          },
        ),
      );
    }
    if (!settings.SECURE_HSTS_PRELOAD) {
      messages.push(
        new CheckWarning(
          "You have not set the SECURE_HSTS_PRELOAD setting to true. Without this, your site cannot be submitted to the browser preload list.",
          {
            hint:
              "Set SECURE_HSTS_PRELOAD = true if you plan to submit your domain for HSTS preloading.",
            obj: "settings.SECURE_HSTS_PRELOAD",
            id: "security.W021",
          },
        ),
      );
    }
  }

  // security.W006 — SECURE_CONTENT_TYPE_NOSNIFF
  if (settings.SECURE_CONTENT_TYPE_NOSNIFF === false) {
    messages.push(
      new CheckWarning(
        "Your SECURE_CONTENT_TYPE_NOSNIFF setting is not set to true, so your pages will not be served with an 'X-Content-Type-Options: nosniff' header.",
        {
          hint: "Set SECURE_CONTENT_TYPE_NOSNIFF = true.",
          obj: "settings.SECURE_CONTENT_TYPE_NOSNIFF",
          id: "security.W006",
        },
      ),
    );
  }

  // security.W008 — SECURE_SSL_REDIRECT
  if (!settings.SECURE_SSL_REDIRECT) {
    messages.push(
      new CheckWarning(
        "Your SECURE_SSL_REDIRECT setting is not set to true. Unless your site should be available over both SSL and non-SSL connections, you may want to either set this setting true or configure a load balancer or reverse-proxy server to redirect all connections to HTTPS.",
        {
          hint: "Set SECURE_SSL_REDIRECT = true in production settings.",
          obj: "settings.SECURE_SSL_REDIRECT",
          id: "security.W008",
        },
      ),
    );
  }

  // security.W009 — SECRET_KEY strength
  const secretCheck = isWeakSecretKey(settings.SECRET_KEY);
  if (secretCheck.weak) {
    messages.push(
      new CheckWarning(
        `Your SECRET_KEY is insecure: ${secretCheck.reason}`,
        {
          hint:
            "Generate a strong random SECRET_KEY of at least 50 characters and load it from an environment variable.",
          obj: "settings.SECRET_KEY",
          id: "security.W009",
        },
      ),
    );
  }

  // security.W012 — SESSION_COOKIE_SECURE
  if (!settings.SESSION_COOKIE_SECURE) {
    messages.push(
      new CheckWarning(
        "SESSION_COOKIE_SECURE is not set to true. Using a secure-only session cookie makes it more difficult for network traffic sniffers to hijack user sessions.",
        {
          hint: "Set SESSION_COOKIE_SECURE = true in production settings.",
          obj: "settings.SESSION_COOKIE_SECURE",
          id: "security.W012",
        },
      ),
    );
  }

  // security.W018 — DEBUG === true
  if (settings.DEBUG === true) {
    messages.push(
      new CheckWarning(
        "You should not have DEBUG set to true in deployment.",
        {
          hint: "Set DEBUG = false in production settings.",
          obj: "settings.DEBUG",
          id: "security.W018",
        },
      ),
    );
  }

  // security.W020 / W025 — ALLOWED_HOSTS
  const allowedHosts = settings.ALLOWED_HOSTS ?? [];
  if (allowedHosts.length === 0) {
    messages.push(
      new CheckWarning(
        "ALLOWED_HOSTS must not be empty in deployment.",
        {
          hint:
            "Set ALLOWED_HOSTS to the list of host/domain names this site serves (e.g. ['example.com']).",
          obj: "settings.ALLOWED_HOSTS",
          id: "security.W020",
        },
      ),
    );
  } else if (allowedHosts.includes("*")) {
    messages.push(
      new CheckWarning(
        "ALLOWED_HOSTS contains '*', which disables Host header validation.",
        {
          hint:
            "Replace '*' with explicit domain names (e.g. ['example.com', '.example.com']).",
          obj: "settings.ALLOWED_HOSTS",
          id: "security.W025",
        },
      ),
    );
  }

  return messages;
}

// =============================================================================
// Built-in Registration Helper
// =============================================================================

/**
 * Register all built-in Alexi system checks onto the given {@link CheckRegistry}.
 */
export function registerBuiltinChecks(registry: CheckRegistry): void {
  registry.register(checkModels, Tags.models);
  registry.register(checkDatabaseSettings, Tags.database, Tags.settings);
  registry.register(checkStorageSettings, Tags.files, Tags.settings);
  registry.register(
    checkUrlSettings,
    Tags.staticfiles,
    Tags.files,
    Tags.settings,
  );
  registry.register(checkSecurityDeploy, Tags.security, { deploy: true });
}
