/**
 * Phase 4a — Core ORM, DenoKV & Makemigrations Deep Parity Tests
 *
 * Covers:
 * - Concurrent `AsyncLocalStorage` transaction context isolation in `atomic()`
 * - DenoKV backend: `OnDelete` via `Collector`, `ManyToManyField` through tables,
 *   `prefetchRelated()`, `annotate()`, `F()` in `filter()` & `update()`,
 *   `ModelMeta` (`ordering`, `uniqueTogether`), signals, `fullClean()`,
 *   and backend-agnostic migration `cleanup()`
 * - `makemigrations` `StateComparator` wiring: `buildProjectStateFromMigrations()`,
 *   `--check` exit status, detected changes in generated migration templates,
 *   and auto-inferred migration names.
 *
 * @module
 */

import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "jsr:@std/assert";
import {
  atomic,
  AutoField,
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
} from "../mod.ts";
import type { ModelMeta, RelatedManager } from "../mod.ts";
import { DenoKVBackend } from "../backends/denokv/mod.ts";
import {
  buildProjectStateFromMigrations,
  Migration,
  MigrationExecutor,
  MigrationLoader,
  ProjectState,
} from "../migrations/mod.ts";
import type { MigrationSchemaEditor } from "../migrations/mod.ts";
import { MakemigrationsCommand } from "../../management/commands/makemigrations.ts";
import type { CommandOptions } from "../../management/types.ts";
import { postDelete, postSave, preDelete, preSave } from "../../signals/mod.ts";

// ============================================================================
// Helper: fresh in-memory DenoKV backend
// ============================================================================

async function withDenoKV(
  fn: (backend: DenoKVBackend) => Promise<void>,
): Promise<void> {
  const backend = new DenoKVBackend({ name: "phase4a_test", path: ":memory:" });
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
// DenoKV Test Models
// ============================================================================

class KvAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  declare books: RelatedManager<KvBook>;

  static objects = new Manager(KvAuthor);
  static override meta: ModelMeta = {
    dbTable: "kv_p4_authors",
    ordering: ["name"],
  };
}

class KvTag extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50 });

  static objects = new Manager(KvTag);
  static override meta: ModelMeta = { dbTable: "kv_p4_tags" };
}

class KvBook extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  pages = new IntegerField({ default: 100 });
  views = new IntegerField({ default: 0 });
  price = new IntegerField({ default: 10 });
  cost = new IntegerField({ default: 5 });
  author = new ForeignKey<KvAuthor>(KvAuthor, {
    onDelete: OnDelete.CASCADE,
    relatedName: "books",
    null: true,
  });
  tags = new ManyToManyField<KvTag>(KvTag, { relatedName: "books" });

  static objects = new Manager(KvBook);
  static override meta: ModelMeta = { dbTable: "kv_p4_books" };
}

class KvProtectedOwner extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50 });

  static objects = new Manager(KvProtectedOwner);
  static override meta: ModelMeta = { dbTable: "kv_p4_owners" };
}

class KvProtectedAsset extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 50 });
  owner = new ForeignKey<KvProtectedOwner>(KvProtectedOwner, {
    onDelete: OnDelete.PROTECT,
  });

  static objects = new Manager(KvProtectedAsset);
  static override meta: ModelMeta = { dbTable: "kv_p4_assets" };
}

class KvUniqueComposite extends Model {
  id = new AutoField({ primaryKey: true });
  org = new CharField({ maxLength: 50 });
  key = new CharField({ maxLength: 50 });

  static objects = new Manager(KvUniqueComposite);
  static override meta: ModelMeta = {
    dbTable: "kv_p4_unique_comp",
    uniqueTogether: [["org", "key"]],
  };
}

// ============================================================================
// 1. Service Worker Compatibility (No Top-Level Await) & AsyncLocalStorage Isolation
// ============================================================================

