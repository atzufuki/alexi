/**
 * Context-bound database transactions, nested savepoints, and `onCommit()` hooks.
 *
 * Uses `AsyncLocalStorage` (`node:async_hooks`) on server runtimes (Deno, Node,
 * Cloudflare Workers with `nodejs_compat` / `nodejs_als`) so concurrent async
 * requests maintain isolated transaction contexts.
 *
 * When `AsyncLocalStorage` is unavailable (Browser / Service Worker, or
 * Cloudflare Workers without `nodejs_compat`), implicit ambient transaction
 * propagation is disabled so unrelated standalone queries can **never** hijack
 * or join another request's active `atomic()` transaction:
 * - `getActiveTransaction(backend)` on an unbound backend returns `undefined`
 *   when `AsyncLocalStorage` is unavailable, so standalone reads/writes execute
 *   independently outside any active fallback `atomic()` slot.
 * - Overlapping or unlinked nested `atomic()` calls on the **same** backend
 *   fail closed with {@link TransactionContextError} instead of silently
 *   sharing or interleaving a transaction context.
 * - Overlapping `atomic()` calls on **different** backend instances remain
 *   isolated.
 * - Callers inside `atomic(async (tx) => ...)` without `AsyncLocalStorage`
 *   bind queries, nested savepoints, and `onCommit()` callbacks explicitly via
 *   `{ transaction: tx }` or `backend.withTransaction(tx)`.
 *
 * @module
 */

import type { DatabaseBackend, Transaction } from "./backends/backend.ts";
import { getBackend, getBackendByName, isInitialized } from "./setup.ts";

// ============================================================================
// Errors
// ============================================================================

/**
 * Thrown when an `atomic()` transaction context cannot be safely isolated or
 * resolved (for example, overlapping async `atomic()` calls on the same
 * backend when `AsyncLocalStorage` is unavailable, or an invalid explicit
 * `transaction` binding).
 */
export class TransactionContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransactionContextError";
  }
}

// ============================================================================
// Isomorphic AsyncLocalStorage Adapter
// ============================================================================

interface AsyncStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

async function createAsyncStorage<T>(): Promise<AsyncStorageLike<T> | null> {
  try {
    // Dynamic specifier keeps browser/SW/Workers bundlers from failing on node: built-ins
    const specifier = "node:" + "async_hooks";
    const mod = await import(specifier) as {
      AsyncLocalStorage?: new <V>() => AsyncStorageLike<V>;
    };
    if (mod && typeof mod.AsyncLocalStorage === "function") {
      return new mod.AsyncLocalStorage<T>();
    }
  } catch {
    // Browser / Service Worker / Workers without nodejs_compat
  }
  return null;
}

// ============================================================================
// Transaction Context State
// ============================================================================

/**
 * Active transaction context tracked per backend inside an `atomic()` block.
 */
export interface TransactionContext {
  /** The underlying physical database transaction. */
  transaction: Transaction;
  /** Counter for generating unique savepoint identifiers within this transaction. */
  savepointCounter: number;
  /**
   * Stack of `onCommit()` callback frames.
   *
   * Frame 0 belongs to the outermost transaction. Each nested savepoint pushes
   * a frame; releasing a savepoint merges its callbacks into the parent frame,
   * while rolling back a savepoint discards its callbacks.
   */
  callbackFrames: Array<Array<() => void | Promise<void>>>;
}

type ContextMap = Map<DatabaseBackend, TransactionContext>;

type FallbackSlot =
  | { status: "pending" }
  | { status: "active"; context: TransactionContext };

interface ActiveTransactionEntry {
  backend: DatabaseBackend;
  context: TransactionContext;
}

interface BoundBackendEntry {
  root: DatabaseBackend;
  transaction: Transaction;
}

const TRANSACTION_BOUND_METHODS = new Set<PropertyKey>([
  "execute",
  "executeRaw",
  "insert",
  "update",
  "partialUpdate",
  "delete",
  "deleteById",
  "getById",
  "existsById",
  "bulkInsert",
  "bulkUpdate",
  "updateMany",
  "deleteMany",
  "flush",
  "count",
  "aggregate",
  "tableExists",
  "batch",
]);

// Defer AsyncLocalStorage loading until first `runAtomic()` call so importing
// this module has no top-level await (required for module Service Workers).
let _asyncStorageLoader: () => Promise<AsyncStorageLike<ContextMap> | null> =
  createAsyncStorage;
