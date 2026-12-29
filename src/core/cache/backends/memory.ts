/**
 * In-Memory LRU Cache Backend
 *
 * Pure-TypeScript in-process cache supporting TTL expiration and LRU
 * (`maxEntries`) eviction. Works identically in Deno, Deno Deploy, browsers,
 * and Service Workers with zero timers or external dependencies.
 *
 * @module @alexi/core/cache/backends/memory
 */

import { BaseCache, type CacheOptions } from "../base.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Configuration options for {@link MemoryCache}.
 */
export interface MemoryCacheOptions extends CacheOptions {
  /**
   * Maximum number of entries retained in memory before Least Recently Used
   * (LRU) eviction kicks in.
   *
   * @default 300
   */
  maxEntries?: number;
}

interface MemoryCacheRecord {
  value: unknown;
  /** Epoch milliseconds when this entry expires, or `null` for no expiration. */
  expiresAt: number | null;
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Safely clone objects/arrays so callers mutating returned references cannot
 * corrupt cached values, while leaving primitives untouched and gracefully
 * handling non-cloneable values.
 */
function _cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

// =============================================================================
// MemoryCache
// =============================================================================

/**
 * In-memory LRU + TTL cache backend.
 *
 * Mirrors Django's `LocMemCache` with true O(1) LRU eviction backed by `Map`
 * insertion order and lazy TTL expiration (no background `setInterval` timers).
 *
 * @example
 * ```ts
 * import { MemoryCache } from "@alexi/core/cache";
 *
 * const cache = new MemoryCache({ timeout: 60, maxEntries: 500 });
 * await cache.set("greeting", "hello");
 * const value = await cache.get<string>("greeting");
 * ```
 */
export class MemoryCache extends BaseCache {
  /** Maximum number of entries retained before LRU eviction. */
  readonly maxEntries: number;

  private readonly _store: Map<string, MemoryCacheRecord> = new Map();

  /**
   * Create a new {@link MemoryCache}.
   *
   * @param options - Timeout, prefix, version, and `maxEntries` options.
   */
  constructor(options: MemoryCacheOptions = {}) {
    super(options);
    this.maxEntries = options.maxEntries ?? 300;
  }

  /**
   * Number of currently non-expired entries stored in this cache.
   */
  get size(): number {
    this._pruneExpired();
    return this._store.size;
  }

  private _isExpired(record: MemoryCacheRecord, now = Date.now()): boolean {
    return record.expiresAt !== null && now >= record.expiresAt;
  }

  private _pruneExpired(now = Date.now()): void {
    for (const [key, record] of this._store) {
      if (this._isExpired(record, now)) {
        this._store.delete(key);
      }
    }
  }

  private _computeExpiresAt(timeout?: number | null): {
    immediate: boolean;
    expiresAt: number | null;
  } {
    const resolved = this.resolveTimeout(timeout);
    if (resolved === null) {
      return { immediate: false, expiresAt: null };
    }
    if (resolved <= 0) {
      return { immediate: true, expiresAt: 0 };
    }
    return {
      immediate: false,
      expiresAt: Date.now() + resolved * 1000,
    };
  }

  private _setInternal(
    fullKey: string,
    value: unknown,
    expiresAt: number | null,
  ): void {
    // Delete first so re-insertion refreshes LRU recency.
    this._store.delete(fullKey);

    if (this.maxEntries <= 0) {
      return;
    }

    if (this._store.size >= this.maxEntries) {
      this._pruneExpired();
      while (this._store.size >= this.maxEntries) {
        const oldestKey = this._store.keys().next().value;
        if (oldestKey === undefined) break;
        this._store.delete(oldestKey);
      }
    }

    this._store.set(fullKey, {
      value: _cloneValue(value),
      expiresAt,
    });
  }

  /** @inheritdoc */
  override get<T = unknown>(
    key: string,
    defaultValue?: T | null,
    version?: number,
  ): Promise<T | null> {
    const fullKey = this.makeKey(key, version);
    const record = this._store.get(fullKey);
    if (!record) {
      return Promise.resolve(
        (defaultValue === undefined ? null : defaultValue) as T | null,
      );
    }

    if (this._isExpired(record)) {
      this._store.delete(fullKey);
      return Promise.resolve(
        (defaultValue === undefined ? null : defaultValue) as T | null,
      );
    }

    // Touch LRU order: move accessed key to the most-recently-used tail.
    this._store.delete(fullKey);
    this._store.set(fullKey, record);

    return Promise.resolve(_cloneValue(record.value) as T);
  }

  /** @inheritdoc */
  override set(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<void> {
    const fullKey = this.makeKey(key, version);
    const { immediate, expiresAt } = this._computeExpiresAt(timeout);
    if (immediate) {
      this._store.delete(fullKey);
      return Promise.resolve();
    }
    this._setInternal(fullKey, value, expiresAt);
    return Promise.resolve();
  }

  /** @inheritdoc */
  override add(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean> {
    const fullKey = this.makeKey(key, version);
    const existing = this._store.get(fullKey);
    if (existing) {
      if (!this._isExpired(existing)) {
        return Promise.resolve(false);
      }
      this._store.delete(fullKey);
    }

    const { immediate, expiresAt } = this._computeExpiresAt(timeout);
    if (!immediate) {
      this._setInternal(fullKey, value, expiresAt);
    }
    return Promise.resolve(true);
  }

  /** @inheritdoc */
  override delete(key: string, version?: number): Promise<boolean> {
    const fullKey = this.makeKey(key, version);
    const existing = this._store.get(fullKey);
    if (!existing) {
      return Promise.resolve(false);
    }
    const expired = this._isExpired(existing);
    this._store.delete(fullKey);
    return Promise.resolve(!expired);
  }

  /** @inheritdoc */
  override hasKey(key: string, version?: number): Promise<boolean> {
    const fullKey = this.makeKey(key, version);
    const record = this._store.get(fullKey);
    if (!record) {
      return Promise.resolve(false);
    }
    if (this._isExpired(record)) {
      this._store.delete(fullKey);
      return Promise.resolve(false);
    }
    return Promise.resolve(true);
  }

  /** @inheritdoc */
  override incr(
    key: string,
    delta = 1,
    version?: number,
  ): Promise<number> {
    const fullKey = this.makeKey(key, version);
    const record = this._store.get(fullKey);
    if (!record || this._isExpired(record)) {
      if (record) this._store.delete(fullKey);
      return Promise.reject(new Error(`Key "${key}" not found.`));
    }
    if (typeof record.value !== "number") {
      return Promise.reject(
        new TypeError(`Cached value for key "${key}" is not a number.`),
      );
    }

    const next = record.value + delta;
    record.value = next;
    // Refresh LRU order while preserving original expiresAt.
    this._store.delete(fullKey);
    this._store.set(fullKey, record);
    return Promise.resolve(next);
  }

  /** @inheritdoc */
  override touch(
    key: string,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean> {
    const fullKey = this.makeKey(key, version);
    const record = this._store.get(fullKey);
    if (!record || this._isExpired(record)) {
      if (record) this._store.delete(fullKey);
      return Promise.resolve(false);
    }

    const { immediate, expiresAt } = this._computeExpiresAt(timeout);
    if (immediate) {
      this._store.delete(fullKey);
      return Promise.resolve(true);
    }

    record.expiresAt = expiresAt;
    this._store.delete(fullKey);
    this._store.set(fullKey, record);
    return Promise.resolve(true);
  }

  /** @inheritdoc */
  override clear(): Promise<void> {
    this._store.clear();
    return Promise.resolve();
  }
}
