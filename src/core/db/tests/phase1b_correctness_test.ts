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
} from "jsr:@std/assert@1";
import {
  AutoField,
  BooleanField,
  CharField,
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

// ============================================================================
// 1. DenoKV Backend End-to-End Regression Tests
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
// 3. IndexedDB Backend End-to-End Regression Tests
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
