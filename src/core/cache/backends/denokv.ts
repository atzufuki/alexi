/**
 * Deno KV Distributed Cache Backend
 *
 * Pure-TypeScript distributed cache backed by Deno's built-in KV store
 * (`Deno.openKv`), using native `expireIn` TTLs and optimistic atomic
 * transactions for `add()` and `incr()`. Ideal for multi-isolate Deno Deploy
 * deployments.
 *
 * Requires `--unstable-kv` when running locally with Deno. Zero top-level
 * `await` and zero external dependencies — safe to import in browser/SW
 * bundles as long as it is not instantiated at runtime without `Deno.openKv`.
 *
 * @module @alexi/core/cache/backends/denokv
 */

import { BaseCache, type CacheOptions } from "../base.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Minimal Deno KV atomic operation surface used by {@link DenoKVCache}.
 */
export interface DenoKvAtomicLike {
  /** Add an optimistic concurrency check on a key's versionstamp. */
  check(
    ...checks: Array<{ key: readonly unknown[]; versionstamp: string | null }>
  ): DenoKvAtomicLike;
  /** Queue a key/value write with optional `expireIn` TTL (ms). */
  set(
    key: readonly unknown[],
    value: unknown,
    options?: { expireIn?: number },
  ): DenoKvAtomicLike;
  /** Commit the atomic operation. */
  commit(): Promise<{ ok: boolean; versionstamp?: string }>;
}

/**
 * Minimal `Deno.Kv` interface required by {@link DenoKVCache}.
 *
 * Compatible with `Deno.Kv` instances returned by `Deno.openKv()` as well as
 * lightweight test doubles.
 */
export interface DenoKvCacheStoreLike {
  /** Read a single key from Deno KV. */
  get<T>(key: readonly string[]): Promise<{
    key: readonly unknown[];
    value: T | null;
    versionstamp: string | null;
  }>;
  /** Optional batch read (up to 10 keys per call on native `Deno.Kv`). */
  getMany?(keys: readonly (readonly string[])[]): Promise<
    Array<{
      key: readonly unknown[];
      value: unknown;
      versionstamp: string | null;
    }>
  >;
  /** Write a key/value pair with optional `expireIn` TTL (milliseconds). */
  set(
    key: readonly string[],
    value: unknown,
    options?: { expireIn?: number },
  ): Promise<{ ok: boolean; versionstamp: string }>;
  /** Delete a key from Deno KV. */
  delete(key: readonly unknown[]): Promise<void>;
  /** List keys under a prefix. */
  list<T>(selector: { prefix: readonly string[] }): AsyncIterableIterator<{
    key: readonly unknown[];
    value: T;
    versionstamp: string;
  }>;
  /** Optional atomic transaction builder for concurrency-safe `add` / `incr`. */
  atomic?(): DenoKvAtomicLike;
  /** Close the KV connection. */
  close(): void;
}

/**
 * Configuration options for {@link DenoKVCache}.
 */
export interface DenoKVCacheOptions extends CacheOptions {
  /**
   * Optional path passed to `Deno.openKv(path)` (e.g. `":memory:"` or
   * `"./data/cache.kv"`). Ignored when `kv` is supplied directly.
   */
  path?: string;

  /**
   * Pre-opened `Deno.Kv` instance to reuse. The caller remains responsible for
   * closing it when supplied directly.
   */
  kv?: DenoKvCacheStoreLike;

  /**
   * Top-level Deno KV key prefix namespace.
   *
   * @default ["alexi_cache"]
   */
  namespace?: readonly string[];
}

interface DenoKVCacheRecord {
  value: unknown;
  /** Epoch milliseconds when this entry expires, or `null` for no expiration. */
  expiresAt: number | null;
}

const DENO_KV_GET_MANY_BATCH_SIZE = 10;
const MAX_ATOMIC_RETRIES = 8;

// =============================================================================
// DenoKVCache
// =============================================================================

/**
 * Distributed cache backend powered by Deno KV (`Deno.openKv`) with native
 * `expireIn` TTL support and atomic `add()` / `incr()` operations.
 *
 * @example
 * ```ts
 * import { DenoKVCache } from "@alexi/core/cache";
 *
 * export const CACHES = {
 *   default: new DenoKVCache({ keyPrefix: "myapp", timeout: 300 }),
 * };
 * ```
 */
export class DenoKVCache extends BaseCache {
  private readonly _path?: string;
  private readonly _namespace: readonly string[];
  private _kv: DenoKvCacheStoreLike | null;
  private _openedByUs = false;

