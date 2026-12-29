/**
 * Deno KV session backend for Alexi.
 *
 * Persists server-side sessions in Deno's built-in KV store (`Deno.openKv`),
 * supporting automatic key expiration (`expireIn`) and zero external
 * dependencies. Works on Deno and Deno Deploy.
 *
 * Requires `--unstable-kv` when running locally with Deno.
 *
 * @module @alexi/core/sessions/backends/denokv
 */

import type { SessionData, SessionRecord, SessionStore } from "../types.ts";

/**
 * Minimal Deno KV surface needed by {@link DenoKVSessionBackend}.
 */
export interface DenoKvLike {
  get<T>(key: readonly string[]): Promise<{
    key: readonly unknown[];
    value: T | null;
    versionstamp: string | null;
  }>;
  set(
    key: readonly string[],
    value: unknown,
    options?: { expireIn?: number },
  ): Promise<{ ok: boolean; versionstamp: string }>;
  delete(key: readonly unknown[]): Promise<void>;
  list<T>(
    selector: {
      prefix: readonly string[];
    },
  ): AsyncIterableIterator<{
    key: readonly unknown[];
    value: T;
    versionstamp: string;
  }>;
  close(): void;
}

/**
 * Configuration options for {@link DenoKVSessionBackend}.
 */
export interface DenoKVSessionOptions {
  /**
   * Optional path passed to `Deno.openKv(path)` (e.g. `":memory:"` or
   * `"./data/sessions.kv"`). Ignored when `kv` is supplied directly.
   */
  path?: string;

  /**
   * Pre-opened `Deno.Kv` instance to reuse (the caller remains responsible for
   * closing it).
   */
  kv?: DenoKvLike;

  /**
   * Key prefix namespace in Deno KV.
   * @default ["alexi_sessions"]
   */
  keyPrefix?: readonly string[];
}

/**
 * Deno KV {@link SessionStore} implementation.
 */
export class DenoKVSessionBackend implements SessionStore {
  private readonly _path?: string;
  private readonly _keyPrefix: readonly string[];
  private _kv: DenoKvLike | null;
  private _openedByUs = false;

  constructor(options: DenoKVSessionOptions = {}) {
    this._path = options.path;
    this._keyPrefix = options.keyPrefix ?? ["alexi_sessions"];
    this._kv = options.kv ?? null;
  }

  private async _getKv(): Promise<DenoKvLike> {
    if (this._kv) return this._kv;
    const denoGlobal = globalThis as unknown as {
      Deno?: { openKv?: (path?: string) => Promise<DenoKvLike> };
    };
    if (typeof denoGlobal.Deno?.openKv !== "function") {
      throw new Error(
        "DenoKVSessionBackend requires Deno.openKv (run with --unstable-kv).",
      );
    }
    this._kv = await denoGlobal.Deno.openKv(this._path);
    this._openedByUs = true;
    return this._kv;
  }

  private _makeKey(sessionKey: string): readonly string[] {
    return [...this._keyPrefix, sessionKey];
  }

  /**
   * Load session data for `sessionKey`, returning `null` if missing or expired.
   */
  async load(sessionKey: string): Promise<SessionData | null> {
    const kv = await this._getKv();
    const entry = await kv.get<SessionRecord>(this._makeKey(sessionKey));
    if (!entry.value) return null;

    if (Date.now() > entry.value.expiresAt) {
      await kv.delete(this._makeKey(sessionKey));
      return null;
    }

    return { ...entry.value.data };
  }

  /**
   * Persist session data into Deno KV with `expireIn` TTL and return `sessionKey`.
   */
  async save(
    sessionKey: string,
    data: SessionData,
    maxAgeSeconds: number,
  ): Promise<string> {
    const kv = await this._getKv();
    const ttlMs = Math.max(0, maxAgeSeconds) * 1000;
    const record: SessionRecord = {
      data: { ...data },
      expiresAt: Date.now() + ttlMs,
    };
    const setOptions = ttlMs > 0 ? { expireIn: ttlMs } : undefined;
    await kv.set(this._makeKey(sessionKey), record, setOptions);
    return sessionKey;
  }

  /**
   * Delete a session entry from Deno KV.
   */
  async delete(sessionKey: string): Promise<void> {
    const kv = await this._getKv();
    await kv.delete(this._makeKey(sessionKey));
  }

  /**
   * Check whether a non-expired session exists in Deno KV.
   */
  async exists(sessionKey: string): Promise<boolean> {
    const data = await this.load(sessionKey);
    return data !== null;
  }

  /**
   * Scan and delete any expired session entries under this backend's prefix.
   */
  async clearExpired(): Promise<void> {
    const kv = await this._getKv();
    const now = Date.now();
    for await (
      const entry of kv.list<SessionRecord>({ prefix: this._keyPrefix })
    ) {
      if (entry.value && now > entry.value.expiresAt) {
        await kv.delete(entry.key);
      }
    }
  }

  /**
   * Close the underlying Deno KV connection if it was opened by this backend.
   */
  close(): void {
    if (this._kv && this._openedByUs) {
      this._kv.close();
      this._kv = null;
      this._openedByUs = false;
    }
  }
}