let _nativeStorage: AsyncStorageLike<ContextMap> | null = null;
let _txStorageInitialized = false;
let _txStorageInitPromise:
  | Promise<AsyncStorageLike<ContextMap> | null>
  | null = null;

// Exclusive per-backend slot used only to fail closed on overlapping/unlinked
// `atomic()` calls when AsyncLocalStorage is unavailable. Never exposed
// implicitly to arbitrary callers via `getActiveTransaction(backend)`.
const _fallbackContexts = new Map<DatabaseBackend, FallbackSlot>();

// Tracks active `atomic()` transactions by handle so explicit
// `{ transaction: tx }` bindings and `backend.withTransaction(tx)` work both
// with and without AsyncLocalStorage.
const _activeTransactions = new WeakMap<Transaction, ActiveTransactionEntry>();

// Tracks transaction-scoped backend proxies created via `bindTransaction()`.
const _boundBackends = new WeakMap<DatabaseBackend, BoundBackendEntry>();

// Tracks backends whose `beginTransaction()` is synchronously being invoked by
// `runAtomic()`, allowing single-connection backends (such as SQLite) to
// distinguish `atomic()`-managed transactions from direct manual calls.
const _startingAtomicBackends = new WeakSet<DatabaseBackend>();

/**
 * Return `true` when `runAtomic()` is synchronously invoking
 * `beginTransaction()` on `backend`.
 *
 * @internal
 */
export function isStartingAtomicTransaction(backend: DatabaseBackend): boolean {
  return _startingAtomicBackends.has(unwrapTransactionBackend(backend));
}

function beginAtomicTransaction(root: DatabaseBackend): Promise<Transaction> {
  _startingAtomicBackends.add(root);
  try {
    return root.beginTransaction();
  } finally {
    _startingAtomicBackends.delete(root);
  }
}

function ensureAsyncStorage(): Promise<AsyncStorageLike<ContextMap> | null> {
  if (_txStorageInitialized) {
    return Promise.resolve(_nativeStorage);
  }
  if (!_txStorageInitPromise) {
    _txStorageInitPromise = _asyncStorageLoader().then((storage) => {
      _nativeStorage = storage;
      _txStorageInitialized = true;
      return _nativeStorage;
    });
  }
  return _txStorageInitPromise;
}

/**
 * Override the `AsyncLocalStorage` loader for testing environments where
 * `node:async_hooks` is unavailable (e.g. Cloudflare Workers without
 * `nodejs_compat`, Browsers, Service Workers).
 *
 * Pass `null` to restore the default dynamic `node:async_hooks` loader.
 *
 * @internal
 */
export function _setAsyncStorageLoaderForTesting(
  loader: (() => Promise<AsyncStorageLike<ContextMap> | null>) | null,
): void {
  _asyncStorageLoader = loader ?? createAsyncStorage;
  _nativeStorage = null;
  _txStorageInitialized = false;
  _txStorageInitPromise = null;
  _fallbackContexts.clear();
}

/**
 * Unwrap a transaction-scoped backend proxy back to its underlying root
 * {@link DatabaseBackend} instance.
 */
export function unwrapTransactionBackend<B extends DatabaseBackend>(
  backend: B,
): B {
  const binding = _boundBackends.get(backend);
  return (binding ? binding.root : backend) as B;
}

function resolveExplicitTransactionContext(
  backend: DatabaseBackend,
  transaction: Transaction,
  action: string,
): TransactionContext {
  const root = unwrapTransactionBackend(backend);
  const entry = _activeTransactions.get(transaction);
  if (
    !entry ||
    entry.backend !== root ||
    !entry.context.transaction.isActive
  ) {
    throw new TransactionContextError(
      `Cannot bind ${action} to the provided transaction: ` +
        `it does not match an active transaction for this backend.`,
    );
  }
  return entry.context;
}

/**
 * Validate and return an explicitly supplied {@link Transaction} handle for
 * `backend`, throwing {@link TransactionContextError} if it is closed or does
 * not belong to `backend`.
 */
export function resolveExplicitTransaction(
  backend: DatabaseBackend,
  transaction: Transaction,
  action = "operation",
): Transaction {
  return resolveExplicitTransactionContext(backend, transaction, action)
    .transaction;
}

