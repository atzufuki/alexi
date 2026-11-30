/**
 * Cache Setup & Django-style `CACHES` Registry
 *
 * Global cache configuration and alias lookup mirroring Django's `CACHES`
 * setting, `django.core.cache.caches`, and the default `django.core.cache.cache`
 * proxy — following the exact same pattern as `@alexi/core/storage`'s
 * `STORAGES` registry.
 *
 * @module @alexi/core/cache/setup
 */

import { conf, isSettingsConfigured } from "../conf.ts";
import { BaseCache } from "./base.ts";
import { MemoryCache } from "./backends/memory.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Django-style `CACHES` alias descriptor object.
 *
 * Mirrors `{ BACKEND: ... }` in Django's `CACHES` dictionary while accepting a
 * pre-constructed {@link BaseCache} instance for TypeScript type safety and
 * bundler tree-shaking.
 */
export interface CacheEntry {
  /** Pre-constructed {@link BaseCache} backend instance. */
  BACKEND: BaseCache;
}

/**
 * Django-style `CACHES` setting shape.
 *
 * Each alias (such as `"default"`, `"sessions"`, or `"throttles"`) accepts
 * either a {@link BaseCache} instance directly or a `{ BACKEND: BaseCache }`
 * descriptor object.
 *
 * @example Direct instances (idiomatic Alexi)
 * ```ts
 * import { DenoKVCache, MemoryCache } from "@alexi/core/cache";
 *
 * export const CACHES = {
 *   default: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
 *   local: new MemoryCache({ maxEntries: 500 }),
 * };
 * ```
 *
 * @example Django dict style
 * ```ts
 * import { DenoKVCache } from "@alexi/core/cache";
 *
 * export const CACHES = {
 *   default: {
 *     BACKEND: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
 *   },
 * };
 * ```
 */
export interface CachesConfig {
  /** Default cache backend (accessed via `cache` or `caches.get("default")`). */
  default?: BaseCache | CacheEntry;
  /** Additional named cache aliases. */
  [alias: string]: BaseCache | CacheEntry | undefined;
}

// =============================================================================
// Global Cache Registry
// =============================================================================

const _caches = new Map<string, BaseCache>();
let _fallbackDefaultCache: MemoryCache | null = null;

/**
 * Resolve a `CachesConfig` entry (either a {@link BaseCache} instance or a
 * `{ BACKEND: BaseCache }` descriptor) to its {@link BaseCache} instance.
 */
function _resolveCacheEntry(
  alias: string,
  entry: BaseCache | CacheEntry,
): BaseCache {
  if (entry instanceof BaseCache) {
    return entry;
  }
  if (
    entry &&
    typeof entry === "object" &&
    "BACKEND" in entry &&
    entry.BACKEND instanceof BaseCache
  ) {
    return entry.BACKEND;
  }
  throw new Error(
    `Invalid cache configuration for alias "${alias}". ` +
      `Expected a BaseCache instance or { BACKEND: BaseCache }.`,
  );
}

/**
 * Lazily resolve an alias from `conf.CACHES` if settings are configured.
 */
function _resolveFromSettings(alias: string): BaseCache | null {
  if (!isSettingsConfigured()) {
    return null;
  }
  const cachesSetting = (conf as Record<string, unknown>).CACHES as
    | CachesConfig
    | undefined;
  if (!cachesSetting || typeof cachesSetting !== "object") {
    return null;
  }
  const entry = cachesSetting[alias];
  if (entry === undefined) {
    return null;
  }
  const backend = _resolveCacheEntry(alias, entry);
  _caches.set(alias, backend);
  return backend;
}

/**
 * Configure one or more named cache backends from a Django-style `CACHES`
 * dictionary.
 *
 * Called automatically by `getHttpApplication()` / `getWorkerApplication()`
 * when `CACHES` is defined in settings.
 *
 * @param config - Dictionary mapping cache aliases (`"default"`, etc.) to
 *   {@link BaseCache} instances or `{ BACKEND: BaseCache }` descriptors.
 */
export function configureCaches(config: CachesConfig): void {
  for (const [alias, entry] of Object.entries(config)) {
    if (entry === undefined) continue;
    const backend = _resolveCacheEntry(alias, entry);
    _caches.set(alias, backend);
    if (alias === "default") {
      _fallbackDefaultCache = null;
    }
  }
}

/**
 * Register a cache backend under an alias (defaults to `"default"`).
 *
 * @param backend - Cache backend instance.
 * @param alias - Cache alias (defaults to `"default"`).
 */
export function setCache(backend: BaseCache, alias = "default"): void {
  _caches.set(alias, backend);
  if (alias === "default") {
    _fallbackDefaultCache = null;
  }
}

/**
 * Retrieve a cache backend by alias (defaults to `"default"`).
 *
 * Resolution order:
 * 1. Explicitly registered cache in the global registry (via
 *    {@link configureCaches} or {@link setCache}).
 * 2. Active `@alexi/core/conf` `CACHES[alias]` setting (lazily resolved).
 * 3. For `"default"` only: a lazily created in-memory {@link MemoryCache}
 *    fallback (matching Django's default `LocMemCache`).
 * 4. For any other unknown alias: throws an `Error`.
 *
 * @param alias - Cache alias (defaults to `"default"`).
 * @returns The resolved {@link BaseCache} instance.
 * @throws {Error} If a non-default alias is not configured.
 */
