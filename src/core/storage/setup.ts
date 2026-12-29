/**
 * Storage Setup & Django 4.2+ `STORAGES` Registry
 *
 * Global storage configuration and access functions supporting named storage
 * aliases (`default`, `staticfiles`, and custom aliases), mirroring Django
 * 4.2+'s `STORAGES` setting and `django.core.files.storage.storages`.
 *
 * @module @alexi/core/storage/setup
 */

import { Storage } from "./storage.ts";

// =============================================================================
// Types
// =============================================================================

/**
 * Django 4.2+ `STORAGES` alias descriptor object.
 *
 * Mirrors `{ BACKEND: ... }` in Django's `STORAGES` dictionary while keeping
 * pre-constructed `Storage` instances for TypeScript type safety and bundler
 * tree-shaking.
 */
export interface StorageEntry {
  /** Pre-constructed {@link Storage} backend instance. */
  BACKEND: Storage;
}

/**
 * Django 4.2+ `STORAGES` setting shape.
 *
 * Each alias (such as `"default"` for media/uploads or `"staticfiles"` for
 * static assets) accepts either a {@link Storage} instance directly or a
 * `{ BACKEND: Storage }` descriptor object.
 *
 * @example Direct instances (idiomatic Alexi)
 * ```ts
 * import { FileSystemStorage } from "@alexi/core/storage/backends/filesystem";
 * import { StaticFilesStorage } from "@alexi/core/staticfiles";
 *
 * export const STORAGES = {
 *   default: new FileSystemStorage({ location: "./media", baseUrl: "/media/" }),
 *   staticfiles: new StaticFilesStorage({ location: "./static", baseUrl: "/static/" }),
 * };
 * ```
 *
 * @example Django 4.2+ dict style
 * ```ts
 * export const STORAGES = {
 *   default: {
 *     BACKEND: new FileSystemStorage({ location: "./media", baseUrl: "/media/" }),
 *   },
 *   staticfiles: {
 *     BACKEND: new StaticFilesStorage({ location: "./static", baseUrl: "/static/" }),
 *   },
 * };
 * ```
 */
export interface StoragesConfig {
  /** Default file storage backend (used by FileField / ImageField uploads). */
  default?: Storage | StorageEntry;
  /** Static files storage backend. */
  staticfiles?: Storage | StorageEntry;
  /** Additional named storage aliases. */
  [alias: string]: Storage | StorageEntry | undefined;
}

// =============================================================================
// Global Storage Registry
// =============================================================================

const _storages = new Map<string, Storage>();

/**
 * Resolve a `StoragesConfig` entry (either a `Storage` instance or a
 * `{ BACKEND: Storage }` descriptor) to its `Storage` instance.
 */
function _resolveStorageEntry(
  alias: string,
  entry: Storage | StorageEntry,
): Storage {
  if (entry instanceof Storage) {
    return entry;
  }
  if (
    entry &&
    typeof entry === "object" &&
    "BACKEND" in entry &&
    entry.BACKEND instanceof Storage
  ) {
    return entry.BACKEND;
  }
  throw new Error(
    `Invalid storage configuration for alias "${alias}". ` +
      `Expected a Storage instance or { BACKEND: Storage }.`,
  );
}

/**
 * Configure one or more named storage backends from a Django 4.2+ `STORAGES`
 * dictionary.
 *
 * @param config - Dictionary mapping storage aliases (`"default"`,
 *   `"staticfiles"`, etc.) to {@link Storage} instances or
 *   `{ BACKEND: Storage }` descriptors.
 */
export function configureStorages(config: StoragesConfig): void {
  for (const [alias, entry] of Object.entries(config)) {
    if (entry === undefined) continue;
    const storage = _resolveStorageEntry(alias, entry);
    _storages.set(alias, storage);
  }
}

/**
 * Register a storage backend under an alias (defaults to `"default"`).
 *
 * @param storage - Storage backend instance
 * @param alias - Storage alias (defaults to `"default"`)
 *
 * @example
 * ```ts
 * import { setStorage } from "@alexi/core/storage";
 * import { MemoryStorage } from "@alexi/core/storage/backends/memory";
 *
 * setStorage(new MemoryStorage());
 * setStorage(new MemoryStorage(), "staticfiles");
 * ```
 */
export function setStorage(storage: Storage, alias = "default"): void {
  _storages.set(alias, storage);
}

/**
 * Retrieve a registered storage backend by alias (defaults to `"default"`).
 *
 * @param alias - Storage alias (defaults to `"default"`)
 * @returns The configured storage backend
 * @throws Error if the requested storage alias has not been configured
 *
 * @example
 * ```ts
 * import { getStorage } from "@alexi/core/storage";
 *
 * const storage = getStorage();
 * const staticStorage = getStorage("staticfiles");
 * ```
 */
export function getStorage(alias = "default"): Storage {
  const storage = _storages.get(alias);
  if (!storage) {
    throw new Error(
      `Storage "${alias}" is not configured. ` +
        `Call setStorage() / configureStorages() first or configure STORAGES in settings.`,
    );
  }
  return storage;
}

/**
 * Check if a storage alias has been initialized (defaults to `"default"`).
 *
 * @param alias - Storage alias to check (defaults to `"default"`)
 * @returns `true` if the alias is configured
 */
export function isStorageInitialized(alias = "default"): boolean {
  return _storages.has(alias);
}

/**
 * Return all registered storage aliases.
 */
export function getStorageAliases(): string[] {
  return Array.from(_storages.keys());
}

/**
 * Reset all storage registrations (mainly for testing).
 */
export function resetStorage(): void {
  _storages.clear();
}

/**
 * Django-style `storages` handler providing alias lookup.
 *
 * Mirrors `django.core.files.storage.storages`.
 *
 * @example
 * ```ts
 * import { storages } from "@alexi/core/storage";
 *
 * const defaultStorage = storages.get("default");
 * const staticStorage = storages.get("staticfiles");
 * ```
 */
export const storages: {
  /** Retrieve a storage backend by alias. */
  get(alias?: string): Storage;
  /** Check whether an alias is registered. */
  has(alias: string): boolean;
  /** All registered storage aliases. */
  aliases(): string[];
} = {
  /** Retrieve a storage backend by alias. */
  get(alias = "default"): Storage {
    return getStorage(alias);
  },
  /** Check whether an alias is registered. */
  has(alias: string): boolean {
    return _storages.has(alias);
  },
  /** All registered storage aliases. */
  aliases(): string[] {
    return getStorageAliases();
  },
};
