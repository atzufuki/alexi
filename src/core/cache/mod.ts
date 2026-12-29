/**
 * Alexi's Django-aligned caching framework (`@alexi/core/cache`).
 *
 * Provides:
 * - {@link BaseCache} abstract interface with TTL (`timeout`), key prefixing,
 *   versioning, bulk operations (`getMany`, `setMany`, `deleteMany`), atomic
 *   counters (`incr`, `decr`), and `getOrSet()`.
 * - Django-style `CACHES` registry: {@link configureCaches}, {@link caches},
 *   and the default {@link cache} proxy (mirroring `STORAGES`).
 * - Pure-TypeScript built-in backends (zero FFI/npm deps, zero top-level
 *   `await`):
 *   - {@link MemoryCache} (LRU `maxEntries` + TTL expiration)
 *   - {@link DenoKVCache} (distributed edge caching via `Deno.Kv` `expireIn`)
 *   - {@link DummyCache} (no-op backend for development and testing)
 * - View & middleware caching helpers: {@link cachePage}, {@link cacheControl},
 *   {@link neverCache}, {@link patchCacheControl}, and {@link CacheMiddleware}.
 *
 * @module @alexi/core/cache
 *
 * @example Configure CACHES in settings and use the default cache proxy
 * ```ts
 * import { cache, configureCaches, MemoryCache } from "@alexi/core/cache";
 *
 * configureCaches({
 *   default: new MemoryCache({ timeout: 300, maxEntries: 500 }),
 * });
 *
 * await cache.set("answer", 42, 60);
 * const value = await cache.get<number>("answer"); // 42
 * ```
 */

// Base cache abstraction & key helpers
export {
  BaseCache,
  CACHE_MISS,
  DEFAULT_CACHE_TIMEOUT,
  defaultKeyFunction,
} from "./base.ts";
export type { CacheKeyFunction, CacheOptions } from "./base.ts";

// Built-in pure-TS backends
export { MemoryCache } from "./backends/memory.ts";
export type { MemoryCacheOptions } from "./backends/memory.ts";

export { DenoKVCache } from "./backends/denokv.ts";
export type {
  DenoKvAtomicLike,
  DenoKVCacheOptions,
  DenoKvCacheStoreLike,
} from "./backends/denokv.ts";

export { DummyCache } from "./backends/dummy.ts";

// CACHES registry & default proxy
export {
  cache,
  caches,
  closeCaches,
  configureCaches,
  getCache,
  getCacheAliases,
  isCacheInitialized,
  resetCaches,
  setCache,
} from "./setup.ts";
export type { CacheEntry, CachesConfig } from "./setup.ts";

// View decorators & site-wide middleware
export {
  cacheControl,
  CacheMiddleware,
  cachePage,
  neverCache,
  parseCacheControl,
  patchCacheControl,
} from "./decorators.ts";
export type {
  CacheControlDirectives,
  CacheMiddlewareOptions,
  CachePageOptions,
} from "./decorators.ts";
