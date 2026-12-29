/**
 * Base Cache Abstraction
 *
 * Defines the Django-aligned {@link BaseCache} abstract class, key-prefixing
 * helpers, and common option types shared by all Alexi cache backends.
 *
 * 100% pure TypeScript — zero FFI/npm dependencies, zero top-level `await`.
 *
 * @module @alexi/core/cache/base
 */

// =============================================================================
// Constants & Sentinels
// =============================================================================

/**
 * Default cache entry timeout in seconds (5 minutes, matching Django).
 */
export const DEFAULT_CACHE_TIMEOUT = 300;

/**
 * Internal sentinel used to distinguish a cache miss from a cached `null` or
 * `undefined` value.
 */
export const CACHE_MISS: unique symbol = Symbol("alexi.cache.miss");

// =============================================================================
// Types
// =============================================================================

/**
 * Function that constructs the final storage key from the user key, key prefix,
 * and version number.
 *
 * Mirrors Django's `KEY_FUNCTION`.
 */
export type CacheKeyFunction = (
  key: string,
  keyPrefix: string,
  version: number,
) => string;

/**
 * Base configuration options accepted by all {@link BaseCache} backends.
 */
export interface CacheOptions {
  /**
   * Default timeout in seconds for cached items when a method's `timeout`
   * argument is omitted (`undefined`).
   *
   * - Positive number: expire after `N` seconds (fractional seconds supported).
   * - `null`: cache forever (no expiration).
   * - `0`: expire immediately (do not cache).
   *
   * @default 300
   */
  timeout?: number | null;

  /**
   * Prefix prepended to all keys stored by this backend.
   *
   * Useful for isolating keys when multiple applications or cache aliases
   * share the same underlying store (e.g. Deno KV).
   *
   * @default ""
   */
  keyPrefix?: string;

  /**
   * Default version number embedded in constructed keys.
   *
   * Incrementing `version` invalidates all previously cached keys without
   * clearing the store.
   *
   * @default 1
   */
  version?: number;

  /**
   * Custom key construction function.
   *
   * Defaults to {@link defaultKeyFunction} (`${keyPrefix}:${version}:${key}`).
   */
  keyFunction?: CacheKeyFunction;
}

// =============================================================================
// Key Helpers
// =============================================================================

/**
 * Django-compatible default key function: `${keyPrefix}:${version}:${key}`.
 *
 * @param key - User-supplied cache key.
 * @param keyPrefix - Configured backend key prefix.
 * @param version - Key version number.
 * @returns The namespaced storage key.
 */
export function defaultKeyFunction(
  key: string,
  keyPrefix: string,
  version: number,
): string {
  return `${keyPrefix}:${version}:${key}`;
}

// =============================================================================
// BaseCache
// =============================================================================

/**
 * Abstract base class for all Alexi cache backends.
 *
 * Mirrors Django's `django.core.cache.backends.base.BaseCache` with an
 * async-first TypeScript API that works identically across Deno, Deno Deploy,
 * and browser / Service Worker runtimes.
 *
 * Subclasses must implement the core primitives ({@link get}, {@link set},
 * {@link add}, {@link delete}, {@link clear}) and may override bulk or atomic
 * operations ({@link getMany}, {@link setMany}, {@link deleteMany},
 * {@link incr}, {@link hasKey}, {@link touch}, {@link close}) for backend
 * optimizations.
 */
export abstract class BaseCache {
  /** Default timeout in seconds (`null` means never expire). */
  readonly defaultTimeout: number | null;

  /** Prefix automatically applied to all keys. */
  readonly keyPrefix: string;

  /** Default key version number. */
  readonly version: number;

  /** Key construction function. */
  protected readonly _keyFunction: CacheKeyFunction;

  /**
   * Construct a new cache backend with optional timeout, prefix, and version
   * settings.
   *
   * @param options - Common cache backend options.
   */
  constructor(options: CacheOptions = {}) {
    this.defaultTimeout = options.timeout === undefined
      ? DEFAULT_CACHE_TIMEOUT
      : options.timeout;
    this.keyPrefix = options.keyPrefix ?? "";
    this.version = options.version ?? 1;
    this._keyFunction = options.keyFunction ?? defaultKeyFunction;
  }