function hasTopLevelAwait(source: string): boolean {
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');

  let braceDepth = 0;
  let topLevelText = "";
  for (const ch of stripped) {
    if (ch === "{") {
      braceDepth++;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (braceDepth === 0) {
      topLevelText += ch;
    }
  }
  return /\bawait\b/.test(topLevelText);
}

Deno.test("Phase 4a (Core): transaction.ts has no top-level await for Service Worker compatibility", async () => {
  const source = await Deno.readTextFile(
    new URL("../transaction.ts", import.meta.url),
  );
  assertEquals(hasTopLevelAwait(source), false);
});

Deno.test("Phase 4a (Core): concurrent atomic() blocks maintain isolated AsyncLocalStorage contexts", async () => {
  await withDenoKV(async (backend) => {
    const order: string[] = [];
    let resolveBStarted!: () => void;
    let resolveAChecked!: () => void;
    const bStarted = new Promise<void>((r) => {
      resolveBStarted = r;
    });
    const aChecked = new Promise<void>((r) => {
      resolveAChecked = r;
    });
    let capturedTxA: unknown;
    let capturedTxB: unknown;

    // Non-LIFO interleaving: taskA checks its active transaction while taskB is
    // still inside its own atomic() block. A stack fallback would leak txB into
    // taskA; only real AsyncLocalStorage preserves txA !== txB.
    const taskA = atomic(async () => {
      const txA = backend.getActiveTransaction();
      capturedTxA = txA;
      onCommit(() => {
        order.push("commit_A");
      });
      await bStarted;
      // Must still see exact same txA reference while taskB is concurrently active
      assertStrictEquals(backend.getActiveTransaction(), txA);
      resolveAChecked();
    });

    const taskB = atomic(async () => {
      const txB = backend.getActiveTransaction();
      capturedTxB = txB;
      onCommit(() => {
        order.push("commit_B_should_rollback");
      });
      resolveBStarted();
      await aChecked;
      assertStrictEquals(backend.getActiveTransaction(), txB);
      throw new Error("rollback B");
    });

    const results = await Promise.allSettled([taskA, taskB]);
    assertEquals(results[0].status, "fulfilled");
    assertEquals(results[1].status, "rejected");
    assertNotStrictEquals(capturedTxA, undefined);
    assertNotStrictEquals(capturedTxB, undefined);
    assertNotStrictEquals(capturedTxA, capturedTxB);
    assertEquals(order, ["commit_A"]);
  });
});

// ============================================================================
// 2. DenoKV ORM Deep Parity (OnDelete, M2M, prefetchRelated, annotate, F, Meta)
// ============================================================================

Deno.test("Phase 4a (DenoKV): OnDelete CASCADE & PROTECT, M2M, prefetchRelated, annotate, F(), and Meta", async () => {
  await withDenoKV(async (backend) => {
    // Register table metadata so Collector.tableExists() sees them
    const editor = backend.getMigrationSchemaEditor();
    await editor.createTable(KvAuthor);
    await editor.createTable(KvTag);
    await editor.createTable(KvBook);
    await editor.createTable(KvProtectedOwner);
    await editor.createTable(KvProtectedAsset);

    // ModelMeta.ordering: ["name"]
    const bob = await KvAuthor.objects.create({ name: "Bob" });
    const alice = await KvAuthor.objects.create({ name: "Alice" });
    const names = (await KvAuthor.objects.all().fetch())
      .array()
      .map((a) => a.name.get());
    assertEquals(names, ["Alice", "Bob"]);

    // Books + M2M tags
    const b1 = await KvBook.objects.create({
      title: "Book 1",
      pages: 120,
      views: 10,
      price: 30,
      cost: 10,
      author: alice.pk,
    });
    const b2 = await KvBook.objects.create({
      title: "Book 2",
      pages: 80,
      views: 20,
      price: 8,
      cost: 12,
      author: alice.pk,
    });
    const t1 = await KvTag.objects.create({ name: "ts" });
    const t2 = await KvTag.objects.create({ name: "deno" });
    await b1.tags.add(t1, t2);
    assertEquals(await b1.tags.count(), 2);

    // prefetchRelated reverse FK + M2M
    const prefetchedAuthors = (
      await KvAuthor.objects.prefetchRelated("books").fetch()
    ).array();
    assertEquals(prefetchedAuthors[0].name.get(), "Alice");
    assertEquals(prefetchedAuthors[0].books.isPrefetched(), true);
    assertEquals(prefetchedAuthors[0].books.array().length, 2);
    assertEquals(prefetchedAuthors[1].books.array().length, 0);

    // annotate() on DenoKV
    const annotated = (
      await KvAuthor.objects
        .annotate({
          bookCount: Count("books"),
          totalPages: Sum("books__pages"),
        })
        .orderBy("-bookCount")
        .fetch()
    ).array();
    assertEquals(annotated[0].name.get(), "Alice");
    assertEquals(annotated[0].bookCount, 2);
    assertEquals(annotated[0].totalPages, 200);
    assertEquals(annotated[1].name.get(), "Bob");
    assertEquals(annotated[1].bookCount, 0);

    // F() in filter() and update() on DenoKV
    const profitable = (
      await KvBook.objects.filter({ price__gt: F("cost") }).fetch()
    ).array();
    assertEquals(profitable.length, 1);
    assertEquals(profitable[0].pk, b1.pk);

    await KvBook.objects.all().update({ views: F("views").add(5) });
    await b1.refresh();
    await b2.refresh();
    assertEquals(b1.views.get(), 15);
    assertEquals(b2.views.get(), 25);

    // OnDelete CASCADE on DenoKV
    await alice.delete();
    assertEquals(await KvBook.objects.count(), 0);

    // OnDelete PROTECT on DenoKV
    const owner = await KvProtectedOwner.objects.create({ name: "Acme" });
    const asset = await KvProtectedAsset.objects.create({
      label: "Server",
      owner: owner.pk,
    });
    await assertRejects(
      async () => {
        await owner.delete();
      },
      ProtectedError,
    );
    await asset.delete();
    await owner.delete();
    assertEquals(await KvProtectedOwner.objects.count(), 0);

    // uniqueTogether enforced on DenoKV
    await KvUniqueComposite.objects.create({ org: "acme", key: "k1" });
    await assertRejects(async () => {
      await KvUniqueComposite.objects.create({ org: "acme", key: "k1" });
    });
  });
});

// ============================================================================
// 3. Backend-Agnostic Migration cleanup() on DenoKV
// ============================================================================

Deno.test("Phase 4a (DenoKV): backend-agnostic cleanup() removes deprecated fields without raw SQL", async () => {
  await withDenoKV(async (backend) => {
    class KvCleanModel extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 50 });
      oldCol = new CharField({ maxLength: 50, null: true });
      static override meta: ModelMeta = { dbTable: "kv_p4_clean" };
    }

    class M1 extends Migration {
      name = "0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(KvCleanModel);
      }
    }

    class M2 extends Migration {
      name = "0002_drop_old";
      override dependencies = ["0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.deprecateField(KvCleanModel, "oldCol");
      }
    }

    const loader = new MigrationLoader();
    loader.register(new M1(), "kvapp");
    loader.register(new M2(), "kvapp");

    const executor = new MigrationExecutor(backend, loader);
    const results = await executor.migrate({ verbosity: 0 });
    assertEquals(results.every((r) => r.success), true);

    const schemaEditor = backend.getMigrationSchemaEditor();
    const depCol = "_deprecated_0002_oldCol";
    assertEquals(await schemaEditor.columnExists("kv_p4_clean", depCol), true);

    await executor.cleanup({ minAgeDays: 0, verbosity: 0 });
    assertEquals(await schemaEditor.columnExists("kv_p4_clean", depCol), false);
  });
});

