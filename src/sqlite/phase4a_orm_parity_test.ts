/**
 * Phase 4a — ORM & Migrations Deep Parity Tests (SQLite)
 *
 * Covers:
 * - Context-bound `atomic()` via AsyncLocalStorage, nested SAVEPOINTs, `onCommit()`
 * - Unified `SQLiteSchemaEditor` & absence of `PRAGMA writable_schema=ON`
 * - `OnDelete` enforcement (`CASCADE`, `PROTECT`, `SET_NULL`, `SET_DEFAULT`, `DO_NOTHING`)
 * - Migrations engine: cross-app dependency planning, transactional `_applyMigration()`,
 *   backend-agnostic `cleanup()`
 * - `ModelMeta` (`ordering`, `indexes`, `uniqueTogether`, `abstract`)
 * - `selectRelated()` single-query SQL JOIN hydration
 * - Real `prefetchRelated()` (reverse FK, M2M, nested paths)
 * - `ManyToManyField` through tables (auto-created + explicit `through`)
 * - `annotate()` with `GROUP BY`, `HAVING`, `ORDER BY` + hydration
 * - `F()` expressions in `filter()` and `update()`
 * - Model signals (`preSave`, `postSave`, `preDelete`, `postDelete`)
 * - `clean()`, `cleanFields()`, `validateUnique()`, `fullClean()`
 *
 * @module
 */

import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert";
import {
  atomic,
  AutoField,
  Avg,
  BooleanField,
  CharField,
  Count,
  F,
  ForeignKey,
  IntegerField,
  Manager,
  ManyToManyField,
  Model,
  onCommit,
  OnDelete,
  ProtectedError,
  registerBackend,
  reset,
  Sum,
  ValidationError,
} from "@alexi/core/db";
import type {
  ManyToManyManager,
  ModelMeta,
  QueryState,
  RelatedManager,
} from "@alexi/core/db";
import {
  Migration,
  MigrationExecutor,
  MigrationLoader,
} from "@alexi/core/db/migrations";
import type { MigrationSchemaEditor } from "@alexi/core/db/migrations";
import { postDelete, postSave, preDelete, preSave } from "@alexi/core/signals";
import { SQLiteBackend } from "./backend.ts";
import { SQLiteSchemaEditor } from "./schema_editor.ts";
import { SQLiteMigrationSchemaEditor } from "./migration_schema_editor.ts";

// ============================================================================
// Helper: fresh in-memory SQLite backend
// ============================================================================

async function withSQLite(
  fn: (backend: SQLiteBackend) => Promise<void>,
): Promise<void> {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await backend.connect();
  registerBackend("default", backend);
  try {
    await fn(backend);
  } finally {
    await backend.disconnect();
    await reset();
    preSave.clear();
    postSave.clear();
    preDelete.clear();
    postDelete.clear();
  }
}

// ============================================================================
// Models for Phase 4a Tests
// ============================================================================

class P4AbstractBase extends Model {
  createdOrder = new IntegerField({ default: 0 });

  static override meta: ModelMeta = {
    abstract: true,
  };
}

class P4ConcreteChild extends P4AbstractBase {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 100 });

  static objects = new Manager(P4ConcreteChild);
  static override meta: ModelMeta = {
    dbTable: "p4_concrete_children",
    ordering: ["-createdOrder", "title"],
    indexes: [{ fields: ["title"], name: "idx_p4_concrete_title" }],
  };
}

class P4UniquePair extends Model {
  id = new AutoField({ primaryKey: true });
  tenant = new CharField({ maxLength: 50 });
  slug = new CharField({ maxLength: 50 });
  code = new CharField({ maxLength: 50, unique: true, null: true });

  static objects = new Manager(P4UniquePair);
  static override meta = {
    dbTable: "p4_unique_pairs",
    uniqueTogether: [["tenant", "slug"]],
  };
}

class P4Author extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  declare books: RelatedManager<P4Book>;

  static objects = new Manager(P4Author);
  static override meta = {
    dbTable: "p4_authors",
  };
}

class P4Tag extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 50 });

  declare books: ManyToManyManager<P4Book>;

  static objects = new Manager(P4Tag);
  static override meta = {
    dbTable: "p4_tags",
  };
}

class P4Book extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  pages = new IntegerField({ default: 100 });
  views = new IntegerField({ default: 0 });
  price = new IntegerField({ default: 10 });
  cost = new IntegerField({ default: 5 });
  author = new ForeignKey<P4Author>(P4Author, {
    onDelete: OnDelete.CASCADE,
    relatedName: "books",
    null: true,
  });
  tags = new ManyToManyField<P4Tag>(P4Tag, { relatedName: "books" });

  declare reviews: RelatedManager<P4Review>;

  static objects = new Manager(P4Book);
  static override meta = {
    dbTable: "p4_books",
  };
}

