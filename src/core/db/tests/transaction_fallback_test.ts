/**
 * Regression tests for transaction isolation when `AsyncLocalStorage`
 * (`node:async_hooks`) is unavailable (e.g. Browser, Service Worker, or
 * Cloudflare Workers without `nodejs_compat`).
 *
 * @module
 */

import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "jsr:@std/assert@1";
import {
  atomic,
  DatabaseBackend,
  onCommit,
  registerBackend,
  reset,
  TransactionContextError,
} from "../mod.ts";
import type {
  Aggregations,
  CompiledQuery,
  Model,
  ParsedFilter,
  QueryState,
  SchemaEditor,
  Transaction,
} from "../mod.ts";
import { _setAsyncStorageLoaderForTesting } from "../transaction.ts";

// ============================================================================
// Minimal In-Memory Mock Backend with Savepoint Tracking
// ============================================================================

class MockTransaction implements Transaction {
  isActive = true;
  committed = false;
  rolledBack = false;
  ops: string[] = [];
  private _savepoints = new Map<string, number>();

  constructor(readonly id: string) {}

  record(op: string): void {
    if (!this.isActive) {
      throw new Error(`Transaction ${this.id} is no longer active`);
    }
    this.ops.push(op);
  }

  async commit(): Promise<void> {
    if (!this.isActive) {
      throw new Error(`Transaction ${this.id} is no longer active`);
    }
    await Promise.resolve();
    this.committed = true;
    this.isActive = false;
  }

  async rollback(): Promise<void> {
    if (!this.isActive) {
      throw new Error(`Transaction ${this.id} is no longer active`);
    }
    await Promise.resolve();
    this.rolledBack = true;
    this.ops = [];
    this.isActive = false;
  }

  async savepoint(name: string): Promise<void> {
    await Promise.resolve();
    this._savepoints.set(name, this.ops.length);
  }

  async releaseSavepoint(name: string): Promise<void> {
    await Promise.resolve();
    this._savepoints.delete(name);
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    await Promise.resolve();
    const idx = this._savepoints.get(name);
    if (idx === undefined) {
      throw new Error(`Unknown savepoint: ${name}`);
    }
    this.ops.length = idx;
    this._savepoints.delete(name);
  }
}

class MockTransactionBackend extends DatabaseBackend {
  private _seq = 0;
  readonly transactions: MockTransaction[] = [];
  readonly standaloneOps: string[] = [];
  failNextBegin = false;

  constructor(name = "mock") {
    super({ engine: "mock", name });
    this._connected = true;
  }

  async connect(): Promise<void> {
    this._connected = true;
    await Promise.resolve();
  }

  async disconnect(): Promise<void> {
    this._connected = false;
    await Promise.resolve();
  }

  async beginTransaction(): Promise<Transaction> {
    // Yield a microtask to mirror real async backends (Postgres, D1, etc.)
    await Promise.resolve();
    if (this.failNextBegin) {
      this.failNextBegin = false;
      throw new Error("beginTransaction failed");
    }
    const tx = new MockTransaction(`${this._config.name}_tx_${++this._seq}`);
    this.transactions.push(tx);
    return tx;
  }

  execute<T extends Model>(
    _state: QueryState<T>,
  ): Promise<Record<string, unknown>[]> {
    return Promise.resolve([]);
  }
  executeRaw<R = unknown>(_query: string, _params?: unknown[]): Promise<R[]> {
    return Promise.resolve([]);
  }
  insert<T extends Model>(_instance: T): Promise<Record<string, unknown>> {
    return Promise.resolve({});
  }
  update<T extends Model>(_instance: T): Promise<void> {
    return Promise.resolve();
  }
  partialUpdate<T extends Model>(
    _instance: T,
    _fields: string[],
  ): Promise<void> {
    return Promise.resolve();
  }
  delete<T extends Model>(_instance: T): Promise<void> {
    return Promise.resolve();
  }
  deleteById(tableName: string, id: unknown): Promise<void> {
    const active = this.getActiveTransaction() as MockTransaction | undefined;
    if (active) {
      active.record(`delete:${tableName}:${String(id)}`);
    } else {
      this.standaloneOps.push(`delete:${tableName}:${String(id)}`);
    }
    return Promise.resolve();
  }
  getById<T extends Model>(
    _model: new () => T,
    _id: unknown,
  ): Promise<Record<string, unknown> | null> {
    return Promise.resolve(null);
  }
  existsById<T extends Model>(
    _model: new () => T,
    _id: unknown,
  ): Promise<boolean> {
    return Promise.resolve(false);
  }
  bulkInsert<T extends Model>(
    _instances: T[],
  ): Promise<Record<string, unknown>[]> {
    return Promise.resolve([]);
  }
  bulkUpdate<T extends Model>(
    _instances: T[],
    _fields: string[],
  ): Promise<number> {
    return Promise.resolve(0);
  }
  updateMany<T extends Model>(
    _state: QueryState<T>,
    _values: Record<string, unknown>,
  ): Promise<number> {
    return Promise.resolve(0);
  }
  deleteMany<T extends Model>(_state: QueryState<T>): Promise<number> {
    return Promise.resolve(0);
  }
  flush(): Promise<number> {
    return Promise.resolve(0);
  }
  count<T extends Model>(_state: QueryState<T>): Promise<number> {
    return Promise.resolve(0);
  }
  aggregate<T extends Model>(
    _state: QueryState<T>,
    _aggregations: Aggregations,
  ): Promise<Record<string, number>> {
    return Promise.resolve({});
  }
  getSchemaEditor(): SchemaEditor {
    throw new Error("not implemented");
  }
  tableExists(_tableName: string): Promise<boolean> {
    return Promise.resolve(false);
  }
  compile<T extends Model>(_state: QueryState<T>): CompiledQuery {
    return { sql: "", params: [] };
  }
  protected executeSimpleFilter(
    _tableName: string,
    _filters: ParsedFilter[],
  ): Promise<Record<string, unknown>[]> {
    return Promise.resolve([]);
  }
}

