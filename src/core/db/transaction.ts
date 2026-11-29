/**
 * Context-bound database transactions, nested savepoints, and `onCommit()` hooks.
 *
 * Uses `AsyncLocalStorage` on server runtimes (Deno / Node) so concurrent
 * async requests maintain isolated transaction contexts, with a graceful
 * stack-based fallback for Browser / Service Worker environments.
 *
 * @module
 */

import type { DatabaseBackend, Transaction } from "./backends/backend.ts";
import { getBackend, getBackendByName, isInitialized } from "./setup.ts";

// ============================================================================
// Isomorphic AsyncLocalStorage Adapter
// ============================================================================

interface AsyncStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

class FallbackAsyncStorage<T> implements AsyncStorageLike<T> {
  private _stack: T[] = [];

  getStore(): T | undefined {
    return this._stack.length > 0
      ? this._stack[this._stack.length - 1]
      : undefined;
  }

  run<R>(store: T, callback: () => R): R {
    this._stack.push(store);
    try {
      const result = callback();
      if (
        result &&
        typeof (result as unknown as Promise<unknown>).finally === "function"
      ) {
        return (result as unknown as Promise<unknown>).finally(() => {
          const idx = this._stack.lastIndexOf(store);
          if (idx !== -1) this._stack.splice(idx, 1);
        }) as unknown as R;
      }
      this._stack.pop();
      return result;
    } catch (err) {
      this._stack.pop();
      throw err;
    }
  }
}