/**
 * Resolve the {@link Transaction} to use for executing a database operation on
 * `backend`.
 *
 * - If `backend` is a transaction-scoped proxy created via
 *   {@link bindTransaction} (`backend.withTransaction(tx)`), verifies that its
 *   bound transaction is still active for the root backend and throws
 *   {@link TransactionContextError} if invalidated/closed (failing closed even
 *   on non-allowlisted backend methods).
 * - If an explicit `transaction` handle is provided, validates it against the
 *   root backend and throws {@link TransactionContextError} if invalid/closed.
 * - Otherwise returns {@link getActiveTransaction}(backend).
 */
export function resolveTransactionForBackend(
  backend: DatabaseBackend,
  transaction?: Transaction,
  action = "database operation",
): Transaction | undefined {
  const binding = _boundBackends.get(backend);
  if (binding) {
    const boundCtx = resolveExplicitTransactionContext(
      binding.root,
      binding.transaction,
      action,
    );
    if (transaction !== undefined) {
      return resolveExplicitTransactionContext(
        binding.root,
        transaction,
        action,
      ).transaction;
    }
    return boundCtx.transaction;
  }

  if (transaction !== undefined) {
    return resolveExplicitTransactionContext(
      backend,
      transaction,
      action,
    ).transaction;
  }

  return getActiveTransaction(backend);
}

/**
 * Create a lightweight transaction-scoped view of `backend` explicitly bound
 * to an active `atomic()` {@link Transaction} handle.
 *
 * All queries, writes, nested `atomic()` savepoints, and `onCommit()` hooks
 * executed on the returned backend run inside `transaction` even when
 * `AsyncLocalStorage` is unavailable, while leaving the original `backend`
 * completely unbound for concurrent standalone operations.
 */
export function bindTransaction<B extends DatabaseBackend>(
  backend: B,
  transaction: Transaction,
): B {
  const root = unwrapTransactionBackend(backend);
  resolveExplicitTransactionContext(
    root,
    transaction,
    "backend.withTransaction()",
  );

  const proxy = new Proxy(root, {
    get(target, prop, receiver) {
      if (prop === "getActiveTransaction") {
        return (explicitTx?: Transaction) =>
          getActiveTransaction(receiver as DatabaseBackend, explicitTx);
      }
      if (prop === "atomic") {
        return <R>(
          fn: (tx: Transaction) => Promise<R>,
          options?: AtomicOptions,
        ) =>
          runAtomic(root, fn, {
            ...options,
            transaction: options?.transaction ?? transaction,
          });
      }
      if (prop === "onCommit") {
        return (
          callback: () => void | Promise<void>,
          options?: TransactionOperationOptions,
        ) =>
          registerOnCommit(root, callback, {
            transaction: options?.transaction ?? transaction,
          });
      }
      if (prop === "withTransaction") {
        return (nextTx: Transaction) => bindTransaction(root, nextTx);
      }

      const value = Reflect.get(target, prop, receiver);
      if (
        TRANSACTION_BOUND_METHODS.has(prop) &&
        typeof value === "function"
      ) {
        return async (...args: unknown[]) => {
          resolveExplicitTransactionContext(root, transaction, String(prop));
          return await (value as (...a: unknown[]) => unknown).apply(
            receiver,
            args,
          );
        };
      }
      return value;
    },
  });

  _boundBackends.set(proxy, { root, transaction });
  return proxy;
}

/**
 * Get the active {@link TransactionContext} for a backend in the current
 * async execution context, if inside an `AsyncLocalStorage`-backed `atomic()`
 * block, or when bound explicitly via `transaction` / `backend.withTransaction(tx)`.
 *
 * When `AsyncLocalStorage` is unavailable, calling this without an explicit
 * transaction binding returns `undefined` so unrelated standalone queries
 * never join another request's active `atomic()` transaction.
 */
export function getActiveTransactionContext(
  backend: DatabaseBackend,
  transaction?: Transaction,
): TransactionContext | undefined {
  const root = unwrapTransactionBackend(backend);

  if (transaction !== undefined) {
    const entry = _activeTransactions.get(transaction);
    if (
      entry &&
      entry.backend === root &&
      entry.context.transaction.isActive
    ) {
      return entry.context;
    }
    return undefined;
  }

  const binding = _boundBackends.get(backend);
  if (binding) {
    const entry = _activeTransactions.get(binding.transaction);
    if (
      entry &&
      entry.backend === binding.root &&
      entry.context.transaction.isActive
    ) {
      return entry.context;
    }
    return undefined;
  }

  if (_nativeStorage) {
    return _nativeStorage.getStore()?.get(root);
  }

  return undefined;
}

