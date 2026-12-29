/**
 * Regression tests for transaction isolation when `AsyncLocalStorage`
 * (`node:async_hooks`) is unavailable (e.g. Browser, Service Worker, or
 * Cloudflare Workers without `nodejs_compat`).
 *
 * @module
 */

import {
  assertEquals,
  assertExists,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  atomic,
  AutoField,
  CharField,
  DatabaseBackend,
  ForeignKey,
  Manager,
  ManyToManyField,
  Model,
  onCommit,
  OnDelete,
  registerBackend,
  reset,
  TransactionContextError,
} from "../mod.ts";
import type {
  Aggregations,
  CompiledQuery,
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
    const active = this.resolveTransaction() as MockTransaction | undefined;
    if (active) {
      active.record(`delete:${tableName}:${String(id)}`);
    } else {
      this.standaloneOps.push(`delete:${tableName}:${String(id)}`);
    }
    return Promise.resolve();
  }
  /**
   * Non-allowlisted helper method used to verify `resolveTransaction()` fails
   * closed on stale `withTransaction(tx)` proxies.
   */
  customResolve(explicitTx?: Transaction): Transaction | undefined {
    return this.resolveTransaction(explicitTx);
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

Deno.test(
  "Transaction fallback: resolveTransaction() fails closed on stale withTransaction(tx) proxy outside allowlist",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new MockTransactionBackend("resolve_stale");
      let staleProxy!: MockTransactionBackend;

      await backend.atomic(async (tx) => {
        const txDb = backend.withTransaction(tx);
        staleProxy = txDb;
        // Non-allowlisted method on active proxy resolves tx
        assertStrictEquals(txDb.customResolve(), tx);
        // Unbound root backend returns undefined without ALS
        assertEquals(backend.customResolve(), undefined);
      });

      // After commit, calling non-allowlisted method on stale proxy MUST fail closed
      assertThrows(
        () => staleProxy.customResolve(),
        TransactionContextError,
      );

      // Even while a new transaction is active, the old proxy MUST still fail closed
      await backend.atomic(async (tx2) => {
        assertThrows(
          () => staleProxy.customResolve(),
          TransactionContextError,
        );
        assertThrows(
          () => staleProxy.customResolve(tx2),
          TransactionContextError,
        );
      });
    });

    // Also verify stale proxy fails closed under native AsyncLocalStorage even
    // while another atomic() transaction is active on the same backend
    const nativeBackend = new MockTransactionBackend("resolve_stale_native");
    let staleNativeProxy!: MockTransactionBackend;
    await nativeBackend.atomic(async (tx1) => {
      staleNativeProxy = nativeBackend.withTransaction(tx1);
      assertStrictEquals(staleNativeProxy.customResolve(), tx1);
    });
    assertThrows(
      () => staleNativeProxy.customResolve(),
      TransactionContextError,
    );
    await nativeBackend.atomic(async () => {
      assertThrows(
        () => staleNativeProxy.customResolve(),
        TransactionContextError,
      );
    });
  },
);

// ============================================================================
// Relation Hydration & Collector.delete() Fallback Regression Tests
// ============================================================================

class TxFallbackAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(TxFallbackAuthor);
  static override meta = {
    dbTable: "tx_fb_authors",
  };
}

class TxFallbackTag extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 50 });

  static objects = new Manager(TxFallbackTag);
  static override meta = {
    dbTable: "tx_fb_tags",
  };
}

class TxFallbackBook extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  author = new ForeignKey<TxFallbackAuthor>(TxFallbackAuthor, {
    onDelete: OnDelete.CASCADE,
    relatedName: "books",
  });
  tags = new ManyToManyField<TxFallbackTag>(TxFallbackTag, {
    relatedName: "books",
  });

  static objects = new Manager(TxFallbackBook);
  static override meta = {
    dbTable: "tx_fb_books",
  };
}

class TxFallbackNote extends Model {
  id = new AutoField({ primaryKey: true });
  body = new CharField({ maxLength: 200 });
  author = new ForeignKey<TxFallbackAuthor>(TxFallbackAuthor, {
    onDelete: OnDelete.SET_NULL,
    null: true,
    relatedName: "notes",
  });

  static objects = new Manager(TxFallbackNote);
  static override meta = {
    dbTable: "tx_fb_notes",
  };
}