export function getCache(alias = "default"): BaseCache {
  const existing = _caches.get(alias);
  if (existing) {
    return existing;
  }

  const fromSettings = _resolveFromSettings(alias);
  if (fromSettings) {
    return fromSettings;
  }

  if (alias === "default") {
    if (!_fallbackDefaultCache) {
      _fallbackDefaultCache = new MemoryCache();
    }
    return _fallbackDefaultCache;
  }

  throw new Error(
    `Cache "${alias}" is not configured. ` +
      `Call setCache() / configureCaches() first or configure CACHES in settings.`,
  );
}

/**
 * Check whether a cache alias has been explicitly configured (either via
 * {@link configureCaches}/{@link setCache} or via `CACHES` in `@alexi/core/conf`).
 *
 * @param alias - Cache alias to check (defaults to `"default"`).
 * @returns `true` if explicitly configured.
 */
export function isCacheInitialized(alias = "default"): boolean {
  if (_caches.has(alias)) {
    return true;
  }
  if (isSettingsConfigured()) {
    const cachesSetting = (conf as Record<string, unknown>).CACHES as
      | CachesConfig
      | undefined;
    if (
      cachesSetting &&
      typeof cachesSetting === "object" &&
      cachesSetting[alias] !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Return all explicitly registered cache aliases (including any defined in
 * active `conf.CACHES`).
 */
export function getCacheAliases(): string[] {
  const aliases = new Set<string>(_caches.keys());
  if (isSettingsConfigured()) {
    const cachesSetting = (conf as Record<string, unknown>).CACHES as
      | CachesConfig
      | undefined;
    if (cachesSetting && typeof cachesSetting === "object") {
      for (const [alias, entry] of Object.entries(cachesSetting)) {
        if (entry !== undefined) {
          aliases.add(alias);
        }
      }
    }
  }
  return Array.from(aliases);
}

/**
 * Close all initialized cache backends (for graceful shutdown or tests).
 */
export async function closeCaches(): Promise<void> {
  const seen = new Set<BaseCache>();
  for (const backend of _caches.values()) {
    if (!seen.has(backend)) {
      seen.add(backend);
      await backend.close();
    }
  }
  if (_fallbackDefaultCache && !seen.has(_fallbackDefaultCache)) {
    await _fallbackDefaultCache.close();
  }
}

/**
 * Reset all cache registrations and clear any fallback default cache.
 * Primarily intended for test isolation.
 */
export function resetCaches(): void {
  _caches.clear();
  _fallbackDefaultCache = null;
}

/**
 * Take an internal snapshot of the explicit cache registry (used by
 * `overrideSettings`).
 *
 * @internal
 */
export function getCacheRegistrySnapshot(): Map<string, BaseCache> {
  return new Map(_caches);
}

/**
 * Restore an internal snapshot of the explicit cache registry (used by
 * `overrideSettings`).
 *
 * @internal
 */
export function restoreCacheRegistrySnapshot(
  snapshot: Map<string, BaseCache>,
): void {
  _caches.clear();
  for (const [alias, backend] of snapshot) {
    _caches.set(alias, backend);
  }
  _fallbackDefaultCache = null;
}

// =============================================================================
// Django-style `caches` handler and `cache` default proxy
// =============================================================================

/**
 * Django-style `caches` handler providing alias lookup.
 *
 * Mirrors `django.core.cache.caches`.
 *
 * @example
 * ```ts
 * import { caches } from "@alexi/core/cache";
 *
 * const defaultCache = caches.get("default");
 * const throttleCache = caches.get("throttles");
 * ```
 */
export const caches: {
  /** Retrieve a cache backend by alias (defaults to `"default"`). */
  get(alias?: string): BaseCache;
  /** Check whether an alias is explicitly configured. */
  has(alias: string): boolean;
  /** Return all configured cache aliases. */
  aliases(): string[];
  /** Close all initialized cache backends. */
  closeAll(): Promise<void>;
} = {
  get(alias = "default"): BaseCache {
    return getCache(alias);
  },
  has(alias: string): boolean {
    return isCacheInitialized(alias);
  },
  aliases(): string[] {
    return getCacheAliases();
  },
  async closeAll(): Promise<void> {
    await closeCaches();
  },
};

/**
 * Global proxy to the active `"default"` cache backend.
 *
 * Mirrors `from django.core.cache import cache`. Every operation delegates
 * dynamically to `caches.get("default")`, so reconfiguring `CACHES` (or using
 * `overrideSettings({ CACHES: ... })` in tests) takes effect immediately.
 *
 * @example
 * ```ts
 * import { cache } from "@alexi/core/cache";
 *
 * await cache.set("user:42:profile", { name: "Ada" }, 60);
 * const profile = await cache.get<{ name: string }>("user:42:profile");
 * ```
 */
export const cache: BaseCache = new Proxy(
  {} as BaseCache,
  {
    get(_target, prop: string | symbol) {
      const backend = getCache("default");
      const value = Reflect.get(backend, prop, backend);
      return typeof value === "function" ? value.bind(backend) : value;
    },
  },
);