class P4Review extends Model {
  id = new AutoField({ primaryKey: true });
  rating = new IntegerField({ default: 5 });
  book = new ForeignKey<P4Book>(P4Book, {
    onDelete: OnDelete.CASCADE,
    relatedName: "reviews",
  });

  static objects = new Manager(P4Review);
  static override meta = {
    dbTable: "p4_reviews",
  };
}

// Models for OnDelete policies (PROTECT, SET_NULL, SET_DEFAULT, DO_NOTHING)
class P4Category extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(P4Category);
  static override meta = {
    dbTable: "p4_categories",
  };
}

class P4ProtectedItem extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  category = new ForeignKey<P4Category>(P4Category, {
    onDelete: OnDelete.PROTECT,
  });

  static objects = new Manager(P4ProtectedItem);
  static override meta = {
    dbTable: "p4_protected_items",
  };
}

class P4NullableItem extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  category = new ForeignKey<P4Category>(P4Category, {
    onDelete: OnDelete.SET_NULL,
    null: true,
  });

  static objects = new Manager(P4NullableItem);
  static override meta = {
    dbTable: "p4_nullable_items",
  };
}

class P4DefaultCat extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(P4DefaultCat);
  static override meta = {
    dbTable: "p4_default_cats",
  };
}

class P4DefaultItem extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  category = new ForeignKey<P4DefaultCat>(P4DefaultCat, {
    onDelete: OnDelete.SET_DEFAULT,
    default: 1,
  });

  static objects = new Manager(P4DefaultItem);
  static override meta = {
    dbTable: "p4_default_items",
  };
}

// Explicit through M2M models
class P4Person extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(P4Person);
  static override meta = { dbTable: "p4_persons" };
}

class P4Group extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  members = new ManyToManyField<P4Person>(P4Person, {
    through: "P4Membership",
    relatedName: "groups",
  });

  static objects = new Manager(P4Group);
  static override meta = { dbTable: "p4_groups" };
}

class P4Membership extends Model {
  id = new AutoField({ primaryKey: true });
  group = new ForeignKey<P4Group>(P4Group, { onDelete: OnDelete.CASCADE });
  person = new ForeignKey<P4Person>(P4Person, { onDelete: OnDelete.CASCADE });
  role = new CharField({ maxLength: 50, default: "member" });

  static objects = new Manager(P4Membership);
  static override meta = { dbTable: "p4_memberships" };
}

// Model with custom clean() validation
class P4Event extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50 });
  startHour = new IntegerField();
  endHour = new IntegerField();
  active = new BooleanField({ default: true });

  static objects = new Manager(P4Event);
  static override meta = { dbTable: "p4_events" };

  override clean(): void {
    const start = this.startHour.get();
    const end = this.endHour.get();
    if (start !== null && end !== null && end <= start) {
      throw new ValidationError({
        endHour: "endHour must be greater than startHour",
      });
    }
  }
}

// ============================================================================
// 1. Context-bound atomic(), nested SAVEPOINTs, onCommit()
// ============================================================================

Deno.test("Phase 4a: atomic() commits on success and rolls back on error", async () => {
  await withSQLite(async (backend) => {
    await backend.getSchemaEditor().createTable(P4Author);

    await atomic(async () => {
      await P4Author.objects.create({ name: "Committed" });
    });
    assertEquals(await P4Author.objects.count(), 1);

    await assertRejects(
      async () => {
        await atomic(async () => {
          await P4Author.objects.create({ name: "RolledBack" });
          throw new Error("boom");
        });
      },
      Error,
      "boom",
    );

    assertEquals(await P4Author.objects.count(), 1);
  });
});

Deno.test("Phase 4a: nested atomic() uses SAVEPOINT so inner rollback preserves outer work", async () => {
  await withSQLite(async (backend) => {
    await backend.getSchemaEditor().createTable(P4Author);
    const committedEvents: string[] = [];

    await atomic(async () => {
      await P4Author.objects.create({ name: "Outer" });
      onCommit(() => {
        committedEvents.push("outer");
      });

      // Inner savepoint that fails and is caught
      try {
        await atomic(async () => {
          await P4Author.objects.create({ name: "InnerRolledBack" });
          onCommit(() => {
            committedEvents.push("inner_failed");
          });
          throw new Error("inner fail");
        });
      } catch {
        // Swallow inner error — outer transaction continues
      }

      // Inner savepoint that succeeds
      await atomic(async () => {
        await P4Author.objects.create({ name: "InnerCommitted" });
        onCommit(() => {
          committedEvents.push("inner_ok");
        });
      });

      // onCommit callbacks must NOT have fired yet before outermost commit
      assertEquals(committedEvents, []);
    });

    const names = (await P4Author.objects.orderBy("id").fetch())
      .array()
      .map((a) => a.name.get());
    assertEquals(names, ["Outer", "InnerCommitted"]);
    assertEquals(committedEvents, ["outer", "inner_ok"]);
  });
});