class InMemoryRelationalMockBackend extends MockTransactionBackend {
  tables = new Map<string, Map<string, Record<string, unknown>>>();
  inlineSelectRelated = false;
  failDeleteOnTable: string | null = null;
  private _supportsTxDdl: boolean;

  constructor(name = "rel_mock", supportsTransactionalDDL = false) {
    super(name);
    this._supportsTxDdl = supportsTransactionalDDL;
  }

  override get supportsTransactionalDDL(): boolean {
    return this._supportsTxDdl;
  }

  private _table(tableName: string): Map<string, Record<string, unknown>> {
    let t = this.tables.get(tableName);
    if (!t) {
      t = new Map();
      this.tables.set(tableName, t);
    }
    return t;
  }

  private _recordOp(op: string): void {
    const active = this.resolveTransaction() as MockTransaction | undefined;
    if (active) {
      active.record(op);
    } else {
      this.standaloneOps.push(op);
    }
  }

  seed(tableName: string, row: Record<string, unknown>): void {
    const pk = row.id ?? `${tableName}_${this._table(tableName).size + 1}`;
    this._table(tableName).set(String(pk), { ...row, id: pk });
  }

  override tableExists(tableName: string): Promise<boolean> {
    this._recordOp(`tableExists:${tableName}`);
    return Promise.resolve(this.tables.has(tableName));
  }

  override execute<T extends Model>(
    state: QueryState<T>,
  ): Promise<Record<string, unknown>[]> {
    this._recordOp(`execute:${new state.model().getTableName()}`);
    const tableName = new state.model().getTableName();
    let rows = Array.from(this._table(tableName).values()).map((r) => ({
      ...r,
    }));

    for (const f of state.filters) {
      rows = rows.filter((row) => {
        const val = row[f.field];
        if (f.lookup === "exact") return val === f.value;
        if (f.lookup === "in" && Array.isArray(f.value)) {
          return f.value.includes(val);
        }
        return true;
      });
    }

    if (
      this.inlineSelectRelated &&
      state.selectRelated.includes("author") &&
      tableName === "tx_fb_books"
    ) {
      const authors = this._table("tx_fb_authors");
      rows = rows.map((row) => {
        const authorRow = authors.get(String(row.author_id));
        if (authorRow) {
          return {
            ...row,
            __selectRelated: { author: { ...authorRow } },
          };
        }
        return row;
      });
    }

    return Promise.resolve(rows);
  }

  override insert<T extends Model>(
    instance: T,
  ): Promise<Record<string, unknown>> {
    const tableName = instance.getTableName();
    this._recordOp(`insert:${tableName}`);
    const data = { ...instance.toDB() };
    if (data.id === null || data.id === undefined) {
      data.id = this._table(tableName).size + 1;
    }
    this._table(tableName).set(String(data.id), data);
    return Promise.resolve({ ...data });
  }

  override update<T extends Model>(instance: T): Promise<void> {
    const tableName = instance.getTableName();
    const data = { ...instance.toDB() };
    this._recordOp(`update:${tableName}:${String(data.id)}`);
    this._table(tableName).set(String(data.id), data);
    return Promise.resolve();
  }

  override partialUpdate<T extends Model>(
    instance: T,
    fields: string[],
  ): Promise<void> {
    const tableName = instance.getTableName();
    const full = instance.toDB();
    this._recordOp(
      `partialUpdate:${tableName}:${String(full.id)}:${fields.join(",")}`,
    );
    const existing = this._table(tableName).get(String(full.id)) ?? {};
    const updated = { ...existing };
    for (const f of fields) {
      const col = this.resolveFieldColumnName(instance, f);
      if (col in full) updated[col] = full[col];
    }
    this._table(tableName).set(String(full.id), updated);
    return Promise.resolve();
  }

  override delete<T extends Model>(instance: T): Promise<void> {
    const tableName = instance.getTableName();
    const id = instance.pk;
    this._recordOp(`delete:${tableName}:${String(id)}`);
    if (this.failDeleteOnTable === tableName) {
      return Promise.reject(
        new Error(`simulated delete failure on ${tableName}`),
      );
    }
    this._table(tableName).delete(String(id));
    return Promise.resolve();
  }