/**
 * Get the active {@link Transaction} for a backend in the current async
 * execution context, if inside an `AsyncLocalStorage`-backed `atomic()` block
 * or explicitly bound to an active `transaction` handle.
 */
export function getActiveTransaction(
  backend: DatabaseBackend,
  transaction?: Transaction,
): Transaction | undefined {
  const ctx = getActiveTransactionContext(backend, transaction);
  if (ctx && ctx.transaction.isActive) {
    return ctx.transaction;
  }
  return undefined;
}

// ============================================================================
// Options
// ============================================================================

/**
 * Options for explicitly binding a database operation or hook to an active
 * {@link Transaction}.
 */
export interface TransactionOperationOptions {
  /**
   * Explicit active {@link Transaction} handle obtained from
   * `atomic(async (tx) => ...)`.
   *
   * Required when binding queries, writes, nested savepoints, or `onCommit()`
   * callbacks in runtimes where `AsyncLocalStorage` is unavailable.
   */
  transaction?: Transaction;
}

/**
 * Options for {@link DatabaseBackend.atomic} and {@link atomic}.
 */
export interface AtomicOptions extends TransactionOperationOptions {
  /**
   * Whether nested `atomic()` blocks should create a SQL `SAVEPOINT`.
   * Defaults to `true` (matching Django's `transaction.atomic(savepoint=True)`).
   */
  savepoint?: boolean;
}

/**
 * Options for top-level {@link atomic}.
 */
export interface TopLevelAtomicOptions extends AtomicOptions {
  /** Database backend instance or registered backend name (defaults to default backend). */
  using?: DatabaseBackend | string;
}

/**
 * Options for top-level {@link onCommit}.
 */
export interface OnCommitOptions extends TransactionOperationOptions {
  /** Database backend instance or registered backend name (defaults to default backend). */
  using?: DatabaseBackend | string;
}

// ============================================================================
// Core Execution Logic
// ============================================================================

async function executeNestedAtomic<R>(
  ctx: TransactionContext,
  fn: (transaction: Transaction) => Promise<R>,
  useSavepoint: boolean,
): Promise<R> {
  const tx = ctx.transaction;
  const canSavepoint = useSavepoint &&
    typeof tx.savepoint === "function" &&
    typeof tx.releaseSavepoint === "function" &&
    typeof tx.rollbackToSavepoint === "function";

  if (canSavepoint) {
    const spName = `alexi_sp_${++ctx.savepointCounter}`;
    await tx.savepoint!(spName);

    const innerCallbacks: Array<() => void | Promise<void>> = [];
    ctx.callbackFrames.push(innerCallbacks);

    try {
      const result = await fn(tx);
      await tx.releaseSavepoint!(spName);
      // Merge inner callbacks into parent frame so they run when outermost commits
      const popped = ctx.callbackFrames.pop() ?? [];
      const parentFrame = ctx.callbackFrames[ctx.callbackFrames.length - 1];
      if (parentFrame) {
        parentFrame.push(...popped);
      }
      return result;
    } catch (error) {
      // Discard inner onCommit callbacks and roll back to savepoint
      ctx.callbackFrames.pop();
      if (tx.isActive) {
        await tx.rollbackToSavepoint!(spName);
      }
      throw error;
    }
  }

  // Nested without savepoint support: execute within the existing transaction
  return await fn(tx);
}

async function runOnCommitCallbacks(ctx: TransactionContext): Promise<void> {
  // Transaction committed successfully — execute all queued onCommit callbacks
  // outside the transaction context (matching Django's transaction.on_commit)
  const callbacks = ctx.callbackFrames.flat();
  for (const cb of callbacks) {
    await cb();
  }
}