  /**
   * Build the full prefixed and versioned storage key for `key`.
   *
   * Mirrors Django's `BaseCache.make_key()`.
   *
   * @param key - Unprefixed cache key.
   * @param version - Optional version override (defaults to `this.version`).
   * @returns The transformed key stored in the underlying backend.
   */
  makeKey(key: string, version?: number): string {
    return this._keyFunction(key, this.keyPrefix, version ?? this.version);
  }

  /**
   * Resolve a per-call timeout against {@link defaultTimeout}.
   *
   * - `undefined` -> `this.defaultTimeout`
   * - `null` -> `null` (never expire)
   * - number -> number (seconds; `<= 0` means immediate expiration)
   *
   * @param timeout - Per-call timeout argument.
   * @returns Effective timeout in seconds, or `null` for no expiration.
   */
  protected resolveTimeout(timeout?: number | null): number | null {
    if (timeout === undefined) {
      return this.defaultTimeout;
    }
    return timeout;
  }

  /**
   * Retrieve a value from the cache.
   *
   * Returns `defaultValue` (or `null` when omitted) if the key is missing or
   * expired.
   *
   * @param key - Cache key.
   * @param defaultValue - Fallback value returned on cache miss.
   * @param version - Optional key version override.
   */
  abstract get<T = unknown>(
    key: string,
    defaultValue?: T | null,
    version?: number,
  ): Promise<T | null>;

