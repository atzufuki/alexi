/**
 * SQLite Backend Tests
 *
 * Tests for the SQLite database backend. These tests use an in-memory SQLite
 * database so no external setup is required. They do require `--unstable-ffi`
 * at runtime (the `deno task test` configuration already passes this flag).
 *
 * All tests are nested as sub-steps of a single outer test so that the FFI
 * dynamic library loaded by `@db/sqlite` (a module-level side effect) is not
 * incorrectly blamed on any individual inner test by Deno's resource sanitizer.
 *
 * @module
 */

import {
  assertEquals,
  assertExists,
  assertNotEquals,
  assertRejects,
} from "jsr:@std/assert@1";
import {
  atomic,
  AutoField,
  BooleanField,
  CharField,
  DateTimeField,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  OnDelete,
  TextField,
  TransactionContextError,
} from "@alexi/core/db";
import type { Transaction } from "@alexi/core/db";
import { registerBackend, reset } from "@alexi/core/db/setup";
import { _setAsyncStorageLoaderForTesting } from "../core/db/transaction.ts";
import { SQLiteBackend } from "./backend.ts";
import { SQLiteSchemaEditor } from "./schema_editor.ts";
import {
  fromSQLiteValue,
  SQLiteQueryBuilder,
  toSQLiteValue,
} from "./query_builder.ts";

// ============================================================================
// Test Models
// ============================================================================

class SqliteTestArticle extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  content = new TextField({ blank: true });
  views = new IntegerField({ default: 0 });
  published = new BooleanField({ default: false });
  createdAt = new DateTimeField({ autoNowAdd: true });

  static objects = new Manager(SqliteTestArticle);
  static override meta = {
    dbTable: "test_articles",
  };
}

// ----------------------------------------------------------------------------
// FK test models — used for issue #280 regression test.
// SqliteFkAuthor has a custom dbTable that differs from the lowercased class
// name, so naive `modelName.toLowerCase()` would produce the wrong table name.
// ----------------------------------------------------------------------------

class SqliteFkAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(SqliteFkAuthor);
  static override meta = {
    dbTable: "fk_authors", // differs from "sqlitefkauthor" / "sqlitefkauthors"
  };
}

class SqliteFkPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  author = new ForeignKey<SqliteFkAuthor>("SqliteFkAuthor", {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(SqliteFkPost);
  static override meta = {
    dbTable: "fk_posts",
  };
}

// ============================================================================
// Test Setup Helpers
// ============================================================================

async function createBackend(): Promise<SQLiteBackend> {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await backend.connect();
  await backend.executeRaw(`
    CREATE TABLE IF NOT EXISTS "test_articles" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT,
      "title" TEXT NOT NULL,
      "content" TEXT,
      "views" INTEGER DEFAULT 0,
      "published" INTEGER DEFAULT 0,
      "createdAt" TEXT
    )
  `);
  registerBackend("default", backend);
  return backend;
}

async function teardownBackend(backend: SQLiteBackend): Promise<void> {
  try {
    await backend.executeRaw(`DROP TABLE IF EXISTS "test_articles"`);
  } catch {
    // ignore
  }
  await reset();
  await backend.disconnect();
}

// ============================================================================
// Test Suite
//
// Wrapped in a single outer Deno.test with sanitizeResources: false because
// @db/sqlite loads an FFI dynamic library at module evaluation time. Deno's
// resource sanitizer would otherwise flag the first sub-test that triggers the
// import as a "dynamic library leak" even though the library is intentionally
// kept alive for the lifetime of the process.
// ============================================================================

Deno.test({
  name: "SQLiteBackend",
  sanitizeResources: false,
  async fn(t) {
    // ============================================================================
    // Connection Tests
    // ============================================================================

    await t.step("connect and disconnect", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });

      assertEquals(backend.isConnected, false);

      await backend.connect();
      assertEquals(backend.isConnected, true);

      await backend.disconnect();
      assertEquals(backend.isConnected, false);
    });

    await t.step("double connect is idempotent", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });

      await backend.connect();
      await backend.connect(); // Should not throw

      assertEquals(backend.isConnected, true);

      await backend.disconnect();
    });

    await t.step("db getter throws when not connected", () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      let threw = false;
      try {
        void backend.db;
      } catch {
        threw = true;
      }
      assertEquals(threw, true);
    });

    // ============================================================================
    // CRUD Tests
    // ============================================================================

    await t.step("insert and getById", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("Hello World");
        article.content.set("Some content");
        article.views.set(10);

        const result = await backend.insert(article);

        assertExists(result.id);
        assertEquals(result.title, "Hello World");
        assertEquals(result.content, "Some content");
        assertEquals(result.views, 10);

        // getById
        const fetched = await backend.getById(SqliteTestArticle, result.id);
        assertExists(fetched);
        assertEquals(fetched!.title, "Hello World");
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("getById returns null for missing record", async () => {
      const backend = await createBackend();

      try {
        const result = await backend.getById(SqliteTestArticle, 99999);
        assertEquals(result, null);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("existsById", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("Exists Test");
        const result = await backend.insert(article);

        assertEquals(
          await backend.existsById(SqliteTestArticle, result.id),
          true,
        );
        assertEquals(
          await backend.existsById(SqliteTestArticle, 99999),
          false,
        );
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("update", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("Original Title");
        article.views.set(0);
        const inserted = await backend.insert(article);

        // Set the generated ID back on the instance and update fields.
        article.id.set(inserted.id as number);
        article.title.set("Updated Title");
        article.views.set(42);
        await backend.update(article);

        const fetched = await backend.getById(SqliteTestArticle, inserted.id);
        assertEquals(fetched!.title, "Updated Title");
        assertEquals(fetched!.views, 42);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("partialUpdate", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("Partial Test");
        article.views.set(5);
        const inserted = await backend.insert(article);

        article.id.set(inserted.id as number);
        article.title.set("Changed Title");
        article.views.set(999); // should NOT be written
        await backend.partialUpdate(article, ["title"]);

        const fetched = await backend.getById(SqliteTestArticle, inserted.id);
        assertEquals(fetched!.title, "Changed Title");
        assertEquals(fetched!.views, 5); // unchanged
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("delete", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("To Delete");
        const inserted = await backend.insert(article);

        article.id.set(inserted.id as number);
        await backend.delete(article);

        const fetched = await backend.getById(SqliteTestArticle, inserted.id);
        assertEquals(fetched, null);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("deleteById", async () => {
      const backend = await createBackend();

      try {
        const article = new SqliteTestArticle();
        article.title.set("To Delete By Id");
        const inserted = await backend.insert(article);

        await backend.deleteById("test_articles", inserted.id);

        const fetched = await backend.getById(SqliteTestArticle, inserted.id);
        assertEquals(fetched, null);
      } finally {
        await teardownBackend(backend);
      }
    });

    // ============================================================================
    // Query / Execute Tests
    // ============================================================================

    await t.step("execute (select all)", async () => {
      const backend = await createBackend();

      try {
        for (const title of ["Alpha", "Beta", "Gamma"]) {
          const a = new SqliteTestArticle();
          a.title.set(title);
          await backend.insert(a);
        }

        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.all() as any)._state;
        const rows = await backend.execute(state);
        assertEquals(rows.length, 3);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("count", async () => {
      const backend = await createBackend();

      try {
        for (let i = 0; i < 5; i++) {
          const a = new SqliteTestArticle();
          a.title.set(`Article ${i}`);
          await backend.insert(a);
        }

        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.all() as any)._state;
        const n = await backend.count(state);
        assertEquals(n, 5);
      } finally {
        await teardownBackend(backend);
      }
    });

    // ============================================================================
    // Bulk Operation Tests
    // ============================================================================

    await t.step("bulkInsert", async () => {
      const backend = await createBackend();

      try {
        const instances: SqliteTestArticle[] = [];
        for (let i = 0; i < 3; i++) {
          const a = new SqliteTestArticle();
          a.title.set(`Bulk ${i}`);
          a.views.set(i * 10);
          instances.push(a);
        }

        const results = await backend.bulkInsert(instances);
        assertEquals(results.length, 3);
        for (const r of results) {
          assertExists(r.id);
        }
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("bulkUpdate", async () => {
      const backend = await createBackend();

      try {
        const instances: SqliteTestArticle[] = [];
        for (let i = 0; i < 3; i++) {
          const a = new SqliteTestArticle();
          a.title.set(`Update ${i}`);
          a.views.set(0);
          const r = await backend.insert(a);
          a.id.set(r.id as number);
          a.views.set(i + 100);
          instances.push(a);
        }

        const count = await backend.bulkUpdate(instances, ["views"]);
        assertEquals(count, 3);

        for (const a of instances) {
          const fetched = await backend.getById(SqliteTestArticle, a.id.get());
          assertNotEquals(fetched!.views, 0);
        }
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("deleteMany", async () => {
      const backend = await createBackend();

      try {
        for (let i = 0; i < 4; i++) {
          const a = new SqliteTestArticle();
          a.title.set(`Delete Many ${i}`);
          a.views.set(i < 2 ? 1 : 99);
          await backend.insert(a);
        }

        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.filter({ views: 1 }) as any)
          ._state;
        const deleted = await backend.deleteMany(state);
        assertEquals(deleted, 2);

        // deno-lint-ignore no-explicit-any
        const remaining = (SqliteTestArticle.objects.all() as any)._state;
        assertEquals(await backend.count(remaining), 2);
      } finally {
        await teardownBackend(backend);
      }
    });

    // ============================================================================
    // Transaction Tests
    // ============================================================================

    await t.step("transaction commit", async () => {
      const backend = await createBackend();

      try {
        const txn = await backend.beginTransaction();
        assertEquals(txn.isActive, true);

        const article = new SqliteTestArticle();
        article.title.set("In Transaction");
        await backend.insert(article);

        await txn.commit();
        assertEquals(txn.isActive, false);

        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.all() as any)._state;
        assertEquals(await backend.count(state), 1);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("transaction rollback", async () => {
      const backend = await createBackend();

      try {
        const txn = await backend.beginTransaction();

        const article = new SqliteTestArticle();
        article.title.set("Should Rollback");
        await backend.insert(article);

        await txn.rollback();
        assertEquals(txn.isActive, false);

        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.all() as any)._state;
        assertEquals(await backend.count(state), 0);
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("committed transaction cannot be re-committed", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();

      try {
        const txn = await backend.beginTransaction();
        await txn.commit();

        await assertRejects(
          () => txn.commit(),
          Error,
          "no longer active",
        );
      } finally {
        await backend.disconnect();
      }
    });

    await t.step(
      "atomic() with AsyncLocalStorage: standalone read/insert/update/delete/executeRaw wait until transaction finishes without deadlocking in-tx or nested savepoints (issue #561)",
      async () => {
        const backend = await createBackend();

        try {
          const seeded = await SqliteTestArticle.objects.create({
            title: "Seeded",
            views: 1,
          });
          const toUpdate = await SqliteTestArticle.objects.create({
            title: "BeforeUpdate",
            views: 2,
          });
          const toDelete = await SqliteTestArticle.objects.create({
            title: "ToDelete",
            views: 3,
          });

          let txEntered!: () => void;
          const txStarted = new Promise<void>((r) => {
            txEntered = r;
          });
          let releaseTx!: () => void;
          const txGate = new Promise<void>((r) => {
            releaseTx = r;
          });

          const txTask = backend.atomic(async () => {
            await SqliteTestArticle.objects.create({
              title: "TxUncommitted",
              views: 100,
            });

            // Nested savepoint that rolls back must not deadlock or abort outer tx
            await assertRejects(
              async () => {
                await backend.atomic(async () => {
                  await SqliteTestArticle.objects.create({
                    title: "TxInnerRolledBack",
                    views: 101,
                  });
                  throw new Error("inner rollback");
                });
              },
              Error,
              "inner rollback",
            );

            // Nested savepoint that succeeds stays in outer tx until outer rollback
            await backend.atomic(async () => {
              await SqliteTestArticle.objects.create({
                title: "TxInnerKept",
                views: 102,
              });
            });

            txEntered();
            await txGate;

            // After standalone operations are queued, in-tx operations must
            // still execute immediately without deadlocking and see tx writes.
            const inTxTitles = (
              await SqliteTestArticle.objects.all().orderBy("id").fetch()
            ).array().map((a) => a.title.get());
            assertEquals(inTxTitles, [
              "Seeded",
              "BeforeUpdate",
              "ToDelete",
              "TxUncommitted",
              "TxInnerKept",
            ]);

            const rawInTx = await backend.executeRaw<{ title: string }>(
              'SELECT title FROM "test_articles" WHERE title = ?',
              ["TxUncommitted"],
            );
            assertEquals(rawInTx.length, 1);

            throw new Error("outer rollback");
          });

          await txStarted;

          // Launch unrelated standalone operations concurrently outside txTask's ALS context
          let readSettled = false;
          let rawReadSettled = false;
          let insertSettled = false;
          let updateSettled = false;
          let deleteSettled = false;
          let bulkInsertSettled = false;

          const standaloneRead = SqliteTestArticle.objects.all().orderBy("id")
            .fetch().then((qs) => {
              readSettled = true;
              return qs.array().map((a) => a.title.get());
            });

          const standaloneRawRead = backend.executeRaw<{ title: string }>(
            'SELECT title FROM "test_articles" ORDER BY id',
          ).then((rows) => {
            rawReadSettled = true;
            return rows.map((r) => r.title);
          });

          const standaloneInsert = SqliteTestArticle.objects.create({
            title: "StandaloneInserted",
            views: 10,
          }).then((a) => {
            insertSettled = true;
            return a;
          });

          const standaloneUpdate = SqliteTestArticle.objects
            .filter({ id: toUpdate.id.get() })
            .update({ title: "StandaloneUpdated" })
            .then((n) => {
              updateSettled = true;
              return n;
            });

          const standaloneDelete = backend.deleteById(
            "test_articles",
            toDelete.id.get(),
          ).then(() => {
            deleteSettled = true;
          });

          const bulkArt = new SqliteTestArticle();
          bulkArt.title.set("StandaloneBulk");
          const standaloneBulkInsert = backend.bulkInsert([bulkArt]).then(
            (rows) => {
              bulkInsertSettled = true;
              return rows;
            },
          );

          // None of the standalone operations may execute while the active tx is open
          await new Promise((r) => setTimeout(r, 15));
          assertEquals(readSettled, false);
          assertEquals(rawReadSettled, false);
          assertEquals(insertSettled, false);
          assertEquals(updateSettled, false);
          assertEquals(deleteSettled, false);
          assertEquals(bulkInsertSettled, false);

          // Roll back the active transaction; queued standalone ops now run outside it
          releaseTx();
          await assertRejects(() => txTask, Error, "outer rollback");

          const [readTitles, rawTitles, insertedRow, updatedCount] =
            await Promise.all([
              standaloneRead,
              standaloneRawRead,
              standaloneInsert,
              standaloneUpdate,
              standaloneDelete,
              standaloneBulkInsert,
            ]);

          // 1. Standalone reads never observed uncommitted tx writes
          assertEquals(readTitles, ["Seeded", "BeforeUpdate", "ToDelete"]);
          assertEquals(rawTitles, ["Seeded", "BeforeUpdate", "ToDelete"]);
          assertExists(insertedRow.id.get());
          assertEquals(updatedCount, 1);

          // 2. Standalone insert, update, delete, and bulkInsert survived tx rollback
          const finalTitles = (
            await SqliteTestArticle.objects.all().orderBy("id").fetch()
          ).array().map((a) => a.title.get()).sort();
          assertEquals(
            finalTitles,
            [
              seeded.title.get(),
              "StandaloneBulk",
              "StandaloneInserted",
              "StandaloneUpdated",
            ].sort(),
          );
        } finally {
          await teardownBackend(backend);
        }
      },
    );

    await t.step(
      "atomic() without AsyncLocalStorage: standalone operations wait outside active tx while explicit tx / withTransaction(tx) / nested savepoints run without deadlocking (issue #561)",
      async () => {
        const backend = await createBackend();
        _setAsyncStorageLoaderForTesting(() => Promise.resolve(null));

        try {
          const seeded = await SqliteTestArticle.objects.create({
            title: "Seeded",
            views: 1,
          });
          const toUpdate = await SqliteTestArticle.objects.create({
            title: "BeforeUpdate",
            views: 2,
          });
          const toDelete = await SqliteTestArticle.objects.create({
            title: "ToDelete",
            views: 3,
          });

          let txEntered!: () => void;
          const txStarted = new Promise<void>((r) => {
            txEntered = r;
          });
          let releaseTx!: () => void;
          const txGate = new Promise<void>((r) => {
            releaseTx = r;
          });
          let capturedTx!: Transaction;

          const txTask = backend.atomic(async (tx) => {
            capturedTx = tx;
            const txDb = backend.withTransaction(tx);

            await SqliteTestArticle.objects.using(txDb).create({
              title: "TxUncommitted",
              views: 100,
            });

            // Explicit nested savepoint via txDb.atomic() that rolls back
            await assertRejects(
              async () => {
                await txDb.atomic(async (innerTx) => {
                  await SqliteTestArticle.objects
                    .using(backend, { transaction: innerTx })
                    .create({ title: "TxInnerRolledBack", views: 101 });
                  throw new Error("inner rollback no-als");
                });
              },
              Error,
              "inner rollback no-als",
            );

            // Explicit nested savepoint via atomic(..., { transaction: tx }) that succeeds
            await atomic(
              async (innerTx) => {
                const innerBulk = new SqliteTestArticle();
                innerBulk.title.set("TxInnerBulk");
                await backend.bulkInsert([innerBulk], { transaction: innerTx });
              },
              { transaction: tx },
            );

            txEntered();
            await txGate;

            // Explicit tx operations must still execute immediately while standalone ops are queued
            const rawInTx = await backend.executeRaw<{ title: string }>(
              'SELECT title FROM "test_articles" ORDER BY id',
              [],
              { transaction: tx },
            );
            assertEquals(rawInTx.map((r) => r.title), [
              "Seeded",
              "BeforeUpdate",
              "ToDelete",
              "TxUncommitted",
              "TxInnerBulk",
            ]);

            throw new Error("outer rollback no-als");
          });

          await txStarted;

          // Unlinked concurrent atomic() without ALS still fails closed
          await assertRejects(
            () => backend.atomic(async () => {}),
            TransactionContextError,
          );

          // Concurrent standalone operations on unbound backend must wait until tx finishes
          let readSettled = false;
          let rawReadSettled = false;
          let insertSettled = false;
          let updateSettled = false;
          let deleteSettled = false;
          let bulkInsertSettled = false;

          const standaloneRead = SqliteTestArticle.objects.all().orderBy("id")
            .fetch().then((qs) => {
              readSettled = true;
              return qs.array().map((a) => a.title.get());
            });

          const standaloneRawRead = backend.executeRaw<{ title: string }>(
            'SELECT title FROM "test_articles" ORDER BY id',
          ).then((rows) => {
            rawReadSettled = true;
            return rows.map((r) => r.title);
          });

          const standaloneInsert = SqliteTestArticle.objects.create({
            title: "StandaloneInserted",
            views: 10,
          }).then((a) => {
            insertSettled = true;
            return a;
          });

          toUpdate.title.set("StandaloneUpdated");
          const standaloneUpdate = backend.update(toUpdate).then(() => {
            updateSettled = true;
          });

          const standaloneDelete = backend.delete(toDelete).then(() => {
            deleteSettled = true;
          });

          const bulkArt = new SqliteTestArticle();
          bulkArt.title.set("StandaloneBulk");
          const standaloneBulkInsert = backend.bulkInsert([bulkArt]).then(
            (rows) => {
              bulkInsertSettled = true;
              return rows;
            },
          );

          await new Promise((r) => setTimeout(r, 15));
          assertEquals(readSettled, false);
          assertEquals(rawReadSettled, false);
          assertEquals(insertSettled, false);
          assertEquals(updateSettled, false);
          assertEquals(deleteSettled, false);
          assertEquals(bulkInsertSettled, false);

          releaseTx();
          await assertRejects(() => txTask, Error, "outer rollback no-als");

          const [readTitles, rawTitles, insertedRow] = await Promise.all([
            standaloneRead,
            standaloneRawRead,
            standaloneInsert,
            standaloneUpdate,
            standaloneDelete,
            standaloneBulkInsert,
          ]);

          // 1. Standalone reads never observed uncommitted writes
          assertEquals(readTitles, ["Seeded", "BeforeUpdate", "ToDelete"]);
          assertEquals(rawTitles, ["Seeded", "BeforeUpdate", "ToDelete"]);
          assertExists(insertedRow.id.get());

          // 2. Standalone insert, update, delete, and bulkInsert survived rollback
          const finalTitles = (
            await SqliteTestArticle.objects.all().orderBy("id").fetch()
          ).array().map((a) => a.title.get()).sort();
          assertEquals(
            finalTitles,
            [
              seeded.title.get(),
              "StandaloneBulk",
              "StandaloneInserted",
              "StandaloneUpdated",
            ].sort(),
          );

          // 3. Stale explicit transaction handle fails closed immediately
          await assertRejects(
            () =>
              backend.executeRaw("SELECT 1", [], { transaction: capturedTx }),
            TransactionContextError,
          );
        } finally {
          _setAsyncStorageLoaderForTesting(null);
          await teardownBackend(backend);
        }
      },
    );

    await t.step(
      "atomic() with AsyncLocalStorage: concurrent transactions queue cleanly instead of failing with nested BEGIN (issue #561)",
      async () => {
        const backend = await createBackend();

        try {
          let txAEntered!: () => void;
          const txAStarted = new Promise<void>((r) => {
            txAEntered = r;
          });
          let releaseTxA!: () => void;
          const txAGate = new Promise<void>((r) => {
            releaseTxA = r;
          });
          let txBStarted = false;

          const txA = backend.atomic(async () => {
            await SqliteTestArticle.objects.create({ title: "FromTxA" });
            txAEntered();
            await txAGate;
            throw new Error("rollback A");
          });

          await txAStarted;

          const txB = backend.atomic(async () => {
            txBStarted = true;
            // Must not see uncommitted row from rolled-back txA
            const seen = (await SqliteTestArticle.objects.all().fetch())
              .array().map((a) => a.title.get());
            assertEquals(seen, []);
            await SqliteTestArticle.objects.create({ title: "FromTxB" });
            return "ok-B";
          });

          await new Promise((r) => setTimeout(r, 15));
          assertEquals(txBStarted, false);

          releaseTxA();
          await assertRejects(() => txA, Error, "rollback A");
          assertEquals(await txB, "ok-B");

          const finalTitles = (await SqliteTestArticle.objects.all().fetch())
            .array().map((a) => a.title.get());
          assertEquals(finalTitles, ["FromTxB"]);
        } finally {
          await teardownBackend(backend);
        }
      },
    );

    await t.step(
      "copyForTest() preserves independent connection locking from original backend (issue #561)",
      async () => {
        const tmpDir = await Deno.makeTempDir();
        const dbPath = `${tmpDir}/lock_isolation.db`;
        const original = new SQLiteBackend({ path: dbPath });
        await original.connect();
        await original.executeRaw(`
          CREATE TABLE IF NOT EXISTS "test_articles" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "title" TEXT NOT NULL,
            "content" TEXT,
            "views" INTEGER DEFAULT 0,
            "published" INTEGER DEFAULT 0,
            "createdAt" TEXT
          )
        `);
        const copy = await original.copyForTest();

        try {
          let origEntered!: () => void;
          const origStarted = new Promise<void>((r) => {
            origEntered = r;
          });
          let releaseOrig!: () => void;
          const origGate = new Promise<void>((r) => {
            releaseOrig = r;
          });

          const origTx = original.atomic(async () => {
            await original.executeRaw(
              'INSERT INTO "test_articles" ("title") VALUES (?)',
              ["OrigUncommitted"],
            );
            origEntered();
            await origGate;
            throw new Error("rollback orig");
          });

          await origStarted;

          // Operations and transactions on `copy` must complete immediately
          // even while `original` holds an open atomic() transaction.
          await copy.atomic(async () => {
            await copy.executeRaw(
              'INSERT INTO "test_articles" ("title") VALUES (?)',
              ["CopyCommitted"],
            );
          });
          const copyRows = await copy.executeRaw<{ title: string }>(
            'SELECT title FROM "test_articles"',
          );
          assertEquals(copyRows.map((r) => r.title), ["CopyCommitted"]);

          releaseOrig();
          await assertRejects(() => origTx, Error, "rollback orig");

          const origRows = await original.executeRaw<{ title: string }>(
            'SELECT title FROM "test_articles"',
          );
          assertEquals(origRows, []);
        } finally {
          await copy.destroyTestCopy();
          await original.disconnect();
          await Deno.remove(tmpDir, { recursive: true });
        }
      },
    );

    await t.step(
      "disconnect() rejects queued standalone waiters instead of hanging (issue #561)",
      async () => {
        const backend = await createBackend();

        let txEntered!: () => void;
        const txStarted = new Promise<void>((r) => {
          txEntered = r;
        });
        let releaseTx!: () => void;
        const txGate = new Promise<void>((r) => {
          releaseTx = r;
        });

        const txTask = backend.atomic(async () => {
          txEntered();
          await txGate;
        });

        await txStarted;

        const queuedRead = backend.executeRaw("SELECT 1");

        await backend.disconnect();
        await assertRejects(() => queuedRead, Error, "disconnected");

        releaseTx();
        // Commit fails because underlying db was closed, and txTask settles cleanly
        await txTask.catch(() => {});
        await reset();
      },
    );

    // ============================================================================
    // Schema Editor Tests
    // ============================================================================

    await t.step("getSchemaEditor / tableExists", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();

      try {
        const editor = backend.getSchemaEditor() as SQLiteSchemaEditor;

        assertEquals(await editor.tableExists("test_articles"), false);

        await editor.createTable(SqliteTestArticle);

        assertEquals(await editor.tableExists("test_articles"), true);
      } finally {
        await backend.disconnect();
      }
    });

    await t.step("tableExists", async () => {
      const backend = await createBackend();

      try {
        assertEquals(
          await backend.tableExists("test_articles"),
          true,
        );
        assertEquals(
          await backend.tableExists("no_such_table"),
          false,
        );
      } finally {
        await teardownBackend(backend);
      }
    });

    await t.step("SQLiteSchemaEditor - getTables and getColumns", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();

      try {
        const editor = backend.getSchemaEditor() as SQLiteSchemaEditor;
        await editor.createTable(SqliteTestArticle);

        const tables = await editor.getTables();
        assertEquals(tables.includes("test_articles"), true);

        const columns = await editor.getColumns("test_articles");
        const names = columns.map((c) => c.name);
        assertEquals(names.includes("id"), true);
        assertEquals(names.includes("title"), true);
      } finally {
        await backend.disconnect();
      }
    });

    await t.step("SQLiteSchemaEditor - removeField drops column", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();

      try {
        const editor = backend.getSchemaEditor() as SQLiteSchemaEditor;
        await editor.createTable(SqliteTestArticle);

        await editor.removeField(SqliteTestArticle, "views");
        assertEquals(
          await editor.columnExists("test_articles", "views"),
          false,
        );
      } finally {
        await backend.disconnect();
      }
    });

    // Regression test for https://github.com/atzufuki/alexi/issues/280:
    // getRelatedTableName() must use meta.dbTable via ModelRegistry instead of
    // lowercasing the raw class name.
    await t.step(
      "SQLiteSchemaEditor - FK REFERENCES uses meta.dbTable (issue #280)",
      async () => {
        const backend = new SQLiteBackend({ path: ":memory:" });
        await backend.connect();

        try {
          const editor = backend.getSchemaEditor() as SQLiteSchemaEditor;

          // Create the referenced table first so SQLite FK checks can resolve it.
          await editor.createTable(SqliteFkAuthor);
          // This must NOT throw "no such table: main.sqliteFkauthor" or similar.
          await editor.createTable(SqliteFkPost);

          // Verify the REFERENCES clause in the DDL points at the correct table.
          // backend.db is typed as `any` so we cast the prepare result explicitly.
          const rows = backend.db.prepare(
            `SELECT sql FROM sqlite_master WHERE type='table' AND name='fk_posts'`,
          ).all() as Array<{ sql: string }>;
          assertExists(rows[0]);
          const ddl: string = rows[0].sql;
          // Must reference the table defined in meta.dbTable, not the raw class name.
          assertEquals(
            ddl.includes('"fk_authors"'),
            true,
            `Expected DDL to reference "fk_authors" but got: ${ddl}`,
          );
        } finally {
          await backend.disconnect();
        }
      },
    );

    // ============================================================================
    // compile() Tests
    // ============================================================================

    await t.step("compile returns sql and params", async () => {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();

      try {
        // deno-lint-ignore no-explicit-any
        const state = (SqliteTestArticle.objects.filter({ views: 5 }) as any)
          ._state;
        const compiled = backend.compile(state);

        assertExists(compiled.sql);
        assertEquals(compiled.sql!.includes("SELECT"), true);
        assertEquals(compiled.sql!.includes("WHERE"), true);
        assertEquals(compiled.params!.includes(5), true);
      } finally {
        await backend.disconnect();
      }
    });

    // ============================================================================
    // Value Conversion Tests
    // ============================================================================

    await t.step("toSQLiteValue - converts values correctly", () => {
      assertEquals(toSQLiteValue(undefined), null);
      assertEquals(toSQLiteValue(true), 1);
      assertEquals(toSQLiteValue(false), 0);
      assertEquals(toSQLiteValue(42), 42);
      assertEquals(toSQLiteValue("hello"), "hello");
      assertEquals(toSQLiteValue(null), null);

      const d = new Date("2024-01-15T10:00:00.000Z");
      assertEquals(toSQLiteValue(d), d.toISOString());

      assertEquals(toSQLiteValue({ foo: "bar" }), '{"foo":"bar"}');
    });

    await t.step("fromSQLiteValue - converts values correctly", () => {
      assertEquals(fromSQLiteValue(null), null);
      assertEquals(fromSQLiteValue(undefined), null);

      // BooleanField
      assertEquals(fromSQLiteValue(1, "BooleanField"), true);
      assertEquals(fromSQLiteValue(0, "BooleanField"), false);

      // DateTimeField
      const isoStr = "2024-01-15T10:00:00.000Z";
      const date = fromSQLiteValue(isoStr, "DateTimeField");
      assertEquals(date instanceof Date, true);
      assertEquals((date as Date).toISOString(), isoStr);

      // JSONField
      const parsed = fromSQLiteValue('{"key":"val"}', "JSONField");
      assertEquals((parsed as Record<string, string>).key, "val");

      // Raw passthrough
      assertEquals(fromSQLiteValue(99), 99);
      assertEquals(fromSQLiteValue("text"), "text");
    });

    // ============================================================================
    // SQLiteQueryBuilder Tests
    // ============================================================================

    await t.step(
      "SQLiteQueryBuilder - buildInsert generates correct SQL",
      () => {
        const compiled = SQLiteQueryBuilder.buildInsert("articles", {
          title: "Hello",
          views: 0,
        });

        assertEquals(compiled.sql!.startsWith("INSERT INTO"), true);
        assertEquals(compiled.sql!.includes('"articles"'), true);
        assertEquals(compiled.sql!.includes('"title"'), true);
        assertEquals(compiled.sql!.includes('"views"'), true);
        assertEquals(compiled.params!.length, 2);
        assertEquals(compiled.params![0], "Hello");
        assertEquals(compiled.params![1], 0);
      },
    );

    await t.step(
      "SQLiteQueryBuilder - buildUpdate generates correct SQL",
      () => {
        const compiled = SQLiteQueryBuilder.buildUpdate("articles", 42, {
          title: "Updated",
          views: 5,
        });

        assertEquals(compiled.sql!.startsWith("UPDATE"), true);
        assertEquals(compiled.sql!.includes("WHERE"), true);
        assertEquals(compiled.params!.includes(42), true);
        assertEquals(compiled.params!.includes("Updated"), true);
      },
    );

    await t.step(
      "SQLiteQueryBuilder - buildDelete generates correct SQL",
      () => {
        const compiled = SQLiteQueryBuilder.buildDelete("articles", 7);

        assertEquals(compiled.sql!, 'DELETE FROM "articles" WHERE "id" = ?');
        assertEquals(compiled.params!, [7]);
      },
    );
  },
});