/**
 * Execute `fn` inside a context-bound transaction on `backend`.
 *
 * - If no transaction is active for `backend` in the current async context:
 *   begins a physical transaction, binds it via `AsyncLocalStorage` (or an
 *   exclusive per-backend fallback slot when `AsyncLocalStorage` is
 *   unavailable), commits on success, runs all queued `onCommit()` callbacks
 *   after commit, or rolls back and discards queued callbacks on error.
 * - If a transaction is already active for `backend` (nested `atomic()`):
 *   creates a `SAVEPOINT` (unless `options.savepoint === false` or the
 *   transaction doesn't support savepoints), releases it on success (merging
 *   its `onCommit()` callbacks into the parent scope), or rolls back to the
 *   savepoint on error (discarding the inner `onCommit()` callbacks).
 * - When `AsyncLocalStorage` is unavailable, implicit ambient propagation via
 *   `getActiveTransaction(backend)` is disabled so standalone queries never
 *   join another request's transaction, and overlapping or unlinked nested
 *   `atomic()` calls on the same backend throw {@link TransactionContextError}.
 *   Bind operations explicitly via `{ transaction: tx }` or
 *   `backend.withTransaction(tx)`.
 */
export async function runAtomic<R>(
  backend: DatabaseBackend,
  fn: (transaction: Transaction) => Promise<R>,
  options?: AtomicOptions,
): Promise<R> {
  const binding = _boundBackends.get(backend);
  const root = binding ? binding.root : backend;
  const explicitTx = options?.transaction ?? binding?.transaction;

  const nativeStorage = _txStorageInitialized
    ? _nativeStorage
    : await ensureAsyncStorage();
  const useSavepoint = options?.savepoint !== false;

  // Native AsyncLocalStorage path (Deno / Node / Cloudflare Workers with nodejs_compat)
  if (nativeStorage) {
    const existingStore = nativeStorage.getStore();
    const existingCtx = existingStore?.get(root);

    if (explicitTx !== undefined) {
      if (
        !existingCtx ||
        existingCtx.transaction !== explicitTx ||
        !existingCtx.transaction.isActive
      ) {
        throw new TransactionContextError(
          "Cannot bind nested atomic() to the provided transaction: " +
            "it does not match an active transaction for this backend.",
        );
      }
      return await executeNestedAtomic(existingCtx, fn, useSavepoint);
    }

    if (existingCtx && existingCtx.transaction.isActive) {
      return await executeNestedAtomic(existingCtx, fn, useSavepoint);
    }

    const transaction = await beginAtomicTransaction(root);
    const ctx: TransactionContext = {
      transaction,
      savepointCounter: 0,
      callbackFrames: [[]],
    };

    const nextStore: ContextMap = new Map(existingStore ?? []);
    nextStore.set(root, ctx);
    _activeTransactions.set(transaction, { backend: root, context: ctx });

    let result: R;
    try {
      result = await nativeStorage.run(nextStore, async () => {
        const value = await fn(transaction);
        await transaction.commit();
        return value;
      });
    } catch (error) {
      ctx.callbackFrames.length = 0;
      if (transaction.isActive) {
        try {
          await transaction.rollback();
        } catch {
          // Preserve the original error if rollback also fails
        }
      }
      throw error;
    } finally {
      _activeTransactions.delete(transaction);
    }

    await runOnCommitCallbacks(ctx);
    return result;
  }

  // Fallback path (AsyncLocalStorage unavailable: Browser / Service Worker /
  // Cloudflare Workers without nodejs_compat).
  // Fail closed instead of sharing a global LIFO stack across concurrent calls,
  // and never expose the fallback slot implicitly via getActiveTransaction().
  const existingSlot = _fallbackContexts.get(root);

  if (explicitTx !== undefined) {
    if (
      existingSlot?.status !== "active" ||
      existingSlot.context.transaction !== explicitTx ||
      !existingSlot.context.transaction.isActive
    ) {
      throw new TransactionContextError(
        "Cannot bind nested atomic() to the provided transaction: " +
          "it does not match an active transaction for this backend.",
      );
    }
    return await executeNestedAtomic(existingSlot.context, fn, useSavepoint);
  }

  if (existingSlot !== undefined) {
    throw new TransactionContextError(
      "Concurrent or unlinked nested atomic() transactions on the same backend " +
        "require AsyncLocalStorage (node:async_hooks), which is unavailable in " +
        "this runtime. On Cloudflare Workers, enable the `nodejs_compat` (or " +
        "`nodejs_als`) compatibility flag, use `backend.batch([...])`, or " +
        "create a per-request D1Backend instance with `.using(backend)`. For " +
        "intentional nested savepoints without AsyncLocalStorage, pass " +
        "`{ transaction: tx }` from the outer `atomic(async (tx) => ...)` callback.",
    );
  }

  // Reserve this backend synchronously before any `await` so overlapping
  // `atomic()` calls fail closed immediately instead of racing beginTransaction().
  let ownedSlot: FallbackSlot = { status: "pending" };
  _fallbackContexts.set(root, ownedSlot);

  let transaction: Transaction | undefined;
  let ctx: TransactionContext;
  let result: R;
  try {
    transaction = await beginAtomicTransaction(root);
    ctx = {
      transaction,
      savepointCounter: 0,
      callbackFrames: [[]],
    };
    ownedSlot = { status: "active", context: ctx };
    _fallbackContexts.set(root, ownedSlot);
    _activeTransactions.set(transaction, { backend: root, context: ctx });

    try {
      result = await fn(transaction);
      await transaction.commit();
    } catch (error) {
      ctx.callbackFrames.length = 0;
      if (transaction.isActive) {
        try {
          await transaction.rollback();
        } catch {
          // Preserve the original error if rollback also fails
        }
      }
      throw error;
    }
  } finally {
    if (transaction) {
      _activeTransactions.delete(transaction);
    }
    if (_fallbackContexts.get(root) === ownedSlot) {
      _fallbackContexts.delete(root);
    }
  }

  await runOnCommitCallbacks(ctx);
  return result;
}

