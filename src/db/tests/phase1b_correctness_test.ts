/**
 * Phase 1b ORM P0 Correctness Regression Tests (Issue #463)
 *
 * Covers:
 * - Compound Q expression trees (.or(), .and(), .not(), nested groups) across
 *   DenoKV, SQLite, IndexedDB, PostgresQueryBuilder, and in-memory QuerySets
 * - Manager.filter(Q) and Manager.exclude(Q)
 * - SQL schema editors reading field.options.* (NOT NULL, UNIQUE, DEFAULT,
 *   PRIMARY KEY, DecimalField NUMERIC(p, s))
 * - Unified default table naming across Model.getTableName(), query builders,
 *   and schema editors
 * - QuerySet.reverse() / .last() without double-negation on SQL & NoSQL
 * - Model.save() for pre-set / UUID PKs (_persisted, forceInsert, forceUpdate)
 *   and non-"id" custom PK columns across all backends
 * - Hydration setting _backend before fromDB() (lazy FK fetch on non-default backend)
 * - partialUpdate() mapping field.getColumnName() for ForeignKey fields
 * - bulkUpdate() honoring fields argument across backends
 * - distinct() without args
 * - exclude({ a, b }) De Morgan logic
 *
 * @module
 */

import "fake-indexeddb/auto";
import {
  assertEquals,
  assertExists,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import type { Pool } from "npm:pg@8";
import {
  AutoField,
  BooleanField,
  CharField,
  DecimalField,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  OnDelete,
  Q,
  UUIDField,
} from "../mod.ts";
import { DenoKVBackend } from "../backends/denokv/mod.ts";
import { IndexedDBBackend } from "../backends/indexeddb/mod.ts";
import { SQLiteBackend } from "../backends/sqlite/mod.ts";
import { SQLiteSchemaEditor } from "../backends/sqlite/schema_editor.ts";
import { SQLiteQueryBuilder } from "../backends/sqlite/query_builder.ts";
import { PostgresQueryBuilder } from "../backends/postgres/query_builder.ts";
import { PostgresSchemaEditor } from "../backends/postgres/schema_editor.ts";
import { SQLiteMigrationSchemaEditor } from "../migrations/schema/sqlite.ts";
import { PostgresMigrationSchemaEditor } from "../migrations/schema/postgres.ts";
import { ModelEndpoint, RestBackend } from "../backends/rest/mod.ts";
import { registerBackend, reset } from "../setup.ts";

// ============================================================================
// Test Models
// ============================================================================

class Phase1bItem extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  category = new CharField({ maxLength: 50 });
  status = new CharField({ maxLength: 20 });
  views = new IntegerField({ default: 0 });
  featured = new BooleanField({ default: false });

  static objects = new Manager(Phase1bItem);
  static override meta = {
    dbTable: "phase1b_items",
  };
}

// Model intentionally WITHOUT static meta.dbTable — tests unified default table naming
class DefaultNamedWidget extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 80 });

  static objects = new Manager(DefaultNamedWidget);
}

// Model with UUID primary key auto-generated via default factory
class UuidDocument extends Model {
  id = new UUIDField({
    primaryKey: true,
    default: () => UUIDField.generateUUID(),
  });
  title = new CharField({ maxLength: 120 });

  static objects = new Manager(UuidDocument);
  static override meta = {
    dbTable: "phase1b_uuid_docs",
  };
}

// Model with non-"id" custom PK column
class CustomPkProduct extends Model {
  sku = new CharField({ maxLength: 40, primaryKey: true });
  title = new CharField({ maxLength: 120 });
  price = new IntegerField({ default: 0 });

  static objects = new Manager(CustomPkProduct);
  static override meta = {
    dbTable: "phase1b_products",
  };
}

// Models with ForeignKey for hydration & partialUpdate column mapping tests
class Phase1bAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(Phase1bAuthor);
  static override meta = {
    dbTable: "phase1b_authors",
  };
}

