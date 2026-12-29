/**
 * Shared model discovery utilities for Alexi management commands.
 *
 * Used by `check`, `dumpdata`, and `loaddata` to locate concrete `Model`
 * subclasses from installed apps (`INSTALLED_APPS`) and the global
 * `ModelRegistry`.
 *
 * @module @alexi/core/management/model_discovery
 */

import { apps } from "../apps/mod.ts";
import type { AppConfig } from "../apps/mod.ts";
import { isAbstractModel, Model, ModelRegistry } from "../db/models/mod.ts";
import type { ModelMeta } from "../db/models/mod.ts";
import { toImportUrl } from "./settings_utils.ts";

/**
 * Constructor type for a concrete `Model` subclass.
 */
export type ConcreteModelConstructor = (new () => Model) & typeof Model;

/**
 * Options for {@link discoverAppModels}.
 */
export interface DiscoverModelsOptions {
  /**
   * App configurations to scan for `models.ts` / `models/mod.ts`.
   * Defaults to `apps.getAppConfigs()`.
   */
  appConfigs?: AppConfig[];

  /**
   * Project root directory used to resolve relative `appPath` entries.
   * Defaults to `Deno.cwd()`.
   */
  projectRoot?: string;

  /**
   * Whether to also include concrete models already registered in
   * `ModelRegistry.instance` that were not found via app modules.
   * @default true
   */
  includeRegistry?: boolean;
}

/**
 * Check whether an unknown exported value is a concrete (non-abstract)
 * `Model` subclass constructor.
 */
export function isConcreteModel(
  value: unknown,
): value is ConcreteModelConstructor {
  return (
    typeof value === "function" &&
    value.prototype instanceof Model &&
    !isAbstractModel(value)
  );
}

/**
 * Build candidate module URLs for an app's models module
 * (`<appPath>/models.ts` and `<appPath>/models/mod.ts`).
 */
function buildModelModuleUrls(
  config: AppConfig,
  projectRoot: string,
): string[] {
  const appPath = config.appPath ?? `./src/${config.name}`;
  let baseUrl: string;

  if (
    appPath.startsWith("file://") ||
    appPath.startsWith("https://") ||
    appPath.startsWith("http://")
  ) {
    baseUrl = appPath.endsWith("/") ? appPath : `${appPath}/`;
  } else {
    const rel = appPath.replace(/^\.\//, "").replace(/\/$/, "");
    const absUrl = toImportUrl(`${projectRoot}/${rel}`);
    baseUrl = absUrl.endsWith("/") ? absUrl : `${absUrl}/`;
  }

  return [`${baseUrl}models.ts`, `${baseUrl}models/mod.ts`];
}

/**
 * Discover concrete `Model` subclasses grouped by application label.
 *
 * 1. Scans each installed `AppConfig` for `<appPath>/models.ts` or
 *    `<appPath>/models/mod.ts`.
 * 2. Optionally merges any concrete models already registered in
 *    `ModelRegistry.instance`, grouping them by `model.meta.appLabel`
 *    (defaulting to `"default"`).
 *
 * @param options - Discovery options.
 * @returns Map from `appLabel` to deduplicated array of model constructors.
 */
export async function discoverAppModels(
  options: DiscoverModelsOptions = {},
): Promise<Map<string, ConcreteModelConstructor[]>> {
  const appConfigs = options.appConfigs ?? apps.getAppConfigs();
  const projectRoot = options.projectRoot ?? Deno.cwd();
  const includeRegistry = options.includeRegistry ?? true;

  const modelsMap = new Map<string, ConcreteModelConstructor[]>();
  const seenModels = new Set<ConcreteModelConstructor>();

  const addModel = (label: string, modelClass: ConcreteModelConstructor) => {
    if (seenModels.has(modelClass)) return;
    seenModels.add(modelClass);
    const list = modelsMap.get(label) ?? [];
    list.push(modelClass);
    modelsMap.set(label, list);
  };

  for (const config of appConfigs) {
    const candidateUrls = buildModelModuleUrls(config, projectRoot);
    for (const url of candidateUrls) {
      try {
        const mod = await import(url) as Record<string, unknown>;
        let foundAny = false;
        for (const exported of Object.values(mod)) {
          if (isConcreteModel(exported)) {
            const meta = exported.meta as ModelMeta | undefined;
            const label = meta?.appLabel ?? config.name;
            addModel(label, exported);
            foundAny = true;
          }
        }
        if (foundAny) break;
      } catch {
        // App may not define models.ts / models/mod.ts — skip quietly
      }
    }
  }

  if (includeRegistry) {
    for (const modelClass of ModelRegistry.instance.getAll().values()) {
      if (isConcreteModel(modelClass)) {
        const meta = modelClass.meta as ModelMeta | undefined;
        const label = meta?.appLabel ?? "default";
        addModel(label, modelClass);
      }
    }
  }

  return modelsMap;
}

/**
 * Flatten an `appLabel -> Model[]` map into a deduplicated array of concrete
 * model constructors.
 */
export function flattenDiscoveredModels(
  modelsMap: Map<string, Array<new () => Model>>,
): ConcreteModelConstructor[] {
  const seen = new Set<ConcreteModelConstructor>();
  const result: ConcreteModelConstructor[] = [];

  for (const modelList of modelsMap.values()) {
    for (const modelClass of modelList) {
      if (isConcreteModel(modelClass) && !seen.has(modelClass)) {
        seen.add(modelClass);
        result.push(modelClass);
      }
    }
  }

  return result;
}
