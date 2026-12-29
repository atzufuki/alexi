/**
 * Minimal structural TypeScript interfaces for the browser IndexedDB API.
 *
 * These interfaces are intentionally self-contained so `@alexi/core` typechecks
 * cleanly in both Deno (without DOM lib) and browser / Service Worker targets
 * without colliding with global DOM declarations.
 *
 * @module
 */

/** Structural type for `DOMStringList`. */
export interface DOMStringListLike {
  readonly length: number;
  contains(string: string): boolean;
  item(index: number): string | null;
  [index: number]: string;
}

/** Valid IndexedDB key types. */
export type IDBValidKeyLike =
  | number
  | string
  | Date
  | BufferSource
  | IDBValidKeyLike[];

/** Structural type for `IDBKeyRange`. */
export interface IDBKeyRangeLike {
  readonly lower: unknown;
  readonly upper: unknown;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;
  includes(key: unknown): boolean;
}

/** Structural type for `IDBTransactionMode`. */
export type IDBTransactionModeLike = "readonly" | "readwrite" | "versionchange";

/** Structural type for `IDBCursorDirection`. */
export type IDBCursorDirectionLike =
  | "next"
  | "nextunique"
  | "prev"
  | "prevunique";

/** Structural type for `IDBObjectStoreParameters`. */
export interface IDBObjectStoreParametersLike {
  keyPath?: string | string[] | null;
  autoIncrement?: boolean;
}

/** Structural type for `IDBIndexParameters`. */
export interface IDBIndexParametersLike {
  unique?: boolean;
  multiEntry?: boolean;
}

/** Structural type for `IDBRequestReadyState`. */
export type IDBRequestReadyStateLike = "pending" | "done";

/** Structural type for `IDBIndex`. */
export interface IDBIndexLike {
  name: string;
  readonly objectStore: IDBObjectStoreLike;
  readonly keyPath: string | string[];
  readonly multiEntry: boolean;
  readonly unique: boolean;
}

/** Structural type for `IDBCursor`. */
export interface IDBCursorLike {
  readonly direction: IDBCursorDirectionLike;
  readonly key: IDBValidKeyLike;
  readonly primaryKey: IDBValidKeyLike;
  readonly request: IDBRequestLike;
  readonly source: IDBObjectStoreLike | IDBIndexLike;
  advance(count: number): void;
  continue(key?: IDBValidKeyLike): void;
  continuePrimaryKey(key: IDBValidKeyLike, primaryKey: IDBValidKeyLike): void;
  delete(): IDBRequestLike<undefined>;
  update(value: unknown): IDBRequestLike<IDBValidKeyLike>;
}

/** Structural type for `IDBCursorWithValue`. */
export interface IDBCursorWithValueLike extends IDBCursorLike {
  readonly value: unknown;
}

/** Structural type for `IDBRequest`. */
export interface IDBRequestLike<T = unknown> {
  readonly error: DOMException | null;
  readonly result: T;
  readonly source: IDBObjectStoreLike | IDBIndexLike | IDBCursorLike | null;
  readonly readyState: IDBRequestReadyStateLike;
  readonly transaction: IDBTransactionLike | null;
  onsuccess: ((this: IDBRequestLike<T>, ev: unknown) => unknown) | null;
  onerror: ((this: IDBRequestLike<T>, ev: unknown) => unknown) | null;
}

/** Structural type for `IDBVersionChangeEvent`. */
export interface IDBVersionChangeEventLike {
  readonly target: unknown;
  readonly type: string;
  readonly oldVersion: number;
  readonly newVersion: number | null;
}

/** Structural type for `IDBOpenDBRequest`. */
export interface IDBOpenDBRequestLike extends IDBRequestLike<IDBDatabaseLike> {
  onblocked: ((this: IDBOpenDBRequestLike, ev: unknown) => unknown) | null;
  onupgradeneeded:
    | ((
      this: IDBOpenDBRequestLike,
      ev: IDBVersionChangeEventLike,
    ) => unknown)
    | null;
}

/** Structural type for `IDBObjectStore`. */
export interface IDBObjectStoreLike {
  name: string;
  readonly keyPath: string | string[] | null;
  readonly indexNames: DOMStringListLike;
  readonly transaction: IDBTransactionLike;
  readonly autoIncrement: boolean;
  add(value: unknown, key?: IDBValidKeyLike): IDBRequestLike<IDBValidKeyLike>;
  clear(): IDBRequestLike<undefined>;
  count(query?: IDBValidKeyLike | IDBKeyRangeLike): IDBRequestLike<number>;
  createIndex(
    name: string,
    keyPath: string | string[],
    options?: IDBIndexParametersLike,
  ): IDBIndexLike;
  delete(query: IDBValidKeyLike | IDBKeyRangeLike): IDBRequestLike<undefined>;
  deleteIndex(name: string): void;
  get(query: IDBValidKeyLike | IDBKeyRangeLike): IDBRequestLike<unknown>;
  getAll(
    query?: IDBValidKeyLike | IDBKeyRangeLike | null,
    count?: number,
  ): IDBRequestLike<unknown[]>;
  index(name: string): IDBIndexLike;
  put(value: unknown, key?: IDBValidKeyLike): IDBRequestLike<IDBValidKeyLike>;
  openCursor(
    query?: IDBValidKeyLike | IDBKeyRangeLike | null,
    direction?: IDBCursorDirectionLike,
  ): IDBRequestLike<IDBCursorWithValueLike | null>;
}

/** Structural type for `IDBTransaction`. */
export interface IDBTransactionLike {
  readonly objectStoreNames: DOMStringListLike;
  readonly mode: IDBTransactionModeLike;
  readonly db: IDBDatabaseLike;
  readonly error: DOMException | null;
  objectStore(name: string): IDBObjectStoreLike;
  abort(): void;
  commit?(): void;
  oncomplete: ((this: IDBTransactionLike, ev: unknown) => unknown) | null;
  onerror: ((this: IDBTransactionLike, ev: unknown) => unknown) | null;
  onabort: ((this: IDBTransactionLike, ev: unknown) => unknown) | null;
}

/** Structural type for `IDBDatabase`. */
export interface IDBDatabaseLike {
  readonly name: string;
  readonly version: number;
  readonly objectStoreNames: DOMStringListLike;
  close(): void;
  createObjectStore(
    name: string,
    options?: IDBObjectStoreParametersLike,
  ): IDBObjectStoreLike;
  deleteObjectStore(name: string): void;
  transaction(
    storeNames: string | string[],
    mode?: IDBTransactionModeLike,
  ): IDBTransactionLike;
}

/** Structural type for `IDBFactory` (`globalThis.indexedDB`). */
export interface IDBFactoryLike {
  open(name: string, version?: number): IDBOpenDBRequestLike;
  deleteDatabase(name: string): IDBOpenDBRequestLike;
}

/**
 * Minimal structural interface of `IndexedDBBackend` consumed by the IndexedDB
 * migration recorders and schema editor to avoid circular imports.
 */
export interface IndexedDBBackendLike {
  readonly db: IDBDatabaseLike;
  readonly version: number;
  readonly isConnected: boolean;
  ensureStore(
    storeName: string,
    keyPath?: string,
    autoIncrement?: boolean,
  ): Promise<void>;
  tableExists(tableName: string): Promise<boolean>;
  runSchemaUpgrade(
    upgradeFn: (db: IDBDatabaseLike, transaction: IDBTransactionLike) => void,
  ): Promise<void>;
}