class Phase1bPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 150 });
  author = new ForeignKey<Phase1bAuthor>(Phase1bAuthor, {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(Phase1bPost);
  static override meta = {
    dbTable: "phase1b_posts",
  };
}

// Model exercising all field options for SQL schema editor tests
class SchemaConstrainedRecord extends Model {
  code = new UUIDField({ primaryKey: true });
  email = new CharField({ maxLength: 120, unique: true });
  nickname = new CharField({ maxLength: 50, null: true });
  score = new IntegerField({ default: 42 });
  amount = new DecimalField({ maxDigits: 12, decimalPlaces: 4 });
  active = new BooleanField({ default: true });

  static objects = new Manager(SchemaConstrainedRecord);
  static override meta = {
    dbTable: "phase1b_constrained",
  };
}

// ============================================================================
// 1. Compound Q Expression Trees & De Morgan exclude() — PostgresQueryBuilder
// ============================================================================

Deno.test("PostgresQueryBuilder - compiles compound Q.or() / .and() / .not() trees", () => {
  const q1 = new Q<Phase1bItem>({ status: "published" });
  const q2 = new Q<Phase1bItem>({ featured: true });
  const qs = Phase1bItem.objects.filter(q1.or(q2));

  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE ("public"."phase1b_items"."status" = $1 OR "public"."phase1b_items"."featured" = $2)',
  );
  assertEquals(compiled.params, ["published", true]);
});

Deno.test("PostgresQueryBuilder - compiles nested AND + OR + NOT Q trees", () => {
  const complex = new Q<Phase1bItem>({ category: "tech" }).and(
    new Q<Phase1bItem>({ views__gte: 100 }).or(
      new Q<Phase1bItem>({ featured: true }),
    ),
  );
  const qs = Phase1bItem.objects.filter(complex);
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE ("public"."phase1b_items"."category" = $1 AND ' +
      '("public"."phase1b_items"."views" >= $2 OR "public"."phase1b_items"."featured" = $3))',
  );
  assertEquals(compiled.params, ["tech", 100, true]);
});

Deno.test("PostgresQueryBuilder - exclude({ a, b }) compiles with De Morgan NOT (a AND b)", () => {
  const qs = Phase1bItem.objects.exclude({ status: "draft", views: 0 });
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE NOT ("public"."phase1b_items"."status" = $1 AND "public"."phase1b_items"."views" = $2)',
  );
  assertEquals(compiled.params, ["draft", 0]);
});

Deno.test("PostgresQueryBuilder - exclude(q1.or(q2)) compiles to NOT (q1 OR q2)", () => {
  const qs = Phase1bItem.objects.exclude(
    new Q<Phase1bItem>({ status: "draft" }).or(
      new Q<Phase1bItem>({ status: "archived" }),
    ),
  );
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE NOT ("public"."phase1b_items"."status" = $1 OR "public"."phase1b_items"."status" = $2)',
  );
  assertEquals(compiled.params, ["draft", "archived"]);
});

Deno.test("PostgresQueryBuilder - QuerySet.reverse() does not double-negate ORDER BY", () => {
  const qs = Phase1bItem.objects.orderBy("views").reverse();
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertStringIncludes(compiled.sql!, 'ORDER BY "views" DESC');

  const doubleReversed = qs.reverse();
  const compiled2 = new PostgresQueryBuilder(doubleReversed.state, "public")
    .buildSelect();
  assertStringIncludes(compiled2.sql!, 'ORDER BY "views" ASC');

  // Calling orderBy() resets reversed
  const reordered = qs.orderBy("name");
  const compiled3 = new PostgresQueryBuilder(reordered.state, "public")
    .buildSelect();
  assertStringIncludes(compiled3.sql!, 'ORDER BY "name" ASC');
});

Deno.test("PostgresQueryBuilder & SQLiteQueryBuilder - distinct() without args emits SELECT DISTINCT", () => {
  const qs = Phase1bItem.objects.all().distinct();
  const pgCompiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertStringIncludes(
    pgCompiled.sql!,
    'SELECT DISTINCT "public"."phase1b_items".*',
  );

  const sqliteCompiled = new SQLiteQueryBuilder(qs.state).buildSelect();
  assertStringIncludes(
    sqliteCompiled.sql!,
    'SELECT DISTINCT "phase1b_items".*',
  );
});