async function withoutAsyncLocalStorage(
  fn: () => Promise<void>,
): Promise<void> {
  _setAsyncStorageLoaderForTesting(() => Promise.resolve(null));
  try {
    await fn();
  } finally {
    _setAsyncStorageLoaderForTesting(null);
    await reset();
  }
}

// ============================================================================
// Regression Tests
// ============================================================================

Deno.test(
  "Transaction fallback: simultaneous overlapping atomic() calls fail closed instead of sharing context",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("shared");
      registerBackend("default", backend);

      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => {
        releaseA = r;
      });
      const events: string[] = [];
      let txBExecuted = false;

      const taskA = atomic(async (tx) => {
        // Unbound backend MUST NOT expose the fallback slot implicitly
        assertEquals(backend.getActiveTransaction(), undefined);
        // Explicit handle / bound proxy lookup resolves tx cleanly
        assertStrictEquals(backend.getActiveTransaction(tx), tx);
        const txDb = backend.withTransaction(tx);
        const active = txDb.getActiveTransaction() as MockTransaction;
        assertStrictEquals(active, tx);
        active.record("A1");
        onCommit(() => {
          events.push("commit_A");
        }, { transaction: tx });
        await gateA;
        // Must still hold the exact same transaction after overlapping call failed
        assertEquals(backend.getActiveTransaction(), undefined);
        assertStrictEquals(txDb.getActiveTransaction(), tx);
        active.record("A2");
        return "ok-A";
      });

      // Start taskB concurrently before taskA has even finished beginTransaction()
      const taskB = atomic(async () => {
        txBExecuted = true;
        onCommit(() => {
          events.push("commit_B_should_never_run");
        });
        return "bad-B";
      });

      // taskB must fail closed immediately with TransactionContextError
      await assertRejects(
        () => taskB,
        TransactionContextError,
        "AsyncLocalStorage",
      );
      assertEquals(txBExecuted, false);

      releaseA();
      assertEquals(await taskA, "ok-A");

      // Only one physical transaction was opened and committed with A's writes
      assertEquals(backend.transactions.length, 1);
      assertEquals(backend.transactions[0].committed, true);
      assertEquals(backend.transactions[0].rolledBack, false);
      assertEquals(backend.transactions[0].ops, ["A1", "A2"]);
      assertEquals(events, ["commit_A"]);
      assertEquals(backend.getActiveTransaction(), undefined);
    });
  },
);

Deno.test(
  "Transaction fallback: staggered overlapping atomic() does not hijack active transaction as nested savepoint",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("staggered");
      registerBackend("default", backend);

      let aInside!: () => void;
      const aEntered = new Promise<void>((r) => {
        aInside = r;
      });
      let resumeA!: () => void;
      const aResume = new Promise<void>((r) => {
        resumeA = r;
      });
      const events: string[] = [];
      let bExecuted = false;

      const taskA = backend.atomic(async (tx) => {
        assertEquals(backend.getActiveTransaction(), undefined);
        const txDb = backend.withTransaction(tx);
        const active = txDb.getActiveTransaction() as MockTransaction;
        assertStrictEquals(active, tx);
        active.record("A_before");
        txDb.onCommit(() => {
          events.push("A_committed");
        });
        aInside();
        await aResume;
        assertEquals(backend.getActiveTransaction(), undefined);
        assertStrictEquals(txDb.getActiveTransaction(), tx);
        active.record("A_after");
      });

      await aEntered;

      // Overlapping call while taskA is suspended mid-transaction must fail closed
      await assertRejects(
        async () => {
          await backend.atomic(async () => {
            bExecuted = true;
            throw new Error("rollback B");
          });
        },
        TransactionContextError,
        "AsyncLocalStorage",
      );
      assertEquals(bExecuted, false);

      resumeA();
      await taskA;

      assertEquals(backend.transactions.length, 1);
      assertEquals(backend.transactions[0].committed, true);
      assertEquals(backend.transactions[0].ops, ["A_before", "A_after"]);
      assertEquals(events, ["A_committed"]);
    });
  },
);

