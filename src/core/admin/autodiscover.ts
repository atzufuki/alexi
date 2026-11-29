/**
 * Admin autodiscovery for Alexi Admin.
 *
 * Mirrors Django's `django.contrib.admin.autodiscover()` — iterates through
 * every installed app in the central {@link AppRegistry} (`@alexi/core/apps`)
 * and dynamically imports `<appPath>/admin.ts` when present so each app can
 * register its models with the default {@link site} singleton.
 *
 * Called automatically from `AdminConfig.ready()` during two-phase startup.
 *
 * @module @alexi/core/admin/autodiscover
 */

import { fromFileUrl, join, resolve, toFileUrl } from "@std/path";
import { type AppConfig, type AppRegistry, apps } from "../apps/mod.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Options for {@link autodiscover}.
 */
export interface AutodiscoverOptions {
  /**
   * Application registry to scan for installed apps.
   * Defaults to the global `apps` singleton from `@alexi/core/apps`.
   */
  registry?: AppRegistry;

  /**
   * When `true`, re-attempt discovery for apps that were already scanned.
   * @default false
   */
  force?: boolean;

  /**
   * Relative module filename to look for inside each app directory.
   * @default "admin.ts"
   */
  moduleName?: string;

  /**
   * Base working directory used to resolve relative `appPath` entries.
   * Defaults to `Deno.cwd()`.
   */
  cwd?: string;
}

// =============================================================================
// State
// =============================================================================

const _discoveredUrls = new Set<string>();

/**
 * Reset autodiscovery tracking state (useful in tests).
 */
export function resetAutodiscover(): void {
  _discoveredUrls.clear();
}

// =============================================================================
// Helpers
// =============================================================================

function resolveAppDirectory(appConfig: AppConfig, cwd: string): string | null {
  const appPath = appConfig.appPath;
  if (appPath) {
    if (appPath.startsWith("file://")) {
      try {
        return fromFileUrl(appPath);
      } catch {
        return null;
      }
    }
    if (appPath.startsWith("http://") || appPath.startsWith("https://")) {
      // Remote package URLs cannot be probed via Deno.stat
      return null;
    }
    return resolve(cwd, appPath);
  }

  // Fallback convention documented on AppConfig: ./src/<name>
  return resolve(cwd, "src", appConfig.name);
}

async function fileExists(filePath: string): Promise<boolean> {
  if (typeof Deno === "undefined" || typeof Deno.stat !== "function") {
    return false;
  }
  try {
    const info = await Deno.stat(filePath);
    return info.isFile;
  } catch {
    return false;
  }
}

// =============================================================================
// autodiscover()
// =============================================================================

/**
 * Auto-discover and import `admin.ts` modules from all installed applications
 * registered in the central `AppRegistry`.
 *
 * - Missing `admin.ts` files are silently skipped (not every app has admin
 *   registrations).
 * - Errors thrown *inside* an existing `admin.ts` module propagate so broken
 *   admin registrations fail loudly at startup (matching Django).
 * - Safe in browser / Service Worker environments (no-ops when `Deno.stat` is
 *   unavailable).
 * - Idempotent per discovered module URL unless `{ force: true }` is passed.
 *
 * @param options - Optional discovery overrides (primarily for testing).
 * @returns List of `file://` module URLs that were imported during this call.
 */
export async function autodiscover(
  options: AutodiscoverOptions = {},
): Promise<string[]> {
  if (typeof Deno === "undefined" || typeof Deno.stat !== "function") {
    return [];
  }

  const registry = options.registry ?? apps;
  const force = options.force ?? false;
  const moduleName = options.moduleName ?? "admin.ts";
  const cwd = options.cwd ?? Deno.cwd();

  const loaded: string[] = [];

  for (const appConfig of registry.getAppConfigs()) {
    const appDir = resolveAppDirectory(appConfig, cwd);
    if (!appDir) continue;

    const candidatePath = join(appDir, moduleName);
    const candidateUrl = toFileUrl(candidatePath).href;

    if (!force && _discoveredUrls.has(candidateUrl)) {
      continue;
    }

    if (!(await fileExists(candidatePath))) {
      continue;
    }

    // Mark before import? Wait: if import throws, do not mark as discovered so
    // retries after fixing the error still work.
    await import(candidateUrl);
    _discoveredUrls.add(candidateUrl);
    loaded.push(candidateUrl);
  }

  return loaded;
}