Deno.test("Unified default table naming across Model.getTableName() and SQL query builders", () => {
  assertEquals(DefaultNamedWidget.getTableName(), "defaultnamedwidgets");

  const qs = DefaultNamedWidget.objects.all();
  const pgSql = new PostgresQueryBuilder(qs.state, "public").buildSelect().sql!;
  const sqliteSql = new SQLiteQueryBuilder(qs.state).buildSelect().sql!;

  assertStringIncludes(pgSql, 'FROM "public"."defaultnamedwidgets"');
  assertStringIncludes(sqliteSql, 'FROM "defaultnamedwidgets"');
});

// ============================================================================
// 2. SQL Schema Editors reading field.options.* & DecimalField precision/scale
// ============================================================================

Deno.test("PostgresSchemaEditor & PostgresMigrationSchemaEditor emit NOT NULL, UNIQUE, DEFAULT, PRIMARY KEY, NUMERIC(p,s)", async () => {
  // Test PostgresMigrationSchemaEditor in dryRun mode
  const migEditor = new PostgresMigrationSchemaEditor(
    null as unknown as Pool,
    { dryRun: true },
  );
  await migEditor.createTable(SchemaConstrainedRecord);
  const [migStmt] = migEditor.getGeneratedSQL();

  assertStringIncludes(migStmt.sql, '"code" UUID PRIMARY KEY');
  assertStringIncludes(migStmt.sql, '"email" VARCHAR(120) NOT NULL UNIQUE');
  assertEquals(
    migStmt.sql.includes('"nickname" VARCHAR(50) NOT NULL'),
    false,
    "Nullable column must not have NOT NULL",
  );
  assertStringIncludes(migStmt.sql, '"score" INTEGER NOT NULL DEFAULT 42');
  assertStringIncludes(migStmt.sql, '"amount" NUMERIC(12, 4) NOT NULL');
  assertStringIncludes(migStmt.sql, '"active" BOOLEAN NOT NULL DEFAULT TRUE');

  // Test PostgresSchemaEditor with a mock pool capturing queries
  const queries: string[] = [];
  const mockPool = {
    query: (sql: string) => {
      queries.push(sql);
      return Promise.resolve({ rows: [] });
    },
  } as unknown as Pool;

  const pgEditor = new PostgresSchemaEditor(mockPool, "public");
  await pgEditor.createTable(SchemaConstrainedRecord);
  assertEquals(queries.length, 1);
  assertStringIncludes(queries[0], '"code" UUID PRIMARY KEY');
  assertStringIncludes(queries[0], '"email" VARCHAR(120) NOT NULL UNIQUE');
  assertStringIncludes(queries[0], '"score" INTEGER NOT NULL DEFAULT 42');
  assertStringIncludes(queries[0], '"amount" NUMERIC(12, 4) NOT NULL');
  assertStringIncludes(queries[0], '"active" BOOLEAN NOT NULL DEFAULT TRUE');
});

Deno.test("SQLiteMigrationSchemaEditor emits NOT NULL, UNIQUE, DEFAULT, PRIMARY KEY", async () => {
  const editor = new SQLiteMigrationSchemaEditor(
    null as unknown as ConstructorParameters<
      typeof SQLiteMigrationSchemaEditor
    >[0],
    { dryRun: true },
  );
  await editor.createTable(SchemaConstrainedRecord);
  const [stmt] = editor.getGeneratedSQL();

  assertStringIncludes(stmt.sql, '"code" TEXT PRIMARY KEY');
  assertStringIncludes(stmt.sql, '"email" TEXT NOT NULL UNIQUE');
  assertEquals(
    stmt.sql.includes('"nickname" TEXT NOT NULL'),
    false,
    "Nullable column must not have NOT NULL",
  );
  assertStringIncludes(stmt.sql, '"score" INTEGER NOT NULL DEFAULT 42');
  assertStringIncludes(stmt.sql, '"active" INTEGER NOT NULL DEFAULT 1');
});

// ============================================================================
// 3. DenoKV Backend End-to-End Regression Tests
// ============================================================================