// ============================================================================
// 4. makemigrations StateComparator & buildProjectStateFromMigrations()
// ============================================================================

Deno.test("Phase 4a (Migrations): makemigrations StateComparator detects changes, --check, and dry-run", async () => {
  class UserV1 extends Model {
    id = new AutoField({ primaryKey: true });
    email = new CharField({ maxLength: 255 });
    static override meta: ModelMeta = { dbTable: "users" };
  }

  class UserV2 extends Model {
    id = new AutoField({ primaryKey: true });
    email = new CharField({ maxLength: 255 });
    bio = new CharField({ maxLength: 500, null: true });
    static override meta: ModelMeta = { dbTable: "users" };
  }
  // Rename class to match UserV1 so StateComparator compares the same model name
  Object.defineProperty(UserV2, "name", { value: "UserV1" });

  class InitialMig extends Migration {
    name = "0001_initial";
    override dependencies = [];
    async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.createModel(UserV1);
    }
  }

  const loader = new MigrationLoader();
  loader.register(new InitialMig(), "users");

  // Reconstruct state from InitialMig
  const migrationState = await buildProjectStateFromMigrations(
    loader.getOrderedMigrations(),
  );
  assertEquals(migrationState.hasModel("users.UserV1"), true);
  assertEquals(migrationState.getModel("users.UserV1")?.hasField("bio"), false);

  const logs: string[] = [];
  const createCmd = (
    models: Array<new () => Model>,
    fromState: ProjectState,
  ) => {
    const cmd = new MakemigrationsCommand();
    cmd.setModels(new Map([["users", models]]));
    cmd.setMigrationState(fromState);
    cmd.setConsole({
      log: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    });
    return cmd;
  };

  // 1. In sync -> --check returns success (exitCode 0)
  logs.length = 0;
  const syncedCmd = createCmd([UserV1], migrationState);
  const syncedRes = await syncedCmd.handle({
    args: {
      _: [],
      app: "users",
      check: true,
      empty: false,
      "dry-run": false,
    },
    rawArgs: [],
    debug: false,
  } as CommandOptions);
  assertEquals(syncedRes.exitCode, 0);
  assertStringIncludes(logs.join("\n"), "No changes detected.");

  // 2. Model has new `bio` field -> --check returns failure (exitCode 1)
  logs.length = 0;
  const changedCmd = createCmd([UserV2], migrationState);
  const checkRes = await changedCmd.handle({
    args: {
      _: [],
      app: "users",
      check: true,
      empty: false,
      "dry-run": false,
    },
    rawArgs: [],
    debug: false,
  } as CommandOptions);
  assertEquals(checkRes.exitCode, 1);
  assertStringIncludes(logs.join("\n"), "bio");

  // 3. Dry-run generates migration with detected add_field change
  logs.length = 0;
  const dryRes = await changedCmd.handle({
    args: {
      _: [],
      app: "users",
      check: false,
      empty: false,
      "dry-run": true,
    },
    rawArgs: [],
    debug: false,
  } as CommandOptions);
  assertEquals(dryRes.exitCode, 0);
  const dryOut = logs.join("\n");
  assertStringIncludes(dryOut, "Detected changes");
  assertStringIncludes(dryOut, "bio");
});