  override deleteMany<T extends Model>(state: QueryState<T>): Promise<number> {
    const tableName = new state.model().getTableName();
    this._recordOp(`deleteMany:${tableName}`);
    const table = this._table(tableName);
    let count = 0;
    for (const [key, row] of Array.from(table.entries())) {
      const matches = state.filters.every((f) =>
        f.lookup === "exact" ? row[f.field] === f.value : true
      );
      if (matches) {
        table.delete(key);
        count++;
      }
    }
    return Promise.resolve(count);
  }
}

Deno.test(
  "Transaction fallback: related instances hydrated via selectRelated() and prefetchRelated() unwrap transaction proxy",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new InMemoryRelationalMockBackend("hydrate_unwrap");
      registerBackend("default", backend);

      backend.seed("tx_fb_authors", { id: 1, name: "Ada" });
      backend.seed("tx_fb_books", { id: 10, title: "Notes", author_id: 1 });
      backend.seed("tx_fb_tags", { id: 100, label: "math" });
      backend.seed("tx_fb_books_tags", {
        id: 1000,
        txfallbackbook_id: 10,
        txfallbacktag_id: 100,
      });

      let joinAuthor!: TxFallbackAuthor;
      let separateAuthor!: TxFallbackAuthor;
      let prefetchedBook!: TxFallbackBook;
      let prefetchedForwardTag!: TxFallbackTag;
      let prefetchedReverseBook!: TxFallbackBook;

      await backend.atomic(async (tx) => {
        // 1. selectRelated() via SQL JOIN (__selectRelated) path
        backend.inlineSelectRelated = true;
        const joinedBook = await TxFallbackBook.objects
          .using(backend, { transaction: tx })
          .selectRelated("author")
          .first();
        assertExists(joinedBook);
        joinAuthor = joinedBook.author.get();

        // 2. selectRelated() via separate-query fallback path
        backend.inlineSelectRelated = false;
        const separateBook = await TxFallbackBook.objects
          .using(backend, { transaction: tx })
          .selectRelated("author")
          .first();
        assertExists(separateBook);
        separateAuthor = separateBook.author.get();

        // 3. prefetchRelated() reverse ForeignKey path
        const authors = await TxFallbackAuthor.objects
          .using(backend, { transaction: tx })
          .prefetchRelated("books")
          .fetch();
        const authorBooks = (
          await authors.array()[0]
            .getRelatedManager("books")!
            .all()
            .fetch()
        ).array();
        assertEquals(authorBooks.length, 1);
        prefetchedBook = authorBooks[0] as TxFallbackBook;

        // 4. prefetchRelated() forward ManyToMany path
        const booksWithTags = await TxFallbackBook.objects
          .using(backend, { transaction: tx })
          .prefetchRelated("tags")
          .fetch();
        const bookTags = await booksWithTags.array()[0].tags.all();
        assertEquals(bookTags.length, 1);
        prefetchedForwardTag = bookTags[0];

        // 5. prefetchRelated() reverse ManyToMany path
        const tagsWithBooks = await TxFallbackTag.objects
          .using(backend, { transaction: tx })
          .prefetchRelated("books")
          .fetch();
        const tagBooks = await tagsWithBooks.array()[0]
          .getReverseManyToManyManager("books")!
          .all();
        assertEquals(tagBooks.length, 1);
        prefetchedReverseBook = tagBooks[0] as TxFallbackBook;
      });

      // After commit (tx is closed/stale), post-transaction .save() and .delete()
      // on EVERY hydrated related instance MUST succeed without TransactionContextError.
      joinAuthor.name.set("Ada Lovelace");
      await joinAuthor.save();

      separateAuthor.name.set("Augusta Ada");
      await separateAuthor.save();

      prefetchedBook.title.set("Analytical Engine Notes");
      await prefetchedBook.save();

      prefetchedForwardTag.label.set("computing");
      await prefetchedForwardTag.save();

      prefetchedReverseBook.title.set("Updated Reverse M2M Book");
      await prefetchedReverseBook.save();

      assertEquals(
        backend.tables.get("tx_fb_authors")?.get("1")?.name,
        "Augusta Ada",
      );
      assertEquals(
        backend.tables.get("tx_fb_books")?.get("10")?.title,
        "Updated Reverse M2M Book",
      );
      assertEquals(
        backend.tables.get("tx_fb_tags")?.get("100")?.label,
        "computing",
      );

      // Post-transaction .delete() must also succeed cleanly
      await prefetchedForwardTag.delete();
      await prefetchedReverseBook.delete();
      await joinAuthor.delete();
      assertEquals(backend.tables.get("tx_fb_tags")?.size, 0);
      assertEquals(backend.tables.get("tx_fb_books")?.size, 0);
      assertEquals(backend.tables.get("tx_fb_authors")?.size, 0);
    });
  },
);

