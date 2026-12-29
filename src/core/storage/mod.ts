/**
 * Alexi's Django-style file storage abstraction.
 *
 * `@alexi/core/storage` defines the `Storage` base class plus the global
 * `STORAGES` setup helpers (`configureStorages()`, `storages`, `setStorage()`,
 * `getStorage()`) used by file-oriented features such as upload handling,
 * file fields, static files, and generated download URLs.
 *
 * @module @alexi/core/storage
 *
 * @example Configure and use a storage backend
 * ```ts
 * import { configureStorages, getStorage } from "@alexi/core/storage";
 * import { MemoryStorage } from "@alexi/core/storage/backends/memory";
 *
 * configureStorages({ default: new MemoryStorage() });
 *
 * const name = await getStorage().save("documents/hello.txt", new Blob(["Hello"]));
 * const exists = await getStorage().exists(name);
 * ```
 */

// Core storage class and types
export {
  type FileMetadata,
  type ListResult,
  type SaveOptions,
  type SignedUrlOptions,
  Storage,
  SuspiciousFileOperation,
} from "./storage.ts";

// Setup functions & Django 4.2+ STORAGES support
export {
  configureStorages,
  getStorage,
  getStorageAliases,
  isStorageInitialized,
  resetStorage,
  setStorage,
  storages,
} from "./setup.ts";
export type { StorageEntry, StoragesConfig } from "./setup.ts";

// Backends are exported from subpaths:
// - @alexi/core/storage/backends/filesystem
// - @alexi/core/storage/backends/firebase
// - @alexi/core/storage/backends/memory
// - @alexi/core/storage/backends/s3
