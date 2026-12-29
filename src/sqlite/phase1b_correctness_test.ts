/**
 * Phase 1b SQLite ORM P0 Correctness Regression Tests (Issue #463)
 *
 * Covers SQLiteQueryBuilder, SQLiteSchemaEditor, SQLiteMigrationSchemaEditor,
 * and end-to-end SQLiteBackend operations.
 *
 * @module
 */

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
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
} from "@alexi/core/db";
import { registerBackend, reset } from "@alexi/core/db/setup";
import {
  SQLiteBackend,
  SQLiteMigrationSchemaEditor,
  SQLiteQueryBuilder,
  SQLiteSchemaEditor,
} from "./mod.ts";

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

class DefaultNamedWidget extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 80 });

  static objects = new Manager(DefaultNamedWidget);
}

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

class CustomPkProduct extends Model {
  sku = new CharField({ maxLength: 40, primaryKey: true });
  title = new CharField({ maxLength: 120 });
  price = new IntegerField({ default: 0 });

  static objects = new Manager(CustomPkProduct);
  static override meta = {
    dbTable: "phase1b_products",
  };
}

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

Deno.test("SQLiteQueryBuilder - distinct() without args emits SELECT DISTINCT", () => {
  const qs = Phase1bItem.objects.all().distinct();
  const sqliteCompiled = new SQLiteQueryBuilder(qs.state).buildSelect();
  assertStringIncludes(
    sqliteCompiled.sql!,
    'SELECT DISTINCT "phase1b_items".*',
  );
});

Deno.test("SQLiteQueryBuilder - unified default table naming matches Model.getTableName()", () => {
  assertEquals(DefaultNamedWidget.getTableName(), "defaultnamedwidgets");
  const qs = DefaultNamedWidget.objects.all();
  const sqliteSql = new SQLiteQueryBuilder(qs.state).buildSelect().sql!;
  assertStringIncludes(sqliteSql, 'FROM "defaultnamedwidgets"');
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

          await assertRejects(
            () =>
              backend.executeRaw(
                `INSERT INTO "phase1b_constrained" ("code", "email", "amount") VALUES (?, ?, ?)`,
                ["u-2", "a@example.com", "1.0000"],
              ),
          );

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
          assertEquals(first!.name.get(), "C");
          assertEquals(last!.name.get(), "A");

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