Deno.test("Phase 4a: onCommit() discards callbacks on outer rollback and runs immediately outside atomic()", async () => {
  await withSQLite(async (backend) => {
    await backend.getSchemaEditor().createTable(P4Author);
    const events: string[] = [];

    // Outside atomic(): runs immediately
    onCommit(() => {
      events.push("immediate");
    });
    assertEquals(events, ["immediate"]);

    // Inside rolled-back outer atomic(): never runs
    await assertRejects(async () => {
      await atomic(async () => {
        onCommit(() => {
          events.push("should_not_run");
        });
        await atomic(async () => {
          onCommit(() => {
            events.push("inner_also_discarded");
          });
        });
        throw new Error("outer abort");
      });
    });

    assertEquals(events, ["immediate"]);
  });
});

// ============================================================================
// 2. Unified SchemaEditor & No PRAGMA writable_schema=ON
// ============================================================================

Deno.test("Phase 4a: SQLiteSchemaEditor is unified and PRAGMA writable_schema is OFF", async () => {
  await withSQLite(async (backend) => {
    const editor = backend.getSchemaEditor();
    const migEditor = backend.getMigrationSchemaEditor();
    assertEquals(editor instanceof SQLiteSchemaEditor, true);
    assertEquals(migEditor instanceof SQLiteSchemaEditor, true);
    assertEquals(SQLiteMigrationSchemaEditor, SQLiteSchemaEditor);

    const rows = await backend.executeRaw<{ writable_schema: number }>(
      "PRAGMA writable_schema",
    );
    assertEquals(rows[0].writable_schema, 0);
  });
});

// ============================================================================
// 3. OnDelete Enforcement (SQL DDL + ORM Collector)
// ============================================================================

Deno.test("Phase 4a: OnDelete CASCADE, PROTECT, SET_NULL, and SET_DEFAULT enforcement", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);
    await schema.createTable(P4Review);
    await schema.createTable(P4Category);
    await schema.createTable(P4ProtectedItem);
    await schema.createTable(P4NullableItem);
    await schema.createTable(P4DefaultCat);
    await schema.createTable(P4DefaultItem);

    // --- CASCADE (multi-level: Author -> Book -> Review) ---
    const author = await P4Author.objects.create({ name: "Ada" });
    const book = await P4Book.objects.create({
      title: "Notes",
      author: author.pk,
    });
    await P4Review.objects.create({ rating: 5, book: book.pk });

    const deletedModels: string[] = [];
    postDelete.connect((_sender, payload) => {
      deletedModels.push((payload.instance as Model).constructor.name);
    });

    await author.delete();
    assertEquals(await P4Author.objects.count(), 0);
    assertEquals(await P4Book.objects.count(), 0);
    assertEquals(await P4Review.objects.count(), 0);
    // Children deleted before parent
    assertEquals(deletedModels, ["P4Review", "P4Book", "P4Author"]);
    postDelete.clear();

    // --- PROTECT ---
    const cat = await P4Category.objects.create({ name: "Tech" });
    const protectedItem = await P4ProtectedItem.objects.create({
      name: "Laptop",
      category: cat.pk,
    });

    await assertRejects(
      async () => {
        await cat.delete();
      },
      ProtectedError,
    );
    assertEquals(await P4Category.objects.count(), 1);

    // QuerySet.delete() also enforces PROTECT
    await assertRejects(
      async () => {
        await P4Category.objects.filter({ id: cat.pk }).delete();
      },
      ProtectedError,
    );

    // After removing the protected item, category deletion succeeds
    await protectedItem.delete();
    await cat.delete();
    assertEquals(await P4Category.objects.count(), 0);

    // --- SET_NULL ---
    const cat2 = await P4Category.objects.create({ name: "Misc" });
    const nullableItem = await P4NullableItem.objects.create({
      name: "Widget",
      category: cat2.pk,
    });
    await cat2.delete();
    await nullableItem.refresh();
    assertEquals(nullableItem.category.id, null);

    // --- SET_DEFAULT ---
    const fallbackCat = await P4DefaultCat.objects.create({
      id: 1,
      name: "Fallback",
    });
    const tempCat = await P4DefaultCat.objects.create({
      id: 2,
      name: "Temp",
    });
    const defItem = await P4DefaultItem.objects.create({
      name: "Gadget",
      category: tempCat.pk,
    });
    await tempCat.delete();
    await defItem.refresh();
    assertEquals(defItem.category.id, fallbackCat.pk);
  });
});

// ============================================================================
// 4. ModelMeta (ordering, indexes, uniqueTogether, abstract)
// ============================================================================