Deno.test(
  "Transaction fallback: sequential atomic() calls, error recovery, and onCommit() chaining work cleanly",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("sequential");
      registerBackend("default", backend);
      const events: string[] = [];

      // 1. beginTransaction() failure releases the fallback slot
      backend.failNextBegin = true;
      await assertRejects(
        () => backend.atomic(async () => {}),
        Error,
        "beginTransaction failed",
      );
      assertEquals(backend.getActiveTransaction(), undefined);

      // 2. Callback failure rolls back and releases the fallback slot
      await assertRejects(
        () =>
          backend.atomic(async (tx) => {
            (tx as MockTransaction).record("rolled_back");
            backend.onCommit(() => {
              events.push("should_not_run");
            }, { transaction: tx });
            throw new Error("boom");
          }),
        Error,
        "boom",
      );
      assertEquals(backend.transactions[0].rolledBack, true);
      assertEquals(backend.getActiveTransaction(), undefined);

      // 3. Successful atomic() releases slot BEFORE running onCommit() callbacks
      await backend.atomic(async (tx) => {
        (tx as MockTransaction).record("tx1");
        backend.onCommit(async () => {
          events.push("onCommit_starts_tx2");
          assertEquals(backend.getActiveTransaction(), undefined);
          await backend.atomic(async (tx2) => {
            (tx2 as MockTransaction).record("tx2");
          });
        }, { transaction: tx });
      });

      assertEquals(events, ["onCommit_starts_tx2"]);
      assertEquals(backend.transactions.length, 3);
      assertEquals(backend.transactions[1].committed, true);
      assertEquals(backend.transactions[1].ops, ["tx1"]);
      assertEquals(backend.transactions[2].committed, true);
      assertEquals(backend.transactions[2].ops, ["tx2"]);
    });
  },
);

Deno.test(
  "Transaction fallback: explicit { transaction: tx } supports nested savepoints and rejects stale/mismatched handles",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("explicit");
      registerBackend("default", backend);
      const events: string[] = [];
      let completedTx!: Transaction;
      let capturedTxDb!: MockTransactionBackend;

      await atomic(async (tx) => {
        completedTx = tx;
        const txDb = backend.withTransaction(tx);
        capturedTxDb = txDb;
        const mockTx = tx as MockTransaction;
        mockTx.record("outer_1");
        onCommit(() => {
          events.push("outer");
        }, { transaction: tx });

        // Unlinked nested atomic() without `{ transaction: tx }` fails closed
        await assertRejects(
          () => atomic(async () => {}),
          TransactionContextError,
        );

        // Explicit nested savepoint that rolls back preserves outer writes
        await assertRejects(
          () =>
            atomic(async (innerTx) => {
              assertStrictEquals(innerTx, tx);
              await txDb.deleteById("items", "rolled_back");
              onCommit(() => {
                events.push("inner_discarded");
              }, { transaction: innerTx });
              throw new Error("inner fail");
            }, { transaction: tx }),
          Error,
          "inner fail",
        );

        // Explicit nested savepoint via txDb.atomic() merges callbacks into outer
        await txDb.atomic(async (innerTx) => {
          assertStrictEquals(innerTx, tx);
          await txDb.deleteById("items", "kept");
          txDb.onCommit(() => {
            events.push("inner_committed");
          });
        });

        mockTx.record("outer_2");
      });

      assertEquals(backend.transactions.length, 1);
      assertEquals(backend.transactions[0].committed, true);
      assertEquals(backend.transactions[0].ops, [
        "outer_1",
        "delete:items:kept",
        "outer_2",
      ]);
      assertEquals(backend.standaloneOps, []);
      assertEquals(events, ["outer", "inner_committed"]);

      // Stale/committed transaction handle fails closed everywhere
      assertEquals(capturedTxDb.getActiveTransaction(), undefined);
      await assertRejects(
        () => atomic(async () => {}, { transaction: completedTx }),
        TransactionContextError,
      );
      await assertRejects(
        () => capturedTxDb.deleteById("items", "after_close"),
        TransactionContextError,
      );
      await assertRejects(
        () => capturedTxDb.atomic(async () => {}),
        TransactionContextError,
      );
      await assertRejects(
        async () => {
          backend.withTransaction(completedTx);
        },
        TransactionContextError,
      );
      await assertRejects(
        async () => {
          backend.onCommit(() => {}, { transaction: completedTx });
        },
        TransactionContextError,
      );
    });

    // Also verify invalid explicit transaction handle fails closed with native AsyncLocalStorage
    const nativeBackend = new MockTransactionBackend("native");
    const foreignTx = await nativeBackend.beginTransaction();
    await assertRejects(
      () => nativeBackend.atomic(async () => {}, { transaction: foreignTx }),
      TransactionContextError,
    );
    await foreignTx.rollback();
  },
);