  /**
   * Store a value in the cache, overwriting any existing entry.
   *
   * @param key - Cache key.
   * @param value - Value to cache.
   * @param timeout - TTL in seconds (`undefined` = backend default,
   *   `null` = never expire, `<= 0` = expire immediately / delete).
   * @param version - Optional key version override.
   */
  abstract set(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<void>;

  /**
   * Store a value in the cache **only** if the key does not already exist (or
   * has expired).
   *
   * @param key - Cache key.
   * @param value - Value to cache.
   * @param timeout - TTL in seconds (`undefined` = backend default,
   *   `null` = never expire, `<= 0` = expire immediately).
   * @param version - Optional key version override.
   * @returns `true` if the value was added, `false` if the key already existed.
   */
  abstract add(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean>;

  /**
   * Delete a key from the cache.
   *
   * @param key - Cache key.
   * @param version - Optional key version override.
   * @returns `true` if an existing entry was removed, `false` otherwise.
   */
  abstract delete(key: string, version?: number): Promise<boolean>;

  /**
   * Remove all entries belonging to this cache backend.
   */
  abstract clear(): Promise<void>;

  /**
   * Fetch a key from the cache, or compute and store `defaultValue` on a miss.
   *
   * If `defaultValue` is a function (sync or async), it is invoked **only** on
   * a cache miss. Uses {@link add} internally to avoid overwriting concurrent
   * writes.
   *
   * @param key - Cache key.
   * @param defaultValue - Value or factory function computed on cache miss.
   * @param timeout - TTL in seconds for newly stored values.
   * @param version - Optional key version override.
   * @returns The cached or newly computed value.
   */
  async getOrSet<T>(
    key: string,
    defaultValue: T | (() => T | Promise<T>),
    timeout?: number | null,
    version?: number,
  ): Promise<T> {
    const existing = await this.get<T | typeof CACHE_MISS>(
      key,
      CACHE_MISS,
      version,
    );
    if (existing !== CACHE_MISS) {
      return existing as T;
    }

    const computed = typeof defaultValue === "function"
      ? await (defaultValue as () => T | Promise<T>)()
      : defaultValue;

    const added = await this.add(key, computed, timeout, version);
    if (!added) {
      const raced = await this.get<T | typeof CACHE_MISS>(
        key,
        CACHE_MISS,
        version,
      );
      if (raced !== CACHE_MISS) {
        return raced as T;
      }
    }

    return computed;
  }

  /**
   * Fetch multiple keys from the cache in one call.
   *
   * Missing or expired keys are omitted from the returned object.
   *
   * @param keys - Iterable of cache keys.
   * @param version - Optional key version override.
   * @returns Mapping of found keys (unprefixed) to their cached values.
   */
  async getMany<T = unknown>(
    keys: Iterable<string>,
    version?: number,
  ): Promise<Record<string, T>> {
    const result: Record<string, T> = {};
    for (const key of keys) {
      const value = await this.get<T | typeof CACHE_MISS>(
        key,
        CACHE_MISS,
        version,
      );
      if (value !== CACHE_MISS) {
        result[key] = value as T;
      }
    }
    return result;
  }

  /**
   * Store multiple key/value pairs in the cache.
   *
   * @param data - Record of key/value pairs to store.
   * @param timeout - TTL in seconds applied to all entries.
   * @param version - Optional key version override.
   */
  async setMany(
    data: Record<string, unknown>,
    timeout?: number | null,
    version?: number,
  ): Promise<void> {
    for (const [key, value] of Object.entries(data)) {
      await this.set(key, value, timeout, version);
    }
  }

  /**
   * Delete multiple keys from the cache.
   *
   * @param keys - Iterable of cache keys to delete.
   * @param version - Optional key version override.
   */
  async deleteMany(
    keys: Iterable<string>,
    version?: number,
  ): Promise<void> {
    for (const key of keys) {
      await this.delete(key, version);
    }
  }

  /**
   * Increment a numeric cache value by `delta` (default `1`).
   *
   * Throws an `Error` if the key does not exist (matching Django's
   * `ValueError`) or a `TypeError` if the cached value is not a number.
   *
   * @param key - Cache key.
   * @param delta - Amount to add (defaults to `1`).
   * @param version - Optional key version override.
   * @returns The updated numeric value.
   */
  async incr(key: string, delta = 1, version?: number): Promise<number> {
    const current = await this.get<unknown>(key, CACHE_MISS, version);
    if (current === CACHE_MISS) {
      throw new Error(`Key "${key}" not found.`);
    }
    if (typeof current !== "number") {
      throw new TypeError(`Cached value for key "${key}" is not a number.`);
    }
    const next = current + delta;
    await this.set(key, next, undefined, version);
    return next;
  }

  /**
   * Decrement a numeric cache value by `delta` (default `1`).
   *
   * Delegates to {@link incr} with `-delta`.
   *
   * @param key - Cache key.
   * @param delta - Amount to subtract (defaults to `1`).
   * @param version - Optional key version override.
   * @returns The updated numeric value.
   */
  decr(key: string, delta = 1, version?: number): Promise<number> {
    return this.incr(key, -delta, version);
  }

  /**
   * Check whether a non-expired entry exists for `key`.
   *
   * @param key - Cache key.
   * @param version - Optional key version override.
   * @returns `true` if the key exists and has not expired.
   */
  async hasKey(key: string, version?: number): Promise<boolean> {
    const val = await this.get<unknown>(key, CACHE_MISS, version);
    return val !== CACHE_MISS;
  }

  /**
   * Update the expiration time of an existing key without altering its value.
   *
   * @param key - Cache key.
   * @param timeout - New TTL in seconds (`undefined` = backend default,
   *   `null` = never expire, `<= 0` = delete immediately).
   * @param version - Optional key version override.
   * @returns `true` if the key existed and was updated, `false` otherwise.
   */
  async touch(
    key: string,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean> {
    const val = await this.get<unknown>(key, CACHE_MISS, version);
    if (val === CACHE_MISS) {
      return false;
    }
    await this.set(key, val, timeout, version);
    return true;
  }

  /**
   * Release any underlying resources held by this backend (e.g. a `Deno.Kv`
   * connection). Safe to call multiple times.
   */
  close(): Promise<void> | void {
    // No-op by default.
  }
}