Deno.test("Phase 4a: ModelMeta ordering, indexes, uniqueTogether, and abstract", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();

    // abstract model cannot create table or save
    await assertRejects(
      async () => {
        await schema.createTable(P4AbstractBase);
      },
      Error,
      "abstract",
    );
    const absInst = new P4AbstractBase();
    await assertRejects(
      async () => {
        await absInst.save();
      },
      Error,
      "abstract",
    );

    // Concrete subclass inherits fields and is NOT abstract
    await schema.createTable(P4ConcreteChild);
    await P4ConcreteChild.objects.create({ title: "B", createdOrder: 1 });
    await P4ConcreteChild.objects.create({ title: "A", createdOrder: 1 });
    await P4ConcreteChild.objects.create({ title: "C", createdOrder: 2 });

    // Default ordering: ["-createdOrder", "title"] -> C(2), A(1), B(1)
    const defaultRows = (await P4ConcreteChild.objects.all().fetch())
      .array()
      .map((r) => r.title.get());
    assertEquals(defaultRows, ["C", "A", "B"]);

    // Explicit orderBy overrides default ordering
    const ascTitle = (await P4ConcreteChild.objects.orderBy("title").fetch())
      .array()
      .map((r) => r.title.get());
    assertEquals(ascTitle, ["A", "B", "C"]);

    // Verify custom index created in SQLite metadata
    const indexes = await backend.executeRaw<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'p4_concrete_children'`,
    );
    assertEquals(
      indexes.some((i) => i.name === "idx_p4_concrete_title"),
      true,
    );

    // uniqueTogether enforced in DB
    await schema.createTable(P4UniquePair);
    await P4UniquePair.objects.create({ tenant: "acme", slug: "home" });
    await P4UniquePair.objects.create({ tenant: "beta", slug: "home" });
    await assertRejects(async () => {
      await P4UniquePair.objects.create({ tenant: "acme", slug: "home" });
    });
  });
});

// ============================================================================
// 5. selectRelated() Single-Query SQL JOIN Hydration
// ============================================================================

Deno.test("Phase 4a: selectRelated() hydrates related objects from SQL JOIN in 1 query", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);
    await schema.createTable(P4Review);

    const ada = await P4Author.objects.create({ name: "Ada Lovelace" });
    const book = await P4Book.objects.create({
      title: "Analytical Engine",
      author: ada.pk,
    });
    const orphanBook = await P4Book.objects.create({
      title: "Anonymous",
      author: null,
    });
    await P4Review.objects.create({ rating: 5, book: book.pk });

    // Spy on backend.execute to verify single-query JOIN hydration
    let queryCount = 0;
    const origExecute = backend.execute.bind(backend);
    backend.execute = <T extends Model>(state: QueryState<T>) => {
      queryCount++;
      return origExecute<T>(state);
    };

    try {
      const books = (
        await P4Book.objects.selectRelated("author").orderBy("id").fetch()
      ).array();
      assertEquals(queryCount, 1);
      assertEquals(books.length, 2);
      assertEquals(books[0].author.isLoaded(), true);
      assertEquals(books[0].author.get().name.get(), "Ada Lovelace");
      assertEquals(books[1].pk, orphanBook.pk);
      assertEquals(books[1].author.id, null);
      assertEquals(books[1].author.isLoaded(), false);

      // Nested selectRelated: review -> book -> author in ONE query
      queryCount = 0;
      const reviews = (
        await P4Review.objects.selectRelated("book__author").fetch()
      ).array();
      assertEquals(queryCount, 1);
      assertEquals(reviews[0].book.isLoaded(), true);
      assertEquals(reviews[0].book.get().title.get(), "Analytical Engine");
      assertEquals(reviews[0].book.get().author.isLoaded(), true);
      assertEquals(
        reviews[0].book.get().author.get().name.get(),
        "Ada Lovelace",
      );
    } finally {
      backend.execute = origExecute;
    }
  });
});

// ============================================================================
// 6. ManyToManyField Through Tables & Real prefetchRelated()
// ============================================================================

Deno.test("Phase 4a: ManyToManyField auto-created and explicit through tables", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);

    const t1 = await P4Tag.objects.create({ label: "sci-fi" });
    const t2 = await P4Tag.objects.create({ label: "classic" });
    const t3 = await P4Tag.objects.create({ label: "math" });
    const book = await P4Book.objects.create({ title: "Dune" });

    // add() is idempotent
    await book.tags.add(t1, t2);
    await book.tags.add(t1);
    assertEquals(await book.tags.count(), 2);
    assertEquals(await book.tags.exists(), true);

    const labels = (await book.tags.all()).map((t) => t.label.get()).sort();
    assertEquals(labels, ["classic", "sci-fi"]);

    // Reverse M2M access via relatedName
    const booksForTag1 = await t1.books.all();
    assertEquals(booksForTag1.length, 1);
    assertEquals(booksForTag1[0].title.get(), "Dune");

    // remove() and set() and clear()
    await book.tags.remove(t1);
    assertEquals(await book.tags.count(), 1);

    await book.tags.set([t2, t3]);
    assertEquals(
      (await book.tags.all()).map((t) => t.label.get()).sort(),
      ["classic", "math"],
    );

    await book.tags.clear();
    assertEquals(await book.tags.count(), 0);
    assertEquals(await book.tags.exists(), false);

    // Explicit through model
    await schema.createTable(P4Person);
    await schema.createTable(P4Group);
    await schema.createTable(P4Membership);

    const alice = await P4Person.objects.create({ name: "Alice" });
    const bob = await P4Person.objects.create({ name: "Bob" });
    const grp = await P4Group.objects.create({ name: "Core Team" });
    await P4Membership.objects.create({
      group: grp.pk,
      person: alice.pk,
      role: "lead",
    });
    await grp.members.add(bob);

    const memberNames = (await grp.members.all()).map((p) => p.name.get())
      .sort();
    assertEquals(memberNames, ["Alice", "Bob"]);
  });
});

Deno.test("Phase 4a: prefetchRelated() batches reverse FK, M2M, and nested relations", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);
    await schema.createTable(P4Review);

    const a1 = await P4Author.objects.create({ name: "Author 1" });
    const a2 = await P4Author.objects.create({ name: "Author 2" });
    const b1 = await P4Book.objects.create({ title: "Book 1", author: a1.pk });
    const b2 = await P4Book.objects.create({ title: "Book 2", author: a1.pk });
    await P4Review.objects.create({ rating: 5, book: b1.pk });
    await P4Review.objects.create({ rating: 4, book: b2.pk });

    const tagA = await P4Tag.objects.create({ label: "alpha" });
    const tagB = await P4Tag.objects.create({ label: "beta" });
    await b1.tags.add(tagA, tagB);

    let queryCount = 0;
    const origExecute = backend.execute.bind(backend);
    backend.execute = <T extends Model>(state: QueryState<T>) => {
      queryCount++;
      return origExecute<T>(state);
    };

    try {
      // Nested reverse FK prefetch: authors -> books -> reviews = 3 queries total
      const authors = (
        await P4Author.objects
          .prefetchRelated("books__reviews")
          .orderBy("id")
          .fetch()
      ).array();
      assertEquals(queryCount, 3);
      assertEquals(authors.length, 2);
      assertEquals(authors[0].books.isPrefetched(), true);
      assertEquals(authors[1].books.isPrefetched(), true);

      // Reading prefetched relations incurs ZERO extra DB queries
      const beforeReads = queryCount;
      const a1Books = (await authors[0].books.all().fetch()).array();
      assertEquals(a1Books.length, 2);
      assertEquals(await authors[0].books.count(), 2);
      assertEquals(await authors[1].books.count(), 0);
      assertEquals(await authors[1].books.exists(), false);
      assertEquals(a1Books[0].reviews.isPrefetched(), true);
      assertEquals(a1Books[0].reviews.array().length, 1);
      assertEquals(queryCount, beforeReads);

      // M2M prefetch
      queryCount = 0;
      const books = (
        await P4Book.objects.prefetchRelated("tags").orderBy("id").fetch()
      ).array();
      // 1 (books) + 1 (through table) + 1 (tags) = 3 queries
      assertEquals(queryCount, 3);
      const afterPrefetch = queryCount;
      const b1Tags = await books[0].tags.all();
      const b2Tags = await books[1].tags.all();
      assertEquals(b1Tags.length, 2);
      assertEquals(b2Tags.length, 0);
      assertEquals(queryCount, afterPrefetch);
    } finally {
      backend.execute = origExecute;
    }
  });
});

// ============================================================================
// 7. annotate() with GROUP BY, HAVING, ORDER BY + Hydration
// ============================================================================

Deno.test("Phase 4a: annotate() compiles GROUP BY + HAVING + ORDER BY and hydrates instances", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);

    const a1 = await P4Author.objects.create({ name: "Prolific" });
    const a2 = await P4Author.objects.create({ name: "Single" });
    await P4Author.objects.create({ name: "Unpublished" });

    await P4Book.objects.create({ title: "B1", pages: 100, author: a1.pk });
    await P4Book.objects.create({ title: "B2", pages: 300, author: a1.pk });
    await P4Book.objects.create({ title: "B3", pages: 200, author: a2.pk });

    const authors = (
      await P4Author.objects
        .annotate({
          bookCount: Count("books"),
          totalPages: Sum("books__pages"),
          avgPages: Avg("books__pages"),
        })
        .orderBy("-bookCount", "id")
        .fetch()
    ).array();

    assertEquals(authors.length, 3);
    assertEquals(authors[0].name.get(), "Prolific");
    assertEquals(authors[0].bookCount, 2);
    assertEquals(authors[0].totalPages, 400);
    assertEquals(authors[0].avgPages, 200);

    assertEquals(authors[1].name.get(), "Single");
    assertEquals(authors[1].bookCount, 1);
    assertEquals(authors[1].totalPages, 200);

    assertEquals(authors[2].name.get(), "Unpublished");
    assertEquals(authors[2].bookCount, 0);
    assertEquals(authors[2].totalPages, null);

    // Filter on annotation alias (HAVING)
    const activeAuthors = (
      await P4Author.objects
        .annotate({ bookCount: Count("books") })
        .filter({ bookCount__gte: 2 })
        .fetch()
    ).array();
    assertEquals(activeAuthors.length, 1);
    assertEquals(activeAuthors[0].name.get(), "Prolific");
  });
});

// ============================================================================
// 8. F() Expressions in filter() and update()
// ============================================================================

Deno.test("Phase 4a: F() expressions work in filter() and atomic SQL update()", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(P4Tag);
    await schema.createTable(P4Book);

    const b1 = await P4Book.objects.create({
      title: "High Margin",
      views: 10,
      price: 30,
      cost: 10,
    });
    const b2 = await P4Book.objects.create({
      title: "Low Margin",
      views: 5,
      price: 12,
      cost: 15,
    });

    // filter with field-to-field F()
    const profitable = (
      await P4Book.objects.filter({ price__gt: F("cost") }).fetch()
    ).array();
    assertEquals(profitable.length, 1);
    assertEquals(profitable[0].pk, b1.pk);

    // filter with arithmetic F()
    const tripleMargin = (
      await P4Book.objects.filter({ price__gte: F("cost").mul(3) }).fetch()
    ).array();
    assertEquals(tripleMargin.length, 1);
    assertEquals(tripleMargin[0].pk, b1.pk);

    // update() with arithmetic F() expression
    await P4Book.objects.all().update({ views: F("views").add(5) });
    await b1.refresh();
    await b2.refresh();
    assertEquals(b1.views.get(), 15);
    assertEquals(b2.views.get(), 10);

    await P4Book.objects.filter({ id: b1.pk }).update({
      price: F("cost").mul(2).add(4),
    });
    await b1.refresh();
    assertEquals(b1.price.get(), 24);
  });
});

// ============================================================================
// 9. Model Signals (preSave, postSave, preDelete, postDelete)
// ============================================================================

Deno.test("Phase 4a: preSave, postSave, preDelete, postDelete signals fire accurately", async () => {
  await withSQLite(async (backend) => {
    await backend.getSchemaEditor().createTable(P4Author);

    const events: Array<{ event: string; name: string; created?: boolean }> =
      [];

    preSave.connect(
      (_sender, payload) => {
        const inst = payload.instance as P4Author;
        // Mutating field in preSave persists to DB
        if (inst.name.get() === "raw") {
          inst.name.set("normalized");
        }
        events.push({
          event: "preSave",
          name: inst.name.get()!,
          created: payload.created,
        });
      },
      { sender: P4Author },
    );

    postSave.connect(
      (_sender, payload) => {
        const inst = payload.instance as P4Author;
        events.push({
          event: "postSave",
          name: inst.name.get()!,
          created: payload.created,
        });
      },
      { sender: P4Author },
    );

    preDelete.connect(
      (_sender, payload) => {
        const inst = payload.instance as P4Author;
        events.push({ event: "preDelete", name: inst.name.get()! });
      },
      { sender: P4Author },
    );

    postDelete.connect(
      (_sender, payload) => {
        const inst = payload.instance as P4Author;
        events.push({ event: "postDelete", name: inst.name.get()! });
      },
      { sender: P4Author },
    );

    const author = new P4Author();
    author.name.set("raw");
    await author.save();
    await author.refresh();
    assertEquals(author.name.get(), "normalized");

    author.name.set("updated");
    await author.save();

    await author.delete();

    assertEquals(events, [
      { event: "preSave", name: "normalized", created: true },
      { event: "postSave", name: "normalized", created: true },
      { event: "preSave", name: "updated", created: false },
      { event: "postSave", name: "updated", created: false },
      { event: "preDelete", name: "updated" },
      { event: "postDelete", name: "updated" },
    ]);
  });
});

// ============================================================================
// 10. clean() / cleanFields() / validateUnique() / fullClean()
// ============================================================================

Deno.test("Phase 4a: clean(), cleanFields(), validateUnique(), and fullClean()", async () => {
  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Event);
    await schema.createTable(P4UniquePair);

    // Invalid field + invalid cross-field clean() aggregated into one ValidationError
    const badEvent = new P4Event();
    badEvent.name.set("a".repeat(60)); // exceeds maxLength: 50
    badEvent.startHour.set(14);
    badEvent.endHour.set(10); // violates clean()

    let caught: ValidationError | null = null;
    try {
      await badEvent.fullClean();
    } catch (err) {
      if (err instanceof ValidationError) caught = err;
      else throw err;
    }
    assertExists(caught);
    assertExists(caught.errorDict.name);
    assertExists(caught.errorDict.endHour);

    // Valid event passes fullClean()
    const goodEvent = new P4Event();
    goodEvent.name.set("Launch");
    goodEvent.startHour.set(9);
    goodEvent.endHour.set(11);
    await goodEvent.fullClean();

    // validateUnique() checks field-level unique AND uniqueTogether
    const existing = await P4UniquePair.objects.create({
      tenant: "acme",
      slug: "about",
      code: "C1",
    });

    // Updating the same persisted instance does not collide with itself
    await existing.fullClean();

    // New duplicate violates both `code` (unique) and `uniqueTogether`
    const dup = new P4UniquePair();
    dup.tenant.set("acme");
    dup.slug.set("about");
    dup.code.set("C1");

    let dupErr: ValidationError | null = null;
    try {
      await dup.fullClean();
    } catch (err) {
      if (err instanceof ValidationError) dupErr = err;
      else throw err;
    }
    assertExists(dupErr);
    assertExists(dupErr.errorDict.code);
    assertExists(dupErr.errorDict.__all__);
  });
});

// ============================================================================
// 11. Migrations Engine: Cross-App Planning, Transactional Apply, Cleanup
// ============================================================================

Deno.test("Phase 4a: Cross-app migration dependency planning (forward & backward)", async () => {
  await withSQLite(async (backend) => {
    class Auth0001 extends Migration {
      name = "0001_initial";
      override dependencies = [];
      async forwards(_s: MigrationSchemaEditor): Promise<void> {}
    }
    class Auth0002 extends Migration {
      name = "0002_profile";
      override dependencies = ["0001_initial"];
      async forwards(_s: MigrationSchemaEditor): Promise<void> {}
    }
    class Posts0001 extends Migration {
      name = "0001_initial";
      override dependencies = [["auth", "0001_initial"] as [string, string]];
      async forwards(_s: MigrationSchemaEditor): Promise<void> {}
    }
    class Comments0001 extends Migration {
      name = "0001_initial";
      override dependencies = [["auth", "0002_profile"] as [string, string]];
      async forwards(_s: MigrationSchemaEditor): Promise<void> {}
    }
    class Billing0001 extends Migration {
      name = "0001_initial";
      override dependencies = [];
      async forwards(_s: MigrationSchemaEditor): Promise<void> {}
    }

    const loader = new MigrationLoader();
    loader.register(new Auth0001(), "auth");
    loader.register(new Auth0002(), "auth");
    loader.register(new Posts0001(), "posts");
    loader.register(new Comments0001(), "comments");
    loader.register(new Billing0001(), "billing");

    const executor = new MigrationExecutor(backend, loader);

    // Forward plan for "posts" MUST include unapplied cross-app dependency "auth.0001_initial"
    // and MUST NOT include unrelated "billing.0001_initial" or "auth.0002_profile"
    const postsPlan = await executor.plan({ appLabel: "posts" });
    assertEquals(
      postsPlan.toApply.map((m) => m.migration.getFullName()),
      ["auth.0001_initial", "posts.0001_initial"],
    );

    // Apply all migrations
    await executor.migrate({ verbosity: 0 });

    // Backward plan for auth -> 0001_initial MUST unapply comments.0001_initial
    // BEFORE auth.0002_profile, while keeping posts.0001_initial intact!
    const rollbackAuth2 = await executor.plan({
      appLabel: "auth",
      to: "0001_initial",
    });
    assertEquals(
      rollbackAuth2.toUnapply.map((m) => m.migration.getFullName()),
      ["comments.0001_initial", "auth.0002_profile"],
    );

    // Backward plan for auth -> zero MUST unapply posts, comments, auth.0002, auth.0001
    // (and NOT billing.0001_initial)
    const rollbackAuthZero = await executor.plan({
      appLabel: "auth",
      to: "zero",
    });
    const unapplyNames = rollbackAuthZero.toUnapply.map((m) =>
      m.migration.getFullName()
    );
    assertEquals(unapplyNames.includes("billing.0001_initial"), false);
    assertEquals(unapplyNames.includes("posts.0001_initial"), true);
    assertEquals(unapplyNames.includes("comments.0001_initial"), true);
    assertEquals(
      unapplyNames.indexOf("posts.0001_initial") <
        unapplyNames.indexOf("auth.0001_initial"),
      true,
    );
    assertEquals(
      unapplyNames.indexOf("comments.0001_initial") <
        unapplyNames.indexOf("auth.0002_profile"),
      true,
    );
  });
});

Deno.test("Phase 4a: transactional _applyMigration() rolls back DDL on mid-migration error", async () => {
  await withSQLite(async (backend) => {
    class TempTableModel extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 50 });
      static override meta = { dbTable: "p4_tx_mig_table" };
    }

    class FailingMigration extends Migration {
      name = "0001_failing";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(TempTableModel);
        throw new Error("mid-migration failure");
      }
    }

    const loader = new MigrationLoader();
    loader.register(new FailingMigration(), "txapp");

    const executor = new MigrationExecutor(backend, loader);
    const results = await executor.migrate({ verbosity: 0 });

    assertEquals(results.length, 1);
    assertEquals(results[0].success, false);
    // Table creation MUST have been rolled back atomically
    assertEquals(await backend.tableExists("p4_tx_mig_table"), false);
    // Migration MUST NOT be recorded as applied
    assertEquals(
      await executor.getRecorder().isApplied("txapp.0001_failing"),
      false,
    );
  });
});

Deno.test("Phase 4a: backend-agnostic cleanup() drops deprecated table & column on SQLite", async () => {
  await withSQLite(async (backend) => {
    class CleanupModel extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 50 });
      legacy = new CharField({ maxLength: 50, null: true });
      static override meta = { dbTable: "p4_cleanup_items" };
    }

    class Mig1 extends Migration {
      name = "0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(CleanupModel);
      }
    }

    class Mig2 extends Migration {
      name = "0002_deprecate_legacy";
      override dependencies = ["0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.deprecateField(CleanupModel, "legacy");
      }
    }

    const loader = new MigrationLoader();
    loader.register(new Mig1(), "clapp");
    loader.register(new Mig2(), "clapp");

    const executor = new MigrationExecutor(backend, loader);
    const res = await executor.migrate({ verbosity: 0 });
    assertEquals(res.every((r) => r.success), true);

    const schemaEditor = backend.getSchemaEditor();
    const depColName = "_deprecated_0002_legacy";
    assertEquals(
      await schemaEditor.columnExists("p4_cleanup_items", depColName),
      true,
    );

    // Run cleanup with minAgeDays: 0 (no PG-only CASCADE syntax errors on SQLite!)
    await executor.cleanup({ minAgeDays: 0, verbosity: 0 });

    assertEquals(
      await schemaEditor.columnExists("p4_cleanup_items", depColName),
      false,
    );
  });
});

Deno.test("Descending and mixed-direction indexes in ModelMeta.indexes and SQLiteSchemaEditor.createIndex", async () => {
  class DescEntry extends Model {
    id = new AutoField({ primaryKey: true });
    author = new ForeignKey<P4Author>(P4Author, {
      onDelete: OnDelete.CASCADE,
    });
    account = new CharField({ maxLength: 64 });
    documentDate = new CharField({ maxLength: 32, dbColumn: "document_date" });
    createdAt = new CharField({ maxLength: 32, dbColumn: "created_at" });

    static objects = new Manager(DescEntry);
    static override meta = {
      dbTable: "desc_entries",
      indexes: [
        { fields: ["-createdAt"] },
        { fields: ["account", "-documentDate"], name: "idx_desc_acct_doc" },
        { fields: ["-author"] },
      ],
    };
  }

  await withSQLite(async (backend) => {
    const schema = backend.getSchemaEditor();
    await schema.createTable(P4Author);
    await schema.createTable(DescEntry);

    const rows = await backend.executeRaw<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'desc_entries' AND sql IS NOT NULL`,
    );
    const byName = new Map(rows.map((r) => [r.name, r.sql]));

    assertStringIncludes(
      byName.get("idx_desc_entries_created_at_desc") ?? "",
      '("created_at" DESC)',
    );
    assertStringIncludes(
      byName.get("idx_desc_acct_doc") ?? "",
      '("account", "document_date" DESC)',
    );
    assertStringIncludes(
      byName.get("idx_desc_entries_author_id_desc") ?? "",
      '("author_id" DESC)',
    );

    // Verify SQLite actually recorded column sort directions in PRAGMA index_xinfo
    const xinfo = await backend.executeRaw<
      { name: string | null; desc: number; key: number }
    >(`PRAGMA index_xinfo("idx_desc_acct_doc")`);
    const keyCols = xinfo.filter((c) => c.key === 1);
    assertEquals(
      keyCols.map((c) => ({ name: c.name, desc: c.desc })),
      [
        { name: "account", desc: 0 },
        { name: "document_date", desc: 1 },
      ],
    );

    // Direct createIndex() with descending + partial WHERE clause
    await schema.createIndex(DescEntry, ["-document_date"], {
      where: `"account" <> ''`,
    });
    const directRows = await backend.executeRaw<{ name: string; sql: string }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_desc_entries_document_date_desc'`,
    );
    assertEquals(directRows.length, 1);
    assertStringIncludes(directRows[0].sql, '("document_date" DESC)');
    assertStringIncludes(directRows[0].sql, `WHERE "account" <> ''`);
  });
});