Deno.test(
  "Transaction fallback: overlapping atomic() calls on distinct backend instances stay isolated",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backendA = new MockTransactionBackend("reqA");
      const backendB = new MockTransactionBackend("reqB");

      let bStartedResolve!: () => void;
      const bStarted = new Promise<void>((r) => {
        bStartedResolve = r;
      });
      let aCheckedResolve!: () => void;
      const aChecked = new Promise<void>((r) => {
        aCheckedResolve = r;
      });
      const events: string[] = [];
      let txA: Transaction | undefined;
      let txB: Transaction | undefined;

      const taskA = backendA.atomic(async (tx) => {
        txA = tx;
        const txDbA = backendA.withTransaction(tx);
        (tx as MockTransaction).record("A1");
        txDbA.onCommit(() => {
          events.push("commit_A");
        });
        await bStarted;
        // Unbound backend stays undefined; bound proxy sees exact txA
        assertEquals(backendA.getActiveTransaction(), undefined);
        assertStrictEquals(txDbA.getActiveTransaction(), tx);
        // Cross-backend binding must fail closed
        await assertRejects(
          async () => {
            backendA.withTransaction(txB!);
          },
          TransactionContextError,
        );
        (tx as MockTransaction).record("A2");
        aCheckedResolve();
      });

      const taskB = backendB.atomic(async (tx) => {
        txB = tx;
        const txDbB = backendB.withTransaction(tx);
        (tx as MockTransaction).record("B1");
        txDbB.onCommit(() => {
          events.push("commit_B_should_rollback");
        });
        bStartedResolve();
        await aChecked;
        assertEquals(backendB.getActiveTransaction(), undefined);
        assertStrictEquals(txDbB.getActiveTransaction(), tx);
        throw new Error("rollback B");
      });

      const [resA, resB] = await Promise.allSettled([taskA, taskB]);
      assertEquals(resA.status, "fulfilled");
      assertEquals(resB.status, "rejected");
      assertNotStrictEquals(txA, txB);
      assertEquals(backendA.transactions[0].committed, true);
      assertEquals(backendA.transactions[0].ops, ["A1", "A2"]);
      assertEquals(backendB.transactions[0].rolledBack, true);
      assertEquals(events, ["commit_A"]);
    });
  },
);

Deno.test(
  "Transaction fallback: unrelated standalone queries and onCommit() never join an active fallback transaction",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("standalone");
      registerBackend("default", backend);

      let txEntered!: () => void;
      const txStarted = new Promise<void>((r) => {
        txEntered = r;
      });
      let resumeTx!: () => void;
      const txGate = new Promise<void>((r) => {
        resumeTx = r;
      });
      const events: string[] = [];

      const activeTxTask = backend.atomic(async (tx) => {
        const txDb = backend.withTransaction(tx);
        await txDb.deleteById("accounts", "in_tx_row");
        txDb.onCommit(() => {
          events.push("tx_should_rollback");
        });
        txEntered();
        await txGate;
        throw new Error("tx rollback");
      });

      await txStarted;

      // Unrelated standalone caller outside atomic() must NOT see the fallback slot
      assertEquals(backend.getActiveTransaction(), undefined);
      await backend.deleteById("accounts", "standalone_row");
      backend.onCommit(() => {
        events.push("standalone_immediate");
      });

      // Standalone onCommit ran immediately, not deferred to activeTxTask
      assertEquals(events, ["standalone_immediate"]);
      assertEquals(backend.standaloneOps, ["delete:accounts:standalone_row"]);

      // Roll back the active atomic() transaction
      resumeTx();
      await assertRejects(() => activeTxTask, Error, "tx rollback");

      // Only the bound write belonged to the rolled-back transaction; standalone op stayed independent
      assertEquals(backend.transactions.length, 1);
      assertEquals(backend.transactions[0].rolledBack, true);
      assertEquals(backend.standaloneOps, ["delete:accounts:standalone_row"]);
      assertEquals(events, ["standalone_immediate"]);
    });
  },
);