Deno.test(
  "Transaction fallback: Collector.delete() binds its internal atomic() transaction without AsyncLocalStorage",
  async () => {
    await withoutAsyncLocalStorage(async () => {
      const backend = new InMemoryRelationalMockBackend("collector_tx", true);
      registerBackend("default", backend);

      backend.seed("tx_fb_authors", { id: 1, name: "Grace" });
      backend.seed("tx_fb_books", { id: 10, title: "Compilers", author_id: 1 });
      backend.seed("tx_fb_notes", { id: 20, body: "Surviving", author_id: 1 });
      backend.seed("tx_fb_books_tags", {
        id: 1000,
        txfallbackbook_id: 10,
        txfallbacktag_id: 100,
      });

      const author = await TxFallbackAuthor.objects.filter({ id: 1 }).first();
      assertExists(author);
      backend.standaloneOps.length = 0;

      // 1. Standalone delete() opens an internal atomic() transaction and binds
      // all SET_NULL partialUpdate, M2M deleteMany, and cascaded delete writes to tx.
      await author.delete();

      assertEquals(backend.transactions.length, 1);
      assertEquals(backend.transactions[0].committed, true);
      // Collector.collect() runs before delete(), so only read ops may appear in
      // standaloneOps; zero write operations may escape outside the transaction!
      const escapedWrites = backend.standaloneOps.filter((op) =>
        op.startsWith("partialUpdate:") ||
        op.startsWith("deleteMany:") ||
        op.startsWith("delete:")
      );
      assertEquals(escapedWrites, []);
      assertEquals(
        backend.transactions[0].ops.includes(
          "partialUpdate:tx_fb_notes:20:author",
        ),
        true,
      );
      assertEquals(
        backend.transactions[0].ops.includes("deleteMany:tx_fb_books_tags"),
        true,
      );
      assertEquals(
        backend.transactions[0].ops.includes("delete:tx_fb_books:10"),
        true,
      );
      assertEquals(
        backend.transactions[0].ops.includes("delete:tx_fb_authors:1"),
        true,
      );

      // 2. Rollback: if a later delete fails mid-cascade, Collector's internal
      // transaction rolls back with zero writes escaping outside tx.
      backend.seed("tx_fb_authors", { id: 2, name: "Alan" });
      backend.seed("tx_fb_books", { id: 11, title: "Turing", author_id: 2 });
      backend.seed("tx_fb_notes", { id: 21, body: "Note", author_id: 2 });
      const author2 = await TxFallbackAuthor.objects.filter({ id: 2 }).first();
      assertExists(author2);
      backend.standaloneOps.length = 0;
      backend.failDeleteOnTable = "tx_fb_authors";

      await assertRejects(
        () => author2.delete(),
        Error,
        "simulated delete failure on tx_fb_authors",
      );
      assertEquals(backend.transactions.length, 2);
      assertEquals(backend.transactions[1].rolledBack, true);
      const escapedOnRollback = backend.standaloneOps.filter((op) =>
        op.startsWith("partialUpdate:") ||
        op.startsWith("deleteMany:") ||
        op.startsWith("delete:")
      );
      assertEquals(escapedOnRollback, []);

      // 3. Explicit outer transaction: author.delete({ transaction: outerTx })
      // binds Collector's nested atomic() savepoint to outerTx without ALS.
      backend.failDeleteOnTable = null;
      backend.seed("tx_fb_authors", { id: 3, name: "Barbara" });
      backend.seed("tx_fb_books", { id: 12, title: "CLU", author_id: 3 });
      const author3 = await TxFallbackAuthor.objects.filter({ id: 3 }).first();
      assertExists(author3);
      backend.standaloneOps.length = 0;

      await backend.atomic(async (outerTx) => {
        await author3.delete({ transaction: outerTx });
      });
      assertEquals(backend.transactions.length, 3);
      assertEquals(backend.transactions[2].committed, true);
      assertEquals(backend.standaloneOps, []);
      assertEquals(
        backend.transactions[2].ops.includes("delete:tx_fb_books:12"),
        true,
      );
      assertEquals(
        backend.transactions[2].ops.includes("delete:tx_fb_authors:3"),
        true,
      );
    });
  },
);