/**
 * Register a callback to be invoked after the current transaction on `backend`
 * successfully commits.
 *
 * If `options?.transaction` is provided, binds explicitly to that transaction
 * (throwing {@link TransactionContextError} if invalid or closed).
 *
 * If no transaction is currently active for `backend` (including unbound calls
 * when `AsyncLocalStorage` is unavailable), the callback is invoked immediately
 * (matching Django's `transaction.on_commit()`).
 */
export function registerOnCommit(
  backend: DatabaseBackend,
  callback: () => void | Promise<void>,
  options?: TransactionOperationOptions,
): void {
  const binding = _boundBackends.get(backend);
  const explicitTx = options?.transaction ?? binding?.transaction;

  const ctx = explicitTx !== undefined
    ? resolveExplicitTransactionContext(backend, explicitTx, "onCommit()")
    : getActiveTransactionContext(backend);

  if (ctx && ctx.transaction.isActive && ctx.callbackFrames.length > 0) {
    ctx.callbackFrames[ctx.callbackFrames.length - 1].push(callback);
  } else {
    // Not in a transaction — execute immediately
    const res = callback();
    if (res && typeof (res as Promise<void>).catch === "function") {
      // Surface unhandled rejections normally without swallowing
      void res;
    }
  }
}

// ============================================================================
// Top-Level Django-Style Helpers
// ============================================================================

function resolveTargetBackend(
  using?: DatabaseBackend | string,
): DatabaseBackend {
  if (using) {
    if (typeof using === "string") {
      const named = getBackendByName(using);
      if (!named) {
        throw new Error(
          `Unknown database backend: '${using}'. ` +
            `Make sure it is registered via setup({ DATABASES: { ... } }).`,
        );
      }
      return named;
    }
    return using;
  }
  if (!isInitialized()) {
    throw new Error(
      "Database not initialized. Call setup() before using atomic() or onCommit(), " +
        "or pass { using: backend }.",
    );
  }
  return getBackend();
}

/**
 * Execute `fn` inside a database transaction (Django's `transaction.atomic()`).
 *
 * @example
 * ```ts
 * import { atomic, onCommit } from "@alexi/core/db";
 *
 * await atomic(async () => {
 *   const user = await User.objects.create({ name: "Alice" });
 *   onCommit(() => sendWelcomeEmail(user));
 * });
 * ```
 */
export function atomic<R>(
  fn: (transaction: Transaction) => Promise<R>,
  options?: TopLevelAtomicOptions,
): Promise<R> {
  const backend = resolveTargetBackend(options?.using);
  return backend.atomic(fn, {
    savepoint: options?.savepoint,
    transaction: options?.transaction,
  });
}

/**
 * Register a callback to run after the active transaction commits
 * (Django's `transaction.on_commit()`).
 *
 * If called outside an `atomic()` block, the callback runs immediately.
 * In runtimes without `AsyncLocalStorage`, pass `{ transaction: tx }` (or call
 * `backend.withTransaction(tx).onCommit(...)`) to bind the callback to an
 * active transaction.
 */
export function onCommit(
  callback: () => void | Promise<void>,
  options?: OnCommitOptions,
): void {
  const backend = resolveTargetBackend(options?.using);
  backend.onCommit(callback, { transaction: options?.transaction });
}
