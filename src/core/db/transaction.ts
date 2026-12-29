/**
 * Context-bound database transactions, nested savepoints, and `onCommit()` hooks.
 *
 * Uses `AsyncLocalStorage` (`node:async_hooks`) on server runtimes (Deno, Node,
 * Cloudflare Workers with `nodejs_compat` / `nodejs_als`) so concurrent async
 * requests maintain isolated transaction contexts.
 *
 * When `AsyncLocalStorage` is unavailable (Browser / Service Worker, or
 * Cloudflare Workers without `nodejs_compat`), transactions use an exclusive
 * per-backend active slot instead of a shared global LIFO stack:
 * - Non-overlapping `atomic()` calls on a backend work normally.
 * - Overlapping `atomic()` calls on **different** backend instances remain
 *   isolated.
 * - Overlapping or unlinked nested `atomic()` calls on the **same** backend
 *   fail closed with {@link TransactionContextError} instead of silently
 *   sharing or interleaving a transaction context.
 * - Intentional nested savepoints without `AsyncLocalStorage` can bind
 *   explicitly by passing `{ transaction: tx }` from the outer
 *   `atomic(async (tx) => ...)` callback.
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

// Defer AsyncLocalStorage loading until first `runAtomic()` call so importing
// this module has no top-level await (required for module Service Workers).
let _asyncStorageLoader: () => Promise<AsyncStorageLike<ContextMap> | null> =
  createAsyncStorage;
let _nativeStorage: AsyncStorageLike<ContextMap> | null = null;
let _txStorageInitialized = false;
let _txStorageInitPromise:
  | Promise<AsyncStorageLike<ContextMap> | null>
  | null = null;

// Exclusive per-backend slot used only when AsyncLocalStorage is unavailable.
const _fallbackContexts = new Map<DatabaseBackend, FallbackSlot>();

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
 * Get the active {@link TransactionContext} for a backend in the current
 * async execution context, if inside an `atomic()` block.
 */
export function getActiveTransactionContext(
  backend: DatabaseBackend,
): TransactionContext | undefined {
  if (_nativeStorage) {
    return _nativeStorage.getStore()?.get(backend);
  }
  const slot = _fallbackContexts.get(backend);
  return slot?.status === "active" ? slot.context : undefined;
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
  /**
   * Explicit parent {@link Transaction} handle for nested `atomic()` blocks.
   *
   * Required for nested savepoints in runtimes where `AsyncLocalStorage` is
   * unavailable (e.g. Browser / Service Worker, or Cloudflare Workers without
   * `nodejs_compat`), proving the call belongs to the active outer transaction
   * rather than a concurrent request.
   */
  transaction?: Transaction;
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
 * - When `AsyncLocalStorage` is unavailable, overlapping or unlinked nested
 *   `atomic()` calls on the same backend throw {@link TransactionContextError}
 *   rather than silently sharing a transaction context. Pass
 *   `{ transaction: tx }` explicitly for intentional nested savepoints.
 */
export async function runAtomic<R>(
  backend: DatabaseBackend,
  fn: (transaction: Transaction) => Promise<R>,
  options?: AtomicOptions,
): Promise<R> {
  const nativeStorage = _txStorageInitialized
    ? _nativeStorage
    : await ensureAsyncStorage();
  const useSavepoint = options?.savepoint !== false;

  // Native AsyncLocalStorage path (Deno / Node / Cloudflare Workers with nodejs_compat)
  if (nativeStorage) {
    const existingStore = nativeStorage.getStore();
    const existingCtx = existingStore?.get(backend);

    if (options?.transaction !== undefined) {
      if (
        !existingCtx ||
        existingCtx.transaction !== options.transaction ||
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
    }

    await runOnCommitCallbacks(ctx);
    return result;
  }

  // Fallback path (AsyncLocalStorage unavailable: Browser / Service Worker /
  // Cloudflare Workers without nodejs_compat).
  // Fail closed instead of sharing a global LIFO stack across concurrent calls.
  const existingSlot = _fallbackContexts.get(backend);

  if (options?.transaction !== undefined) {
    if (
      existingSlot?.status !== "active" ||
      existingSlot.context.transaction !== options.transaction ||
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
  _fallbackContexts.set(backend, ownedSlot);

  let ctx: TransactionContext;
  let result: R;
  try {
    const transaction = await backend.beginTransaction();
    ctx = {
      transaction,
      savepointCounter: 0,
      callbackFrames: [[]],
    };
    ownedSlot = { status: "active", context: ctx };
    _fallbackContexts.set(backend, ownedSlot);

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
    if (_fallbackContexts.get(backend) === ownedSlot) {
      _fallbackContexts.delete(backend);
    }
  }

  await runOnCommitCallbacks(ctx);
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
 */
export function onCommit(
  callback: () => void | Promise<void>,
  options?: OnCommitOptions,
): void {
  const backend = resolveTargetBackend(options?.using);
  backend.onCommit(callback);
}