async function createAsyncStorage<T>(): Promise<AsyncStorageLike<T> | null> {
  try {
    // Dynamic specifier keeps browser/SW bundlers from failing on node: built-ins
    const specifier = "node:" + "async_hooks";
    const mod = await import(specifier) as {
      AsyncLocalStorage?: new <V>() => AsyncStorageLike<V>;
    };
    if (mod && typeof mod.AsyncLocalStorage === "function") {
      return new mod.AsyncLocalStorage<T>();
    }
  } catch {
    // Browser / Service Worker runtime — fall back gracefully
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

// Start with the synchronous fallback so importing this module has no top-level
// await (required for module Service Workers). Lazily upgrade to
// AsyncLocalStorage on server runtimes on the first `runAtomic()` call.
let _txStorage: AsyncStorageLike<ContextMap> = new FallbackAsyncStorage<
  ContextMap
>();
let _txStorageInitialized = false;
let _txStorageInitPromise: Promise<AsyncStorageLike<ContextMap>> | null = null;

function ensureAsyncStorage(): Promise<AsyncStorageLike<ContextMap>> {
  if (_txStorageInitialized) {
    return Promise.resolve(_txStorage);
  }
  if (!_txStorageInitPromise) {
    _txStorageInitPromise = createAsyncStorage<ContextMap>().then((storage) => {
      if (storage) {
        _txStorage = storage;
      }
      _txStorageInitialized = true;
      return _txStorage;
    });
  }
  return _txStorageInitPromise;
}

/**
 * Get the active {@link TransactionContext} for a backend in the current
 * async execution context, if inside an `atomic()` block.
 */
export function getActiveTransactionContext(
  backend: DatabaseBackend,
): TransactionContext | undefined {
  return _txStorage.getStore()?.get(backend);
}

/**
 * Get the active {@link Transaction} for a backend in the current async
 * execution context, if inside an `atomic()` block and still active.
 */
export function getActiveTransaction(
  backend: DatabaseBackend,
): Transaction | undefined {
  const ctx = getActiveTransactionContext(backend);
  if (ctx && ctx.transaction.isActive) {
    return ctx.transaction;
  }
  return undefined;
}

// ============================================================================
// Options
// ============================================================================

/**
 * Options for {@link DatabaseBackend.atomic} and {@link atomic}.
 */
export interface AtomicOptions {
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
export interface OnCommitOptions {
  /** Database backend instance or registered backend name (defaults to default backend). */
  using?: DatabaseBackend | string;
}

// ============================================================================
// Core Execution Logic
// ============================================================================

/**
 * Execute `fn` inside a context-bound transaction on `backend`.
 *
 * - If no transaction is active for `backend` in the current async context:
 *   begins a physical transaction, binds it via `AsyncLocalStorage`, commits
 *   on success, runs all queued `onCommit()` callbacks after commit, or rolls
 *   back and discards queued callbacks on error.
 * - If a transaction is already active for `backend` (nested `atomic()`):
 *   creates a `SAVEPOINT` (unless `options.savepoint === false` or the
 *   transaction doesn't support savepoints), releases it on success (merging
 *   its `onCommit()` callbacks into the parent scope), or rolls back to the
 *   savepoint on error (discarding the inner `onCommit()` callbacks).
 */
export async function runAtomic<R>(
  backend: DatabaseBackend,
  fn: () => Promise<R>,
  options?: AtomicOptions,
): Promise<R> {
  const storage = _txStorageInitialized
    ? _txStorage
    : await ensureAsyncStorage();
  const useSavepoint = options?.savepoint !== false;
  const existingStore = storage.getStore();
  const existingCtx = existingStore?.get(backend);

  // Nested atomic block on the same backend
  if (existingCtx && existingCtx.transaction.isActive) {
    const tx = existingCtx.transaction;
    const canSavepoint = useSavepoint &&
      typeof tx.savepoint === "function" &&
      typeof tx.releaseSavepoint === "function" &&
      typeof tx.rollbackToSavepoint === "function";

    if (canSavepoint) {
      const spName = `alexi_sp_${++existingCtx.savepointCounter}`;
      const innerCallbacks: Array<() => void | Promise<void>> = [];
      existingCtx.callbackFrames.push(innerCallbacks);

      await tx.savepoint!(spName);
      try {
        const result = await fn();
        await tx.releaseSavepoint!(spName);
        // Merge inner callbacks into parent frame so they run when outermost commits
        const popped = existingCtx.callbackFrames.pop() ?? [];
        const parentFrame =
          existingCtx.callbackFrames[existingCtx.callbackFrames.length - 1];
        if (parentFrame) {
          parentFrame.push(...popped);
        }
        return result;
      } catch (error) {
        // Discard inner onCommit callbacks and roll back to savepoint
        existingCtx.callbackFrames.pop();
        if (tx.isActive) {
          await tx.rollbackToSavepoint!(spName);
        }
        throw error;
      }
    }

    // Nested without savepoint support: execute within the existing transaction
    return await fn();
  }

  // Outermost transaction for this backend
  const transaction = await backend.beginTransaction();
  const ctx: TransactionContext = {
    transaction,
    savepointCounter: 0,
    callbackFrames: [[]],
  };

  const nextStore: ContextMap = new Map(existingStore ?? []);
  nextStore.set(backend, ctx);

  let result: R;
  try {
    result = await storage.run(nextStore, async () => {
      const value = await fn();
      await transaction.commit();
      return value;
    });
  } catch (error) {
    // Discard all queued onCommit callbacks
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

  // Transaction committed successfully — execute all queued onCommit callbacks
  // outside the transaction context (matching Django's transaction.on_commit)
  const callbacks = ctx.callbackFrames.flat();
  for (const cb of callbacks) {
    await cb();
  }

  return result;
}

/**
 * Register a callback to be invoked after the current transaction on `backend`
 * successfully commits.
 *
 * If no transaction is currently active for `backend`, the callback is invoked
 * immediately (matching Django's `transaction.on_commit()`).
 */
export function registerOnCommit(
  backend: DatabaseBackend,
  callback: () => void | Promise<void>,
): void {
  const ctx = getActiveTransactionContext(backend);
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
  fn: () => Promise<R>,
  options?: TopLevelAtomicOptions,
): Promise<R> {
  const backend = resolveTargetBackend(options?.using);
  return backend.atomic(fn, { savepoint: options?.savepoint });
}

/**
 * Register a callback to run after the active transaction commits
 * (Django's `transaction.on_commit()`).
 *
 * If called outside an `atomic()` block, the callback runs immediately.
 */
export function onCommit(
  callback: () => void | Promise<void>,
  options?: OnCommitOptions,
): void {
  const backend = resolveTargetBackend(options?.using);
  backend.onCommit(callback);
}