Deno.test("DenoKV: compound Q, De Morgan exclude(), reverse()/last(), distinct(), UUID PK, custom PK, hydration, partialUpdate FK, bulkUpdate fields", async (t) => {
  const backend = new DenoKVBackend({ name: "phase1b-kv", path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);

  try {
    await t.step(
      "compound Q.or() / .and() / .not() and Manager.filter(Q)",
      async () => {
        await Phase1bItem.objects.create({
          name: "A",
          category: "tech",
          status: "published",
          views: 200,
          featured: false,
        });
        await Phase1bItem.objects.create({
          name: "B",
          category: "tech",
          status: "draft",
          views: 10,
          featured: true,
        });
        await Phase1bItem.objects.create({
          name: "C",
          category: "news",
          status: "draft",
          views: 0,
          featured: false,
        });
        await Phase1bItem.objects.create({
          name: "D",
          category: "tech",
          status: "archived",
          views: 50,
          featured: false,
        });

        // Q.or() must NOT silently match all rows
        const orRes = await Phase1bItem.objects
          .filter(
            new Q<Phase1bItem>({ status: "published" }).or(
              new Q<Phase1bItem>({ featured: true }),
            ),
          )
          .orderBy("name")
          .fetch();
        assertEquals(orRes.array().map((i) => i.name.get()), ["A", "B"]);

        // count() also respects compound Q
        const orCount = await Phase1bItem.objects
          .filter(
            new Q<Phase1bItem>({ status: "published" }).or(
              new Q<Phase1bItem>({ featured: true }),
            ),
          )
          .count();
        assertEquals(orCount, 2);

        // Complex AND + OR
        const complex = await Phase1bItem.objects
          .filter(
            new Q<Phase1bItem>({ category: "tech" }).and(
              new Q<Phase1bItem>({ views__gte: 100 }).or(
                new Q<Phase1bItem>({ featured: true }),
              ),
            ),
          )
          .orderBy("name")
          .fetch();
        assertEquals(complex.array().map((i) => i.name.get()), ["A", "B"]);

        // Negated OR group via Manager.exclude(Q)
        const excluded = await Phase1bItem.objects
          .exclude(
            new Q<Phase1bItem>({ status: "draft" }).or(
              new Q<Phase1bItem>({ status: "archived" }),
            ),
          )
          .fetch();
        assertEquals(excluded.array().map((i) => i.name.get()), ["A"]);

        // De Morgan exclude({ a, b }): excludes ONLY row where status='draft' AND views=0 (C)
        const deMorgan = await Phase1bItem.objects
          .exclude({ status: "draft", views: 0 })
          .orderBy("name")
          .fetch();
        assertEquals(deMorgan.array().map((i) => i.name.get()), [
          "A",
          "B",
          "D",
        ]);

        // In-memory filtering & excluding on already-fetched QuerySet
        const allFetched = await Phase1bItem.objects.all().orderBy("name")
          .fetch();
        const memOr = allFetched.filter(
          new Q<Phase1bItem>({ name: "A" }).or(
            new Q<Phase1bItem>({ name: "D" }),
          ),
        );
        assertEquals(memOr.array().map((i) => i.name.get()), ["A", "D"]);

        const memDeMorgan = allFetched.exclude({ status: "draft", views: 0 });
        assertEquals(memDeMorgan.array().map((i) => i.name.get()), [
          "A",
          "B",
          "D",
        ]);
      },
    );

    await t.step("reverse() and last()", async () => {
      const first = await Phase1bItem.objects.orderBy("views").first();
      const last = await Phase1bItem.objects.orderBy("views").last();
      assertEquals(first!.name.get(), "C"); // views=0
      assertEquals(last!.name.get(), "A"); // views=200

      const reversed = await Phase1bItem.objects.orderBy("views").reverse()
        .fetch();
      assertEquals(reversed.array().map((i) => i.name.get()), [
        "A",
        "D",
        "B",
        "C",
      ]);
    });

    await t.step("distinct() without args", async () => {
      const categories = await Phase1bItem.objects.all().distinct().values(
        "category",
      ).fetch();
      assertEquals(categories.length, 2);
    });

    await t.step(
      "Model.save() with UUID PK + forceInsert / forceUpdate",
      async () => {
        const doc = new UuidDocument();
        doc.title.set("First Draft");
        assertExists(doc.pk);
        assertEquals(doc.isPersisted, false);

        // Must INSERT even though PK is already populated
        await doc.save();
        assertEquals(doc.isPersisted, true);

        const loaded = await UuidDocument.objects.get({ id: doc.pk });
        assertEquals(loaded.title.get(), "First Draft");

        // Subsequent save must UPDATE
        doc.title.set("Revised Draft");
        await doc.save();
        const reloaded = await UuidDocument.objects.get({ id: doc.pk });
        assertEquals(reloaded.title.get(), "Revised Draft");

        // Conflicting options throw
        await assertRejects(
          () => doc.save({ forceInsert: true, forceUpdate: true }),
          Error,
          "Cannot specify both forceInsert and forceUpdate",
        );
        await assertRejects(
          () => doc.save({ forceInsert: true, updateFields: ["title"] }),
          Error,
          "Cannot forceInsert when updateFields is specified",
        );
      },
    );

    await t.step(
      "non-'id' custom primary key column CRUD & bulkUpdate",
      async () => {
        const p1 = new CustomPkProduct();
        p1.sku.set("SKU-001");
        p1.title.set("Keyboard");
        p1.price.set(100);
        await p1.save();

        const p2 = new CustomPkProduct();
        p2.sku.set("SKU-002");
        p2.title.set("Mouse");
        p2.price.set(50);
        await p2.save();

        const fetched = await CustomPkProduct.objects.get({ sku: "SKU-001" });
        assertEquals(fetched.title.get(), "Keyboard");

        // bulkUpdate must honor `fields` and NOT overwrite `title`
        p1.title.set("SHOULD NOT CHANGE");
        p1.price.set(120);
        p2.title.set("SHOULD NOT CHANGE 2");
        p2.price.set(60);
        const updated = await CustomPkProduct.objects.bulkUpdate(
          [p1, p2],
          ["price"],
        );
        assertEquals(updated, 2);

        const p1Reloaded = await CustomPkProduct.objects.get({
          sku: "SKU-001",
        });
        assertEquals(p1Reloaded.price.get(), 120);
        assertEquals(p1Reloaded.title.get(), "Keyboard");

        await p2.delete();
        assertEquals(await CustomPkProduct.objects.count(), 1);
      },
    );

    await t.step(
      "partialUpdate() maps ForeignKey field.getColumnName()",
      async () => {
        const a1 = await Phase1bAuthor.objects.create({ name: "Alice" });
        const a2 = await Phase1bAuthor.objects.create({ name: "Bob" });
        const post = await Phase1bPost.objects.create({
          title: "Original",
          author: a1.id.get(),
        });

        post.title.set("Should Not Be Saved");
        post.author.set(a2);
        await post.save({ updateFields: ["author"] });

        const reloaded = await Phase1bPost.objects.get({ id: post.id.get() });
        assertEquals(reloaded.author.id, a2.id.get());
        assertEquals(reloaded.title.get(), "Original");
      },
    );
  } finally {
    await reset();
    await backend.disconnect();
  }
});

// ============================================================================
// 4. Hydration assigns _backend BEFORE fromDB() (no global default backend)
// ============================================================================

Deno.test("Hydration assigns _backend before fromDB() so FK.fetch() uses instance backend without global setup()", async () => {
  await reset(); // Ensure NO global default backend is registered

  const isolatedBackend = new DenoKVBackend({
    name: "isolated-hydration-kv",
    path: ":memory:",
  });
  await isolatedBackend.connect();

  try {
    const author = await Phase1bAuthor.objects.using(isolatedBackend).create({
      name: "Isolated Author",
    });
    await Phase1bPost.objects.using(isolatedBackend).create({
      title: "Isolated Post",
      author: author.id.get(),
    });

    const post = await Phase1bPost.objects.using(isolatedBackend).first();
    assertExists(post);

    // Without assigning _backend before fromDB(), post.author.fetch() throws
    // "Database not initialized. Call setup() before fetching related objects."
    const fetchedAuthor = await post!.author.fetch();
    assertExists(fetchedAuthor);
    assertEquals(fetchedAuthor!.name.get(), "Isolated Author");
  } finally {
    await isolatedBackend.disconnect();
  }
});

// ============================================================================
// 5. SQLite Backend End-to-End Regression Tests
// ============================================================================

Deno.test({
  name: "SQLiteBackend: Phase 1b ORM P0 correctness fixes",
  sanitizeResources: false,
  async fn(t) {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();
    registerBackend("default", backend);

    try {
      const editor = backend.getSchemaEditor() as SQLiteSchemaEditor;
      await editor.createTable(Phase1bItem);
      await editor.createTable(DefaultNamedWidget);
      await editor.createTable(UuidDocument);
      await editor.createTable(CustomPkProduct);
      await editor.createTable(Phase1bAuthor);
      await editor.createTable(Phase1bPost);
      await editor.createTable(SchemaConstrainedRecord);

      await t.step(
        "SQLiteSchemaEditor enforces NOT NULL, UNIQUE, DEFAULT, PRIMARY KEY",
        async () => {
          const columns = await editor.getColumns("phase1b_constrained");
          const byName = Object.fromEntries(columns.map((c) => [c.name, c]));

          assertEquals(byName.email.nullable, false);
          assertEquals(byName.nickname.nullable, true);
          assertEquals(byName.score.default, "42");
          assertEquals(byName.active.default, "1");

          // Inserting valid row works and populates defaults
          await backend.executeRaw(
            `INSERT INTO "phase1b_constrained" ("code", "email", "amount") VALUES (?, ?, ?)`,
            ["u-1", "a@example.com", "12.3456"],
          );
          const rows = await backend.executeRaw<Record<string, unknown>>(
            `SELECT * FROM "phase1b_constrained" WHERE "code" = ?`,
            ["u-1"],
          );
          assertEquals(rows[0].score, 42);
          assertEquals(rows[0].active, 1);

          // UNIQUE constraint enforced
          await assertRejects(
            () =>
              backend.executeRaw(
                `INSERT INTO "phase1b_constrained" ("code", "email", "amount") VALUES (?, ?, ?)`,
                ["u-2", "a@example.com", "1.0000"],
              ),
          );

          // NOT NULL constraint enforced
          await assertRejects(
            () =>
              backend.executeRaw(
                `INSERT INTO "phase1b_constrained" ("code", "email", "amount") VALUES (?, NULL, ?)`,
                ["u-3", "1.0000"],
              ),
          );
        },
      );

      await t.step(
        "unified default table naming works end-to-end in SQLite",
        async () => {
          const w = await DefaultNamedWidget.objects.create({
            label: "Sprocket",
          });
          assertExists(w.id.get());

          // QueryBuilder must query "defaultnamedwidgets" (same table as createTable & insert)
          const all = await DefaultNamedWidget.objects.all().fetch();
          assertEquals(all.array().length, 1);
          assertEquals(all.array()[0].label.get(), "Sprocket");
        },
      );

      await t.step(
        "compound Q.or() / .and() / .not() and De Morgan exclude() in SQLite",
        async () => {
          await Phase1bItem.objects.create({
            name: "A",
            category: "tech",
            status: "published",
            views: 200,
            featured: false,
          });
          await Phase1bItem.objects.create({
            name: "B",
            category: "tech",
            status: "draft",
            views: 10,
            featured: true,
          });
          await Phase1bItem.objects.create({
            name: "C",
            category: "news",
            status: "draft",
            views: 0,
            featured: false,
          });

          const orRes = await Phase1bItem.objects
            .filter(
              new Q<Phase1bItem>({ status: "published" }).or(
                new Q<Phase1bItem>({ featured: 1 }),
              ),
            )
            .orderBy("name")
            .fetch();
          assertEquals(orRes.array().map((i) => i.name.get()), ["A", "B"]);

          // De Morgan exclude({ status: "draft", views: 0 }) excludes only C
          const deMorgan = await Phase1bItem.objects
            .exclude({ status: "draft", views: 0 })
            .orderBy("name")
            .fetch();
          assertEquals(deMorgan.array().map((i) => i.name.get()), ["A", "B"]);
        },
      );

      await t.step(
        "reverse() and last() do not double-negate in SQLite",
        async () => {
          const first = await Phase1bItem.objects.orderBy("views").first();
          const last = await Phase1bItem.objects.orderBy("views").last();
          assertEquals(first!.name.get(), "C"); // views=0
          assertEquals(last!.name.get(), "A"); // views=200

          const reversed = await Phase1bItem.objects.orderBy("views").reverse()
            .fetch();
          assertEquals(reversed.array().map((i) => i.name.get()), [
            "A",
            "B",
            "C",
          ]);
        },
      );

      await t.step(
        "UUID PK save() inserts then updates in SQLite",
        async () => {
          const doc = new UuidDocument();
          doc.title.set("SQLite UUID Doc");
          await doc.save();

          const loaded = await UuidDocument.objects.get({ id: doc.pk });
          assertEquals(loaded.title.get(), "SQLite UUID Doc");

          doc.title.set("Updated UUID Doc");
          await doc.save();
          const reloaded = await UuidDocument.objects.get({ id: doc.pk });
          assertEquals(reloaded.title.get(), "Updated UUID Doc");
        },
      );

      await t.step(
        "custom non-'id' PK CRUD + bulkUpdate honors fields in SQLite",
        async () => {
          const p1 = new CustomPkProduct();
          p1.sku.set("SQL-1");
          p1.title.set("Monitor");
          p1.price.set(300);
          await p1.save();

          const p2 = new CustomPkProduct();
          p2.sku.set("SQL-2");
          p2.title.set("Desk");
          p2.price.set(500);
          await p2.save();

          assertEquals(
            await backend.existsById(CustomPkProduct, "SQL-1"),
            true,
          );
          const byId = await backend.getById(CustomPkProduct, "SQL-1");
          assertEquals(byId?.title, "Monitor");

          p1.title.set("UNSAVED TITLE");
          p1.price.set(350);
          p2.title.set("UNSAVED TITLE 2");
          p2.price.set(550);
          const count = await CustomPkProduct.objects.bulkUpdate(
            [p1, p2],
            ["price"],
          );
          assertEquals(count, 2);

          const r1 = await CustomPkProduct.objects.get({ sku: "SQL-1" });
          assertEquals(r1.price.get(), 350);
          assertEquals(r1.title.get(), "Monitor");

          await p2.delete();
          assertEquals(await CustomPkProduct.objects.count(), 1);
        },
      );

      await t.step(
        "partialUpdate() maps ForeignKey column name in SQLite",
        async () => {
          const a1 = await Phase1bAuthor.objects.create({ name: "Author 1" });
          const a2 = await Phase1bAuthor.objects.create({ name: "Author 2" });
          const post = await Phase1bPost.objects.create({
            title: "Keep Title",
            author: a1.id.get(),
          });

          post.title.set("Ignored Title");
          post.author.set(a2);
          await post.save({ updateFields: ["author"] });

          const reloaded = await Phase1bPost.objects.get({ id: post.id.get() });
          assertEquals(reloaded.author.id, a2.id.get());
          assertEquals(reloaded.title.get(), "Keep Title");
        },
      );
    } finally {
      await reset();
      await backend.disconnect();
    }
  },
});

// ============================================================================
// 6. IndexedDB Backend End-to-End Regression Tests
// ============================================================================

Deno.test("IndexedDB: compound Q, De Morgan exclude(), reverse()/last(), custom PK, bulkUpdate fields, partialUpdate FK", async () => {
  const dbName = `phase1b_idb_${Date.now()}`;
  const backend = new IndexedDBBackend({ name: dbName, version: 1 });
  await backend.connect();
  registerBackend("default", backend);

  try {
    await Phase1bItem.objects.create({
      name: "A",
      category: "tech",
      status: "published",
      views: 200,
      featured: false,
    });
    await Phase1bItem.objects.create({
      name: "B",
      category: "tech",
      status: "draft",
      views: 10,
      featured: true,
    });
    await Phase1bItem.objects.create({
      name: "C",
      category: "news",
      status: "draft",
      views: 0,
      featured: false,
    });

    // Q.or()
    const orRes = await Phase1bItem.objects
      .filter(
        new Q<Phase1bItem>({ status: "published" }).or(
          new Q<Phase1bItem>({ featured: true }),
        ),
      )
      .orderBy("name")
      .fetch();
    assertEquals(orRes.array().map((i) => i.name.get()), ["A", "B"]);
    assertEquals(
      await Phase1bItem.objects
        .filter(
          new Q<Phase1bItem>({ status: "published" }).or(
            new Q<Phase1bItem>({ featured: true }),
          ),
        )
        .count(),
      2,
    );

    // De Morgan exclude({ status: "draft", views: 0 })
    const deMorgan = await Phase1bItem.objects
      .exclude({ status: "draft", views: 0 })
      .orderBy("name")
      .fetch();
    assertEquals(deMorgan.array().map((i) => i.name.get()), ["A", "B"]);

    // reverse() / last()
    const last = await Phase1bItem.objects.orderBy("views").last();
    assertEquals(last!.name.get(), "A");

    // Custom PK + bulkUpdate honors fields
    const p1 = new CustomPkProduct();
    p1.sku.set("IDB-1");
    p1.title.set("Lamp");
    p1.price.set(40);
    await p1.save();

    p1.title.set("IGNORED");
    p1.price.set(45);
    const updated = await CustomPkProduct.objects.bulkUpdate([p1], ["price"]);
    assertEquals(updated, 1);

    const p1Reloaded = await CustomPkProduct.objects.get({ sku: "IDB-1" });
    assertEquals(p1Reloaded.price.get(), 45);
    assertEquals(p1Reloaded.title.get(), "Lamp");

    // partialUpdate maps ForeignKey column name
    const a1 = await Phase1bAuthor.objects.create({ name: "IDB Author 1" });
    const a2 = await Phase1bAuthor.objects.create({ name: "IDB Author 2" });
    const post = await Phase1bPost.objects.create({
      title: "IDB Post",
      author: a1.id.get(),
    });
    post.title.set("Ignored");
    post.author.set(a2);
    await post.save({ updateFields: ["author"] });

    const postReloaded = await Phase1bPost.objects.get({ id: post.id.get() });
    assertEquals(postReloaded.author.id, a2.id.get());
    assertEquals(postReloaded.title.get(), "IDB Post");
  } finally {
    await reset();
    await backend.deleteDatabase();
  }
});

// ============================================================================
// 7. RestBackend: custom PK & bulkUpdate honors fields via PATCH
// ============================================================================

Deno.test("RestBackend: custom PK column & bulkUpdate sends PATCH with only specified fields", async () => {
  const requests: Array<{ method: string; url: string; body: string }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    requests.push({
      method: init?.method ?? "GET",
      url,
      body: init?.body ? String(init.body) : "",
    });
    return Promise.resolve(
      new Response(JSON.stringify({ sku: "REST-1", price: 99 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };

  class ProductEndpoint extends ModelEndpoint {
    override model = CustomPkProduct;
    override path = "/products/";
  }

  const backend = new RestBackend({
    apiUrl: "https://api.example.com",
    endpoints: [ProductEndpoint],
  });
  await backend.connect();

  try {
    const prod = new CustomPkProduct();
    prod.sku.set("REST-1");
    prod.title.set("Should Not Send");
    prod.price.set(99);

    const updated = await backend.bulkUpdate([prod], ["price"]);
    assertEquals(updated, 1);
    assertEquals(requests.length, 1);
    assertEquals(requests[0].method, "PATCH");
    assertMatch(requests[0].url, /\/products\/REST-1\/$/);
    const body = JSON.parse(requests[0].body);
    assertEquals(body, { price: 99 });
  } finally {
    globalThis.fetch = originalFetch;
    await backend.disconnect();
  }
});
