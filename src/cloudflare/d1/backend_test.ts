/**
 * Cloudflare D1 Backend Tests
 *
 * Exercises `D1Backend` against a realistic async mock `D1Database` backed by
 * an in-memory `@db/sqlite` database strictly inside this `*_test.ts` file
 * (production `src/cloudflare/` stays 100% pure TypeScript with zero FFI).
 *
 * The mock faithfully replicates Cloudflare D1 semantics:
 * - Rejects interactive `BEGIN` / `COMMIT` / `ROLLBACK` / `SAVEPOINT` SQL
 * - Enforces `PRAGMA foreign_keys = ON`
 * - Contains a simulated Cloudflare internal `_cf_KV` table
 * - Executes `db.batch([...])` atomically inside a single SQLite transaction
 *   (rolling back the entire batch on any statement error)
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
  Avg,
  BooleanField,
  CharField,
  Count,
  DateField,
  DateTimeField,
  DecimalField,
  F,
  FloatField,
  ForeignKey,
  IntegerField,
  JSONField,
  Manager,
  ManyToManyField,
  Max,
  Min,
  Model,
  onCommit,
  OnDelete,
  ProtectedError,
  Q,
  Sum,
  TextField,
  TransactionContextError,
  UUIDField,
} from "@alexi/core/db";
import { _setAsyncStorageLoaderForTesting } from "../../core/db/transaction.ts";
import { registerBackend, reset } from "@alexi/core/db/setup";
import { D1Backend } from "./backend.ts";
import {
  type D1Database,
  type D1ExecResult,
  type D1PreparedStatement,
  type D1Response,
  type D1Result,
  D1TransactionError,
} from "./types.ts";

// Eagerly load @db/sqlite at module top-level (strictly inside *_test.ts) so
// Deno's test resource sanitizer does not blame FFI init on any single test.
// deno-lint-ignore no-explicit-any
const { Database: SQLiteNativeDB } = await import("jsr:@db/sqlite@0.12") as any;

// ============================================================================
// Realistic Async Mock D1Database (backed by in-memory @db/sqlite)
// ============================================================================

const FORBIDDEN_TX_SQL =
  /^\s*(BEGIN|COMMIT|END\s+TRANSACTION|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i;

interface MockPreparedInternal {
  readonly sql: string;
  readonly params: unknown[];
}

class MockD1PreparedStatement
  implements D1PreparedStatement, MockPreparedInternal {
  // deno-lint-ignore no-explicit-any
  private _sqlite: any;
  readonly sql: string;
  readonly params: unknown[];

  // deno-lint-ignore no-explicit-any
  constructor(sqlite: any, sql: string, params: unknown[] = []) {
    this._sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1PreparedStatement(this._sqlite, this.sql, values);
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await this.all<Record<string, unknown>>();
    const row = res.results[0];
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] ?? null) as T | null;
    }
    return row as T;
  }

  async run(): Promise<D1Response> {
    await Promise.resolve();
    this._assertAllowedSQL();
    this._sqlite.exec(this.sql, this.params);
    return {
      success: true,
      meta: {
        changes: this._sqlite.changes ?? 0,
        last_row_id: Number(this._sqlite.lastInsertRowId ?? 0),
        changed_db: (this._sqlite.changes ?? 0) > 0,
        duration: 0,
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    await Promise.resolve();
    this._assertAllowedSQL();
    const trimmed = this.sql.trim();
    const returnsRows = /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed) ||
      /\bRETURNING\b/i.test(trimmed);

    if (returnsRows) {
      const rows = this._sqlite.prepare(this.sql).all(...this.params) as T[];
      return {
        results: rows,
        success: true,
        meta: {
          changes: this._sqlite.changes ?? 0,
          last_row_id: Number(this._sqlite.lastInsertRowId ?? 0),
          rows_read: rows.length,
          duration: 0,
        },
      };
    }

    this._sqlite.exec(this.sql, this.params);
    return {
      results: [],
      success: true,
      meta: {
        changes: this._sqlite.changes ?? 0,
        last_row_id: Number(this._sqlite.lastInsertRowId ?? 0),
        changed_db: (this._sqlite.changes ?? 0) > 0,
        duration: 0,
      },
    };
  }

  private _assertAllowedSQL(): void {
    if (FORBIDDEN_TX_SQL.test(this.sql)) {
      throw new Error(
        `D1_ERROR: Do not use SQL transaction statements (${this.sql.trim()}); use D1Database.batch() instead.`,
      );
    }
    if (
      /_cf_KV/i.test(this.sql) &&
      /^\s*(DELETE|DROP|UPDATE|INSERT)\b/i.test(this.sql)
    ) {
      throw new Error("D1_ERROR: SQLITE_AUTH: not authorized to modify _cf_KV");
    }
  }
}

class MockD1Database implements D1Database {
  // deno-lint-ignore no-explicit-any
  private _sqlite: any;
  batchCalls = 0;
  lastBatchLength = 0;

  constructor() {
    this._sqlite = new SQLiteNativeDB(":memory:");
    this._sqlite.exec("PRAGMA foreign_keys = ON");
    // Simulate Cloudflare D1's internal metadata table
    this._sqlite.exec(
      `CREATE TABLE IF NOT EXISTS "_cf_KV" ("key" TEXT PRIMARY KEY, "value" BLOB)`,
    );
  }

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this._sqlite, query);
  }

  async batch<T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    this.batchCalls++;
    this.lastBatchLength = statements.length;
    await Promise.resolve();

    const results: D1Result<T>[] = [];
    this._sqlite.exec("BEGIN");
    try {
      for (const stmt of statements) {
        const mockStmt = stmt as MockD1PreparedStatement;
        const res = await mockStmt.all<T>();
        results.push(res);
      }
      this._sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      try {
        this._sqlite.exec("ROLLBACK");
      } catch {
        // Already rolled back
      }
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    await Promise.resolve();
    if (FORBIDDEN_TX_SQL.test(query)) {
      throw new Error(
        `D1_ERROR: Do not use SQL transaction statements (${query.trim()})`,
      );
    }
    this._sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this._sqlite.close();
  }
}

// ============================================================================
// Test Models
// ============================================================================

class D1Author extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  email = new CharField({ maxLength: 200, unique: true });

  static objects = new Manager(D1Author);
  static override meta = {
    dbTable: "d1_authors",
    ordering: ["name"],
  };
}

class D1Tag extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50, unique: true });

  static objects = new Manager(D1Tag);
  static override meta = {
    dbTable: "d1_tags",
  };
}

class D1Article extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  content = new TextField({ blank: true, default: "" });
  views = new IntegerField({ default: 0 });
  rating = new FloatField({ default: 0 });
  price = new DecimalField({
    maxDigits: 10,
    decimalPlaces: 2,
    default: "0.00",
  });
  published = new BooleanField({ default: false });
  publishDate = new DateField({ null: true, blank: true });
  createdAt = new DateTimeField({ autoNowAdd: true });
  metadata = new JSONField<Record<string, unknown>>({
    null: true,
    blank: true,
  });
  author = new ForeignKey<D1Author>(D1Author, {
    onDelete: OnDelete.CASCADE,
    relatedName: "articles",
  });
  tags = new ManyToManyField<D1Tag>(D1Tag, {
    relatedName: "articles",
  });

  static objects = new Manager(D1Article);
  static override meta = {
    dbTable: "d1_articles",
    indexes: [{ fields: ["published", "views"], name: "idx_d1_pub_views" }],
  };
}

class D1Category extends Model {
  id = new AutoField({ primaryKey: true });
  slug = new CharField({ maxLength: 80 });
  tenant = new CharField({ maxLength: 80 });

  static objects = new Manager(D1Category);
  static override meta = {
    dbTable: "d1_categories",
    uniqueTogether: [["tenant", "slug"]],
  };
}

class D1ProtectedChild extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 100 });
  author = new ForeignKey<D1Author>(D1Author, {
    onDelete: OnDelete.PROTECT,
    relatedName: "protected_children",
  });

  static objects = new Manager(D1ProtectedChild);
  static override meta = {
    dbTable: "d1_protected_children",
  };
}

class D1NullableChild extends Model {
  id = new AutoField({ primaryKey: true });
  note = new CharField({ maxLength: 100 });
  author = new ForeignKey<D1Author>(D1Author, {
    onDelete: OnDelete.SET_NULL,
    null: true,
    relatedName: "nullable_children",
  });

  static objects = new Manager(D1NullableChild);
  static override meta = {
    dbTable: "d1_nullable_children",
  };
}

class D1Account extends Model {
  id = new UUIDField({ primaryKey: true });
  owner = new CharField({ maxLength: 100, unique: true });
  balance = new IntegerField({ default: 0 });

  static objects = new Manager(D1Account);
  static override meta = {
    dbTable: "d1_accounts",
  };
}

// ============================================================================
// Helper to spin up fresh mock D1 + schema
// ============================================================================

async function createD1TestEnv(): Promise<{
  d1: MockD1Database;
  backend: D1Backend;
}> {
  const d1 = new MockD1Database();
  const backend = new D1Backend({ database: d1, name: "d1-test" });
  const schema = backend.getSchemaEditor();
  await schema.createTable(D1Author);
  await schema.createTable(D1Tag);
  await schema.createTable(D1Article);
  await schema.createTable(D1Category);
  await schema.createTable(D1ProtectedChild);
  await schema.createTable(D1NullableChild);
  await schema.createTable(D1Account);
  registerBackend("default", backend);
  return { d1, backend };
}

// ============================================================================
// Tests (nested under one outer Deno.test to keep FFI sanitizer clean)
// ============================================================================

Deno.test("D1Backend", async (t) => {
  await t.step(
    "lazy/no-op connect and disconnect match Workers lifecycle",
    async () => {
      const d1 = new MockD1Database();
      try {
        const backend = new D1Backend({ database: d1 });
        assertEquals(backend.config.engine, "d1");
        assertEquals(backend.config.name, "d1");
        assertEquals(backend.isConnected, false);
        assertEquals(backend.supportsTransactionalDDL, false);
        assertEquals(backend.db, d1);

        // Works without calling connect() first (lazy connect)
        const exists = await backend.tableExists("nonexistent");
        assertEquals(exists, false);
        assertEquals(backend.isConnected, true);

        // Explicit disconnect + reconnect are safe no-ops
        await backend.disconnect();
        assertEquals(backend.isConnected, false);
        await backend.connect();
        assertEquals(backend.isConnected, true);
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "CRUD, field types, partialUpdate, getById, existsById, deleteById",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      try {
        const author = await D1Author.objects.create({
          name: "Ada",
          email: "ada@example.com",
        });
        assertExists(author.id.get());

        const pubDate = new Date("2025-05-01T00:00:00.000Z");
        const article = await D1Article.objects.create({
          title: "Workers Guide",
          content: "Running Alexi on D1",
          views: 42,
          rating: 4.5,
          price: "19.99",
          published: true,
          publishDate: pubDate,
          metadata: { tags: ["edge", "d1"], version: 1 },
          author: author.id.get(),
        });

        assertExists(article.id.get());
        assertEquals(article.title.get(), "Workers Guide");
        assertEquals(article.views.get(), 42);
        assertEquals(article.rating.get(), 4.5);
        assertEquals(article.published.get(), true);
        assertEquals(article.metadata.get(), {
          tags: ["edge", "d1"],
          version: 1,
        });
        assertEquals(article.createdAt.get() instanceof Date, true);

        // getById & existsById
        assertEquals(
          await backend.existsById(D1Article, article.id.get()),
          true,
        );
        assertEquals(await backend.existsById(D1Article, 99999), false);
        const raw = await backend.getById(D1Article, article.id.get());
        assertExists(raw);
        assertEquals(raw.title, "Workers Guide");
        assertEquals(raw.published, true);

        // Full update via save()
        article.title.set("Updated Guide");
        article.views.set(100);
        await article.save();

        const reloaded = await D1Article.objects.get({ id: article.id.get() });
        assertEquals(reloaded.title.get(), "Updated Guide");
        assertEquals(reloaded.views.get(), 100);

        // Partial update via save({ updateFields })
        reloaded.title.set("Should Not Save");
        reloaded.views.set(250);
        await reloaded.save({ updateFields: ["views"] });

        const afterPartial = await D1Article.objects.get({
          id: article.id.get(),
        });
        assertEquals(afterPartial.title.get(), "Updated Guide");
        assertEquals(afterPartial.views.get(), 250);

        // deleteById
        await backend.deleteById("d1_articles", article.id.get());
        assertEquals(
          await backend.existsById(D1Article, article.id.get()),
          false,
        );
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "Q(), F(), filter, exclude, orderBy, reverse, limit, offset, distinct, aggregates, annotate",
    async () => {
      const { d1 } = await createD1TestEnv();
      try {
        const a1 = await D1Author.objects.create({
          name: "Charlie",
          email: "c@ex.com",
        });
        const a2 = await D1Author.objects.create({
          name: "Alice",
          email: "a@ex.com",
        });
        const a3 = await D1Author.objects.create({
          name: "Bob",
          email: "b@ex.com",
        });

        // ModelMeta.ordering default ("name")
        const orderedAuthors = await D1Author.objects.all().fetch();
        assertEquals(
          orderedAuthors.array().map((a) => a.name.get()),
          ["Alice", "Bob", "Charlie"],
        );

        // reverse() / last()
        const reversedAuthors = await D1Author.objects.all().reverse().fetch();
        assertEquals(
          reversedAuthors.array().map((a) => a.name.get()),
          ["Charlie", "Bob", "Alice"],
        );
        const lastAuthor = await D1Author.objects.all().last();
        assertEquals(lastAuthor?.name.get(), "Charlie");

        await D1Article.objects.create({
          title: "Alpha",
          views: 10,
          rating: 3.0,
          published: true,
          author: a1.id.get(),
        });
        await D1Article.objects.create({
          title: "Beta",
          views: 50,
          rating: 5.0,
          published: true,
          author: a1.id.get(),
        });
        await D1Article.objects.create({
          title: "Gamma",
          views: 30,
          rating: 4.0,
          published: false,
          author: a2.id.get(),
        });
        await D1Article.objects.create({
          title: "Delta",
          views: 10,
          rating: 2.0,
          published: false,
          author: a3.id.get(),
        });

        // Compound Q (OR + NOT)
        const qRes = await D1Article.objects
          .filter(new Q({ title: "Alpha" }).or(new Q({ views__gte: 50 })))
          .orderBy("views")
          .fetch();
        assertEquals(qRes.array().map((x) => x.title.get()), ["Alpha", "Beta"]);

        // Multi-key exclude (De Morgan)
        const excl = await D1Article.objects
          .exclude({ published: false, views: 10 })
          .orderBy("title")
          .fetch();
        assertEquals(
          excl.array().map((x) => x.title.get()),
          ["Alpha", "Beta", "Gamma"],
        );

        // F() expression update & filter
        const updatedCount = await D1Article.objects
          .filter({ published: true })
          .update({ views: F("views").add(5) });
        assertEquals(updatedCount, 2);

        const alphaAfter = await D1Article.objects.get({ title: "Alpha" });
        assertEquals(alphaAfter.views.get(), 15);

        // limit / offset
        const sliced = await D1Article.objects
          .orderBy("-views")
          .offset(1)
          .limit(2)
          .fetch();
        assertEquals(sliced.array().map((x) => x.title.get()), [
          "Gamma",
          "Alpha",
        ]);

        // distinct
        const distinctPub = await D1Article.objects
          .all()
          .distinct()
          .values("published")
          .fetch();
        assertEquals(distinctPub.length, 2);

        // aggregates
        const agg = await D1Article.objects.all().aggregate({
          totalViews: Sum("views"),
          avgViews: Avg("views"),
          maxViews: Max("views"),
          minViews: Min("views"),
          totalCount: Count("id"),
        });
        assertEquals(agg.totalViews, 15 + 55 + 30 + 10);
        assertEquals(agg.maxViews, 55);
        assertEquals(agg.minViews, 10);
        assertEquals(agg.totalCount, 4);

        // annotate (reverse FK count + HAVING filter + ordering)
        const annotated = await D1Author.objects
          .annotate({ articleCount: Count("articles") })
          .filter({ articleCount__gte: 1 })
          .orderBy("-articleCount", "name")
          .fetch();
        assertEquals(annotated.array().length, 3);
        assertEquals(annotated.array()[0].name.get(), "Charlie");
        assertEquals(
          (annotated.array()[0] as unknown as Record<string, unknown>)
            .articleCount,
          2,
        );
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "selectRelated, prefetchRelated, ManyToMany, OnDelete (CASCADE, PROTECT, SET_NULL), uniqueTogether",
    async () => {
      const { d1 } = await createD1TestEnv();
      try {
        const author = await D1Author.objects.create({
          name: "Grace",
          email: "grace@example.com",
        });
        const tag1 = await D1Tag.objects.create({ name: "cloudflare" });
        const tag2 = await D1Tag.objects.create({ name: "sqlite" });

        const article = await D1Article.objects.create({
          title: "Edge SQL",
          published: true,
          author: author.id.get(),
        });
        await article.tags.add(tag1, tag2);

        // M2M fetch
        const tags = await article.tags.all();
        assertEquals(
          tags.map((t) => t.name.get()).sort(),
          ["cloudflare", "sqlite"],
        );

        // selectRelated
        const joined = await D1Article.objects
          .selectRelated("author")
          .filter({ id: article.id.get() })
          .first();
        assertExists(joined);
        assertEquals(joined.author.isLoaded(), true);
        assertEquals(joined.author.get().name.get(), "Grace");

        // prefetchRelated
        const prefetched = await D1Author.objects
          .prefetchRelated("articles")
          .filter({ id: author.id.get() })
          .fetch();
        assertEquals(prefetched.array().length, 1);

        // uniqueTogether constraint enforcement
        await D1Category.objects.create({ tenant: "acme", slug: "news" });
        await assertRejects(async () => {
          await D1Category.objects.create({ tenant: "acme", slug: "news" });
        });

        // OnDelete.PROTECT blocks deletion
        const protectedChild = await D1ProtectedChild.objects.create({
          label: "lock",
          author: author.id.get(),
        });
        await assertRejects(
          () => author.delete(),
          ProtectedError,
        );
        await protectedChild.delete();

        // OnDelete.SET_NULL + OnDelete.CASCADE
        const nullableChild = await D1NullableChild.objects.create({
          note: "keep-me",
          author: author.id.get(),
        });

        await author.delete();

        // Article was cascaded
        assertEquals(await D1Article.objects.count(), 0);
        // Nullable child survived with author_id = null
        const surviving = await D1NullableChild.objects.get({
          id: nullableChild.id.get(),
        });
        assertEquals(surviving.author.id, null);
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "bulkCreate, bulkUpdate, deleteMany, batch(), and flush() (preserving _cf_KV)",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      try {
        const a = await D1Author.objects.create({
          name: "Bulk",
          email: "bulk@ex.com",
        });

        // bulkCreate executes in a single atomic batch()
        const batchBefore = d1.batchCalls;
        const created = await D1Article.objects.bulkCreate([
          { title: "One", views: 1, author: a.id.get() },
          { title: "Two", views: 2, author: a.id.get() },
          { title: "Three", views: 3, author: a.id.get() },
        ]);
        assertEquals(created.length, 3);
        assertEquals(d1.batchCalls, batchBefore + 1);
        assertExists(created[0].id.get());
        assertNotEquals(created[0].id.get(), created[1].id.get());

        // bulkCreate rolls back ALL rows atomically when one violates UNIQUE
        await assertRejects(async () => {
          await D1Author.objects.bulkCreate([
            { name: "Valid1", email: "valid1@ex.com" },
            { name: "Dup", email: "bulk@ex.com" }, // duplicate!
          ]);
        });
        assertEquals(
          await D1Author.objects.filter({ email: "valid1@ex.com" }).count(),
          0,
        );

        // bulkUpdate writes only specified fields in one atomic batch()
        created[0].title.set("IgnoreTitle");
        created[0].views.set(100);
        created[1].views.set(200);
        const updated = await D1Article.objects.bulkUpdate(
          [created[0], created[1]],
          ["views"],
        );
        assertEquals(updated, 2);
        const check0 = await D1Article.objects.get({ id: created[0].id.get() });
        assertEquals(check0.title.get(), "One");
        assertEquals(check0.views.get(), 100);

        // Direct backend.batch() helper
        const batchRes = await backend.batch<{ cnt: number }>([
          {
            sql: `UPDATE "d1_articles" SET "views" = ? WHERE "title" = ?`,
            params: [999, "Three"],
          },
          `SELECT COUNT(*) AS cnt FROM "d1_articles" WHERE "views" >= 100`,
        ]);
        assertEquals(batchRes.length, 2);
        assertEquals(batchRes[1].results[0].cnt, 3);

        // deleteMany
        const deleted = await D1Article.objects.filter({ views__gte: 200 })
          .delete();
        assertEquals(deleted, 2);
        assertEquals(await D1Article.objects.count(), 1);

        // flush() clears user tables across FK dependencies without touching _cf_KV
        await D1Tag.objects.create({ name: "survives-until-flush" });
        const flushed = await backend.flush();
        assertEquals(flushed >= 2, true);
        assertEquals(await D1Article.objects.count(), 0);
        assertEquals(await D1Author.objects.count(), 0);
        assertEquals(await D1Tag.objects.count(), 0);
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "atomic(): buffers multi-statement writes into one db.batch(), supports rollback, savepoints, and onCommit",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      try {
        const acc1 = await D1Account.objects.create({
          id: "11111111-1111-4111-8111-111111111111",
          owner: "Alice",
          balance: 500,
        });
        const acc2 = await D1Account.objects.create({
          id: "22222222-2222-4222-8222-222222222222",
          owner: "Bob",
          balance: 200,
        });

        // 1. Successful atomic transfer commits all writes in ONE db.batch()
        const commitEvents: string[] = [];
        const batchesBefore = d1.batchCalls;

        await atomic(async () => {
          await D1Account.objects
            .filter({ id: acc1.id.get() })
            .update({ balance: F("balance").sub(100) });
          await D1Account.objects
            .filter({ id: acc2.id.get() })
            .update({ balance: F("balance").add(100) });
          await D1Account.objects.create({
            id: "33333333-3333-4333-8333-333333333333",
            owner: "Charlie",
            balance: 50,
          });
          onCommit(() => {
            commitEvents.push("transfer-committed");
          });
          // Not yet committed inside the block
          assertEquals(commitEvents.length, 0);
          assertEquals(d1.batchCalls, batchesBefore);
        });

        assertEquals(d1.batchCalls, batchesBefore + 1);
        assertEquals(d1.lastBatchLength, 3);
        assertEquals(commitEvents, ["transfer-committed"]);

        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          400,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );
        assertEquals(await D1Account.objects.count(), 3);

        // 2. JS error inside atomic() discards buffer — ZERO batch() calls made
        const batchesBeforeFail = d1.batchCalls;
        let firedOnFail = false;

        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              await D1Account.objects
                .filter({ id: acc1.id.get() })
                .update({ balance: 0 });
              backend.onCommit(() => {
                firedOnFail = true;
              });
              throw new Error("boom before commit");
            });
          },
          Error,
          "boom before commit",
        );

        assertEquals(d1.batchCalls, batchesBeforeFail);
        assertEquals(firedOnFail, false);
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          400,
        );

        // 3. SQL constraint failure inside db.batch() rolls back ALL queued writes
        let firedOnSqlFail = false;
        await assertRejects(async () => {
          await backend.atomic(async () => {
            await D1Account.objects
              .filter({ id: acc1.id.get() })
              .update({ balance: 9999 });
            // Duplicate owner violates UNIQUE constraint during batch commit
            await D1Account.objects.create({
              id: "44444444-4444-4444-8444-444444444444",
              owner: "Alice",
              balance: 1,
            });
            backend.onCommit(() => {
              firedOnSqlFail = true;
            });
          });
        });

        assertEquals(firedOnSqlFail, false);
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          400,
        );
        assertEquals(await D1Account.objects.count(), 3);

        // 4. Nested atomic() savepoint rollback discards only inner writes & callbacks
        const nestedEvents: string[] = [];
        await backend.atomic(async () => {
          await D1Account.objects
            .filter({ id: acc1.id.get() })
            .update({ balance: 450 });
          backend.onCommit(() => {
            nestedEvents.push("outer");
          });

          try {
            await backend.atomic(async () => {
              await D1Account.objects
                .filter({ id: acc2.id.get() })
                .update({ balance: 0 });
              backend.onCommit(() => {
                nestedEvents.push("inner-should-not-run");
              });
              throw new Error("inner failed");
            });
          } catch {
            // Caught by outer block
          }
        });

        assertEquals(nestedEvents, ["outer"]);
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          450,
        );
        // Bob's balance untouched because inner savepoint rolled back
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );

        // 5. Nested savepoints created at the same queue index: rolling back
        // inner savepoint must NOT delete outer savepoint (regression test)
        const sameIndexEvents: string[] = [];
        const batchesBeforeSameIdx = d1.batchCalls;
        let outerCaughtError: unknown = null;

        await backend.atomic(async () => {
          // Outer savepoint created at queue index 0
          try {
            await backend.atomic(async () => {
              // Inner savepoint also created at queue index 0 (before outer writes)
              try {
                await backend.atomic(async () => {
                  await D1Account.objects
                    .filter({ id: acc1.id.get() })
                    .update({ balance: 111 });
                  backend.onCommit(() => {
                    sameIndexEvents.push("inner-should-not-run");
                  });
                  throw new Error("inner rollback");
                });
              } catch (err) {
                assertEquals((err as Error).message, "inner rollback");
              }

              // Outer block enqueues a write after inner rolled back, then rolls back
              await D1Account.objects
                .filter({ id: acc2.id.get() })
                .update({ balance: 222 });
              backend.onCommit(() => {
                sameIndexEvents.push("outer-should-not-run");
              });
              throw new Error("outer rollback");
            });
          } catch (err) {
            outerCaughtError = err;
          }
        });

        // Must receive the original outer error, not "Unknown D1 savepoint"
        assertExists(outerCaughtError);
        assertEquals((outerCaughtError as Error).message, "outer rollback");
        // Zero writes were committed (queue was truncated back to 0)
        assertEquals(d1.batchCalls, batchesBeforeSameIdx);
        assertEquals(sameIndexEvents, []);
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          450,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );

        // Also verify same-index nested savepoints when outermost has prior writes
        // (both sp_outer and sp_inner at queue index 1)
        const priorWriteEvents: string[] = [];
        let priorOuterErr: unknown = null;

        await backend.atomic(async () => {
          await D1Account.objects
            .filter({ id: acc1.id.get() })
            .update({ balance: 475 });
          backend.onCommit(() => {
            priorWriteEvents.push("outermost-committed");
          });

          try {
            await backend.atomic(async () => {
              try {
                await backend.atomic(async () => {
                  await D1Account.objects
                    .filter({ id: acc2.id.get() })
                    .update({ balance: 1 });
                  throw new Error("inner fail");
                });
              } catch {
                // Inner rolled back to index 1
              }

              await D1Account.objects
                .filter({ id: acc2.id.get() })
                .update({ balance: 2 });
              throw new Error("outer fail");
            });
          } catch (err) {
            priorOuterErr = err;
          }
        });

        assertExists(priorOuterErr);
        assertEquals((priorOuterErr as Error).message, "outer fail");
        assertEquals(priorWriteEvents, ["outermost-committed"]);
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          475,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );

        // Re-defining an existing savepoint name moves it after earlier savepoints
        const tx = await backend.beginTransaction();
        await tx.savepoint!("sp_redef");
        await tx.savepoint!("sp_mid");
        await tx.savepoint!("sp_redef");
        // Rolling back sp_redef (now created after sp_mid) must keep sp_mid intact
        await tx.rollbackToSavepoint!("sp_redef");
        await tx.rollbackToSavepoint!("sp_mid");
        await tx.rollback();
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "atomic(): fails loudly with D1TransactionError on interactive reads and auto-PK inserts",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      try {
        const acc = await D1Account.objects.create({
          id: "55555555-5555-4555-8555-555555555555",
          owner: "Strict",
          balance: 100,
        });

        // Interactive read inside atomic() throws D1TransactionError and discards queued writes
        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              await D1Account.objects
                .filter({ id: acc.id.get() })
                .update({ balance: 0 });
              await D1Account.objects.all().fetch();
            });
          },
          D1TransactionError,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc.id.get() })).balance.get(),
          100,
        );

        // count() inside atomic() throws D1TransactionError
        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              await D1Account.objects.count();
            });
          },
          D1TransactionError,
        );

        // executeRaw() inside atomic() throws D1TransactionError
        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              await backend.executeRaw("SELECT 1");
            });
          },
          D1TransactionError,
        );

        // Auto-increment insert without explicit PK inside atomic() throws D1TransactionError
        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              await D1Account.objects
                .filter({ id: acc.id.get() })
                .update({ balance: 50 });
              await D1Author.objects.create({
                name: "AutoPk",
                email: "autopk@ex.com",
              });
            });
          },
          D1TransactionError,
        );
        // Earlier buffered write was also discarded
        assertEquals(
          (await D1Account.objects.get({ id: acc.id.get() })).balance.get(),
          100,
        );
        assertEquals(await D1Author.objects.count(), 0);
      } finally {
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "atomic() without AsyncLocalStorage: overlapping calls fail closed on shared D1Backend, isolate per-request D1Backend, and support explicit { transaction: tx }",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      _setAsyncStorageLoaderForTesting(() => Promise.resolve(null));
      try {
        const acc1 = await D1Account.objects.create({
          id: "66666666-6666-4666-8666-666666666666",
          owner: "WorkerA",
          balance: 500,
        });
        const acc2 = await D1Account.objects.create({
          id: "77777777-7777-4777-8777-777777777777",
          owner: "WorkerB",
          balance: 200,
        });

        // 1. Two overlapping atomic() calls on the SAME D1Backend without
        // AsyncLocalStorage MUST NOT share the same buffered D1Transaction.
        let req1Entered!: () => void;
        const req1Started = new Promise<void>((r) => {
          req1Entered = r;
        });
        let resumeReq1!: () => void;
        const req1Gate = new Promise<void>((r) => {
          resumeReq1 = r;
        });
        let req2Ran = false;

        const req1 = backend.atomic(async (tx) => {
          const txDb = backend.withTransaction(tx);
          await D1Account.objects
            .using(txDb)
            .filter({ id: acc1.id.get() })
            .update({ balance: F("balance").sub(100) });
          req1Entered();
          await req1Gate;
          await D1Account.objects
            .using(backend, { transaction: tx })
            .filter({ id: acc2.id.get() })
            .update({ balance: F("balance").add(100) });
        });

        await req1Started;

        await assertRejects(
          async () => {
            await backend.atomic(async () => {
              req2Ran = true;
              await D1Account.objects
                .filter({ id: acc1.id.get() })
                .update({ balance: 0 });
              throw new Error("req2 rollback");
            });
          },
          TransactionContextError,
          "nodejs_compat",
        );
        assertEquals(req2Ran, false);

        resumeReq1();
        await req1;

        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          400,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );

        // 2. Separate per-request D1Backend instances stay isolated even
        // without AsyncLocalStorage when bound explicitly via `{ transaction: tx }`.
        const dbReq1 = new D1Backend({ database: d1 });
        const dbReq2 = new D1Backend({ database: d1 });
        let req2Active!: () => void;
        const req2ActivePromise = new Promise<void>((r) => {
          req2Active = r;
        });
        let req1DoneCheck!: () => void;
        const req1DoneCheckPromise = new Promise<void>((r) => {
          req1DoneCheck = r;
        });

        const isolated1 = dbReq1.atomic(async (tx) => {
          await D1Account.objects
            .using(dbReq1, { transaction: tx })
            .filter({ id: acc1.id.get() })
            .update({ balance: 450 });
          await req2ActivePromise;
          req1DoneCheck();
        });

        const isolated2 = dbReq2.atomic(async (tx) => {
          await D1Account.objects
            .using(dbReq2, { transaction: tx })
            .filter({ id: acc2.id.get() })
            .update({ balance: 9999 });
          req2Active();
          await req1DoneCheckPromise;
          throw new Error("isolated req2 rollback");
        });

        const [isoRes1, isoRes2] = await Promise.allSettled([
          isolated1,
          isolated2,
        ]);
        assertEquals(isoRes1.status, "fulfilled");
        assertEquals(isoRes2.status, "rejected");
        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          450,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );

        // 3. Explicit nested savepoint binding via `{ transaction: tx }` works
        // without AsyncLocalStorage.
        await backend.atomic(async (tx) => {
          const txDb = backend.withTransaction(tx);
          await D1Account.objects
            .using(txDb)
            .filter({ id: acc1.id.get() })
            .update({ balance: 425 });
          await assertRejects(
            () =>
              backend.atomic(async (innerTx) => {
                await D1Account.objects
                  .using(backend, { transaction: innerTx })
                  .filter({ id: acc2.id.get() })
                  .update({ balance: 0 });
                throw new Error("inner d1 savepoint rollback");
              }, { transaction: tx }),
            Error,
            "inner d1 savepoint rollback",
          );
        });

        assertEquals(
          (await D1Account.objects.get({ id: acc1.id.get() })).balance.get(),
          425,
        );
        assertEquals(
          (await D1Account.objects.get({ id: acc2.id.get() })).balance.get(),
          300,
        );
      } finally {
        _setAsyncStorageLoaderForTesting(null);
        await reset();
        d1.close();
      }
    },
  );

  await t.step(
    "atomic() without AsyncLocalStorage (fix #552): unrelated standalone D1 deletes commit independently and survive active transaction rollback",
    async () => {
      const { d1, backend } = await createD1TestEnv();
      _setAsyncStorageLoaderForTesting(() => Promise.resolve(null));
      try {
        const txAccount = await D1Account.objects.create({
          id: "81111111-1111-4111-8111-111111111111",
          owner: "TxOwner",
          balance: 500,
        });
        const txDeletedTarget = await D1Account.objects.create({
          id: "82222222-2222-4222-8222-222222222222",
          owner: "BoundDeleteTarget",
          balance: 250,
        });
        const standaloneDelInstance = await D1Account.objects.create({
          id: "83333333-3333-4333-8333-333333333333",
          owner: "StandaloneBackendDelete",
          balance: 100,
        });
        const standaloneDelById = await D1Account.objects.create({
          id: "84444444-4444-4444-8444-444444444444",
          owner: "StandaloneDeleteById",
          balance: 100,
        });
        const standaloneModelDelete = await D1Account.objects.create({
          id: "85555555-5555-4555-8555-555555555555",
          owner: "StandaloneModelDelete",
          balance: 100,
        });
        const standaloneQsDelete = await D1Account.objects.create({
          id: "86666666-6666-4666-8666-666666666666",
          owner: "StandaloneQsDelete",
          balance: 100,
        });

        let txEntered!: () => void;
        const txStarted = new Promise<void>((r) => {
          txEntered = r;
        });
        let resumeTx!: () => void;
        const txGate = new Promise<void>((r) => {
          resumeTx = r;
        });
        const events: string[] = [];
        let rolledBackTx!: Parameters<
          Parameters<typeof backend.atomic>[0]
        >[0];

        // Request 1: opens an active atomic() transaction with explicit tx bindings,
        // suspends mid-transaction, and ultimately rolls back.
        const req1 = backend.atomic(async (tx) => {
          rolledBackTx = tx;
          await D1Account.objects
            .using(backend, { transaction: tx })
            .filter({ id: txAccount.id.get() })
            .update({ balance: 0 });
          await backend.deleteById(
            "d1_accounts",
            txDeletedTarget.id.get(),
            { transaction: tx },
          );
          backend.onCommit(() => {
            events.push("req1_should_never_run");
          }, { transaction: tx });

          txEntered();
          await txGate;
          throw new Error("req1 rollback");
        });

        await txStarted;

        // Unbound backend MUST NOT expose req1's active fallback transaction
        assertEquals(backend.getActiveTransaction(), undefined);

        // Request 2 (unrelated standalone caller outside atomic()):
        // Run standalone D1 deletes across all delete entrypoints while req1 is active
        await backend.delete(standaloneDelInstance);
        await backend.deleteById("d1_accounts", standaloneDelById.id.get());
        await standaloneModelDelete.delete();
        await D1Account.objects
          .filter({ id: standaloneQsDelete.id.get() })
          .delete();

        // Standalone reads must also work without throwing D1TransactionError
        // and immediately observe that the standalone deletes committed
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneDelInstance.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneDelById.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneModelDelete.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneQsDelete.id.get() })
            .exists(),
          false,
        );

        // Standalone onCommit() runs immediately instead of joining req1
        backend.onCommit(() => {
          events.push("standalone_immediate");
        });
        assertEquals(events, ["standalone_immediate"]);

        // Now roll back Request 1's atomic() transaction
        resumeTx();
        await assertRejects(() => req1, Error, "req1 rollback");

        // Request 1's explicitly bound writes rolled back completely
        assertEquals(
          (await D1Account.objects.get({ id: txAccount.id.get() })).balance
            .get(),
          500,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: txDeletedTarget.id.get() })
            .exists(),
          true,
        );
        assertEquals(events, ["standalone_immediate"]);

        // Request 2's unrelated standalone deletes SURVIVED Request 1's rollback
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneDelInstance.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneDelById.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneModelDelete.id.get() })
            .exists(),
          false,
        );
        assertEquals(
          await D1Account.objects
            .filter({ id: standaloneQsDelete.id.get() })
            .exists(),
          false,
        );

        // Explicit stale transaction handle fails closed instead of running standalone
        await assertRejects(
          () =>
            backend.deleteById("d1_accounts", txAccount.id.get(), {
              transaction: rolledBackTx,
            }),
          TransactionContextError,
        );
        await assertRejects(
          () => txAccount.delete({ transaction: rolledBackTx }),
          TransactionContextError,
        );
        assertEquals(
          await D1Account.objects.filter({ id: txAccount.id.get() }).exists(),
          true,
        );
      } finally {
        _setAsyncStorageLoaderForTesting(null);
        await reset();
        d1.close();
      }
    },
  );
});
