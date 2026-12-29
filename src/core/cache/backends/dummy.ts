/**
 * Dummy (No-Op) Cache Backend
 *
 * Implements the full {@link BaseCache} interface without storing any data.
 * Useful in local development and test suites where caching should be disabled
 * without changing application code.
 *
 * Mirrors Django's `django.core.cache.backends.dummy.DummyCache`.
 *
 * @module @alexi/core/cache/backends/dummy
 */

import { BaseCache, type CacheOptions } from "../base.ts";

/**
 * No-op cache backend that never stores entries.
 *
 * - `get()` always returns `defaultValue` (or `null`).
 * - `set()`, `setMany()`, `deleteMany()`, `clear()` are no-ops.
 * - `add()` always returns `true` (matching Django's `DummyCache`).
 * - `delete()`, `hasKey()`, `touch()` always return `false`.
 * - `incr()` / `decr()` throw a key-not-found error.
 * - `getOrSet()` always computes and returns `defaultValue`.
 *
 * @example
 * ```ts
 * import { DummyCache } from "@alexi/core/cache";
 *
 * export const CACHES = {
 *   default: new DummyCache(),
 * };
 * ```
 */
export class DummyCache extends BaseCache {
  /**
   * Create a new {@link DummyCache}.
   *
   * @param options - Optional cache options (preserved for interface parity).
   */
  constructor(options: CacheOptions = {}) {
    super(options);
  }

  /** @inheritdoc */
  override get<T = unknown>(
    _key: string,
    defaultValue?: T | null,
    _version?: number,
  ): Promise<T | null> {
    return Promise.resolve(
      (defaultValue === undefined ? null : defaultValue) as T | null,
    );
  }

  /** @inheritdoc */
  override set(
    _key: string,
    _value: unknown,
    _timeout?: number | null,
    _version?: number,
  ): Promise<void> {
    return Promise.resolve();
  }

  /** @inheritdoc */
  override add(
    _key: string,
    _value: unknown,
    _timeout?: number | null,
    _version?: number,
  ): Promise<boolean> {
    return Promise.resolve(true);
  }

  /** @inheritdoc */
  override delete(_key: string, _version?: number): Promise<boolean> {
    return Promise.resolve(false);
  }

  /** @inheritdoc */
  override getMany<T = unknown>(
    _keys: Iterable<string>,
    _version?: number,
  ): Promise<Record<string, T>> {
    return Promise.resolve({});
  }

  /** @inheritdoc */
  override setMany(
    _data: Record<string, unknown>,
    _timeout?: number | null,
    _version?: number,
  ): Promise<void> {
    return Promise.resolve();
  }

  /** @inheritdoc */
  override deleteMany(
    _keys: Iterable<string>,
    _version?: number,
  ): Promise<void> {
    return Promise.resolve();
  }

  /** @inheritdoc */
  override hasKey(_key: string, _version?: number): Promise<boolean> {
    return Promise.resolve(false);
  }

  /** @inheritdoc */
  override incr(
    key: string,
    _delta = 1,
    _version?: number,
  ): Promise<number> {
    return Promise.reject(new Error(`Key "${key}" not found.`));
  }

  /** @inheritdoc */
  override touch(
    _key: string,
    _timeout?: number | null,
    _version?: number,
  ): Promise<boolean> {
    return Promise.resolve(false);
  }

  /** @inheritdoc */
  override clear(): Promise<void> {
    return Promise.resolve();
  }
}