  /**
   * Create a new {@link DenoKVCache}.
   *
   * Opening `Deno.openKv()` is deferred lazily until the first cache operation
   * so there is zero top-level `await`.
   *
   * @param options - Deno KV and common cache options.
   */
  constructor(options: DenoKVCacheOptions = {}) {
    super(options);
    this._path = options.path;
    this._namespace = options.namespace ?? ["alexi_cache"];
    this._kv = options.kv ?? null;
  }

  private async _getKv(): Promise<DenoKvCacheStoreLike> {
    if (this._kv) return this._kv;
    const denoGlobal = globalThis as unknown as {
      Deno?: { openKv?: (path?: string) => Promise<DenoKvCacheStoreLike> };
    };
    if (typeof denoGlobal.Deno?.openKv !== "function") {
      throw new Error(
        "DenoKVCache requires Deno.openKv (run with --unstable-kv).",
      );
    }
    this._kv = await denoGlobal.Deno.openKv(this._path);
    this._openedByUs = true;
    return this._kv;
  }

  /**
   * Build the Deno KV key tuple.
   *
   * Including `this.keyPrefix` as its own tuple segment ensures `clear()` only
   * clears entries belonging to this backend's prefix even when multiple
   * `DenoKVCache` instances share a single `Deno.Kv` store.
   */
  private _kvKey(key: string, version?: number): readonly string[] {
    return [...this._namespace, this.keyPrefix, this.makeKey(key, version)];
  }

  private _isExpired(record: DenoKVCacheRecord, now = Date.now()): boolean {
    return record.expiresAt !== null && now >= record.expiresAt;
  }

  private _buildWrite(
    value: unknown,
    timeout?: number | null,
  ): {
    immediate: boolean;
    record: DenoKVCacheRecord;
    setOptions?: { expireIn?: number };
  } {
    const resolved = this.resolveTimeout(timeout);
    if (resolved === null) {
      return {
        immediate: false,
        record: { value, expiresAt: null },
        setOptions: undefined,
      };
    }
    if (resolved <= 0) {
      return {
        immediate: true,
        record: { value, expiresAt: 0 },
        setOptions: undefined,
      };
    }
    const ttlMs = Math.max(1, Math.round(resolved * 1000));
    return {
      immediate: false,
      record: { value, expiresAt: Date.now() + ttlMs },
      setOptions: { expireIn: ttlMs },
    };
  }

  /** @inheritdoc */
  override async get<T = unknown>(
    key: string,
    defaultValue?: T | null,
    version?: number,
  ): Promise<T | null> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);
    const entry = await kv.get<DenoKVCacheRecord>(kvKey);

    if (entry.value === null) {
      return (defaultValue === undefined ? null : defaultValue) as T | null;
    }

    if (this._isExpired(entry.value)) {
      await kv.delete(kvKey);
      return (defaultValue === undefined ? null : defaultValue) as T | null;
    }

    return entry.value.value as T;
  }

  /** @inheritdoc */
  override async set(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<void> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);
    const { immediate, record, setOptions } = this._buildWrite(value, timeout);

    if (immediate) {
      await kv.delete(kvKey);
      return;
    }

    await kv.set(kvKey, record, setOptions);
  }

  /** @inheritdoc */
  override async add(
    key: string,
    value: unknown,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);
    const existing = await kv.get<DenoKVCacheRecord>(kvKey);

    if (existing.value !== null && !this._isExpired(existing.value)) {
      return false;
    }

    const { immediate, record, setOptions } = this._buildWrite(value, timeout);
    if (immediate) {
      if (existing.value !== null) {
        await kv.delete(kvKey);
      }
      return true;
    }

    if (typeof kv.atomic === "function") {
      const res = await kv
        .atomic()
        .check({ key: kvKey, versionstamp: existing.versionstamp })
        .set(kvKey, record, setOptions)
        .commit();
      return res.ok;
    }

    await kv.set(kvKey, record, setOptions);
    return true;
  }

  /** @inheritdoc */
  override async delete(key: string, version?: number): Promise<boolean> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);
    const existing = await kv.get<DenoKVCacheRecord>(kvKey);
    if (existing.value === null) {
      return false;
    }
    const expired = this._isExpired(existing.value);
    await kv.delete(kvKey);
    return !expired;
  }

  /** @inheritdoc */
  override async getMany<T = unknown>(
    keys: Iterable<string>,
    version?: number,
  ): Promise<Record<string, T>> {
    const keyList = Array.from(keys);
    if (keyList.length === 0) return {};

    const kv = await this._getKv();
    const result: Record<string, T> = {};
    const now = Date.now();

    if (typeof kv.getMany === "function") {
      for (let i = 0; i < keyList.length; i += DENO_KV_GET_MANY_BATCH_SIZE) {
        const batchKeys = keyList.slice(i, i + DENO_KV_GET_MANY_BATCH_SIZE);
        const kvKeys = batchKeys.map((k) => this._kvKey(k, version));
        const entries = await kv.getMany(kvKeys);

        for (let j = 0; j < batchKeys.length; j++) {
          const entry = entries[j];
          const record = entry?.value as DenoKVCacheRecord | null | undefined;
          if (!record) continue;
          if (this._isExpired(record, now)) {
            await kv.delete(kvKeys[j]);
            continue;
          }
          result[batchKeys[j]] = record.value as T;
        }
      }
      return result;
    }

    const entries = await Promise.all(
      keyList.map(async (k) => {
        const kvKey = this._kvKey(k, version);
        const entry = await kv.get<DenoKVCacheRecord>(kvKey);
        return { k, kvKey, entry };
      }),
    );

    for (const { k, kvKey, entry } of entries) {
      if (entry.value === null) continue;
      if (this._isExpired(entry.value, now)) {
        await kv.delete(kvKey);
        continue;
      }
      result[k] = entry.value.value as T;
    }

    return result;
  }

  /** @inheritdoc */
  override async setMany(
    data: Record<string, unknown>,
    timeout?: number | null,
    version?: number,
  ): Promise<void> {
    const entries = Object.entries(data);
    if (entries.length === 0) return;

    await Promise.all(
      entries.map(([key, value]) => this.set(key, value, timeout, version)),
    );
  }

  /** @inheritdoc */
  override async deleteMany(
    keys: Iterable<string>,
    version?: number,
  ): Promise<void> {
    const kv = await this._getKv();
    const keyList = Array.from(keys);
    await Promise.all(
      keyList.map((key) => kv.delete(this._kvKey(key, version))),
    );
  }

  /** @inheritdoc */
  override async incr(
    key: string,
    delta = 1,
    version?: number,
  ): Promise<number> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);

    for (let attempt = 0; attempt < MAX_ATOMIC_RETRIES; attempt++) {
      const existing = await kv.get<DenoKVCacheRecord>(kvKey);
      const now = Date.now();

      if (existing.value === null || this._isExpired(existing.value, now)) {
        if (existing.value !== null) {
          await kv.delete(kvKey);
        }
        throw new Error(`Key "${key}" not found.`);
      }

      if (typeof existing.value.value !== "number") {
        throw new TypeError(`Cached value for key "${key}" is not a number.`);
      }

      const next = existing.value.value + delta;
      const expiresAt = existing.value.expiresAt;
      let setOptions: { expireIn?: number } | undefined;

      if (expiresAt !== null) {
        const remainingMs = expiresAt - now;
        if (remainingMs <= 0) {
          await kv.delete(kvKey);
          throw new Error(`Key "${key}" not found.`);
        }
        setOptions = { expireIn: Math.max(1, remainingMs) };
      }

      const nextRecord: DenoKVCacheRecord = { value: next, expiresAt };

      if (typeof kv.atomic === "function") {
        const res = await kv
          .atomic()
          .check({ key: kvKey, versionstamp: existing.versionstamp })
          .set(kvKey, nextRecord, setOptions)
          .commit();
        if (res.ok) {
          return next;
        }
        continue;
      }

      await kv.set(kvKey, nextRecord, setOptions);
      return next;
    }

    throw new Error(
      `Failed to atomically increment cache key "${key}" due to contention.`,
    );
  }

  /** @inheritdoc */
  override async touch(
    key: string,
    timeout?: number | null,
    version?: number,
  ): Promise<boolean> {
    const kv = await this._getKv();
    const kvKey = this._kvKey(key, version);
    const existing = await kv.get<DenoKVCacheRecord>(kvKey);

    if (existing.value === null || this._isExpired(existing.value)) {
      if (existing.value !== null) {
        await kv.delete(kvKey);
      }
      return false;
    }

    const { immediate, record, setOptions } = this._buildWrite(
      existing.value.value,
      timeout,
    );
    if (immediate) {
      await kv.delete(kvKey);
      return true;
    }

    await kv.set(kvKey, record, setOptions);
    return true;
  }

  /** @inheritdoc */
  override async clear(): Promise<void> {
    const kv = await this._getKv();
    const prefix = [...this._namespace, this.keyPrefix];
    for await (const entry of kv.list<DenoKVCacheRecord>({ prefix })) {
      await kv.delete(entry.key);
    }
  }

  /**
   * Close the underlying `Deno.Kv` connection if it was opened by this
   * instance. Safe to call multiple times.
   */
  override close(): void {
    if (this._kv && this._openedByUs) {
      this._kv.close();
      this._kv = null;
      this._openedByUs = false;
    }
  }
}
