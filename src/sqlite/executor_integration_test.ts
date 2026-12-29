/**
 * Integration tests for MigrationExecutor — rollback scenarios
 *
 * These tests exercise the full migration lifecycle against real in-memory
 * backends (DenoKV and SQLite). They verify that:
 *
 * 1. `forwards()` applies schema changes to the actual store/database
 * 2. `backwards()` (auto-generated from the forwards log) reverses them
 * 3. `forwards()` can be re-applied after rollback (idempotency)
 *
 * Scenarios tested:
 * - `createModel` → `deprecateModel` (auto-reverse)
 * - `addField`    → `deprecateField` (auto-reverse)
 * - `alterField`  → restore previous field (auto-reverse)
 * - Explicit `backwards()` override
 * - Re-apply after rollback (forward → backward → forward)
 * - DataMigration in --test mode: no double-apply (fix #378)
 * - Global registry swap for --test mode data migrations (fix #380)
 *
 * @module
 */

import { assertEquals, assertExists, assertRejects } from "jsr:@std/assert@1";
import { DenoKVBackend } from "@alexi/core/db/backends/denokv";
import { SQLiteBackend } from "./mod.ts";
import {
  DataMigration,
  Migration,
  MigrationExecutor,
  MigrationLoader,
  type MigrationSchemaEditor,
} from "@alexi/core/db/migrations";
import {
  AutoField,
  CharField,
  ForeignKey,
  Manager,
  Model,
  OnDelete,
} from "@alexi/core/db";
import { FileField, ImageField } from "@alexi/core/db/fields";
import {
  getBackendByName,
  getBackendNames,
  registerBackend,
} from "@alexi/core/db/setup";

// ============================================================================
// Snapshot models (frozen at migration time)
// ============================================================================

class ArticleModel extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });

  static objects = new Manager(ArticleModel);
  static override meta = { dbTable: "articles" };
}

class ArticleModelV2 extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 200, blank: true });

  static objects = new Manager(ArticleModelV2);
  static override meta = { dbTable: "articles" };
}

class ArticleModelV3 extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 500 }); // altered maxLength
  slug = new CharField({ maxLength: 200, blank: true });

  static objects = new Manager(ArticleModelV3);
  static override meta = { dbTable: "articles" };
}

// ============================================================================
// Migration definitions
// ============================================================================

/** 0001 — create the articles table */
class Migration0001CreateArticles extends Migration {
  name = "myapp.0001_create_articles";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ArticleModel);
  }
  // backwards() intentionally omitted — auto-generated
}

/** 0002 — add slug field */
class Migration0002AddSlug extends Migration {
  name = "myapp.0002_add_slug";
  override dependencies = ["myapp.0001_create_articles"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.addField(
      ArticleModel,
      "slug",
      new CharField({ maxLength: 200, blank: true }),
    );
  }
  // backwards() auto-generated
}

/** 0003 — alter title maxLength */
class Migration0003AlterTitle extends Migration {
  name = "myapp.0003_alter_title";
  override dependencies = ["myapp.0002_add_slug"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.alterField(
      ArticleModelV3,
      "title",
      new CharField({ maxLength: 500 }),
    );
  }
  // backwards() auto-generated
}

/** 0001_explicit — same createModel but with an explicit backwards() */
class Migration0001Explicit extends Migration {
  name = "myapp.0001_explicit";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ArticleModel);
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.deprecateModel(ArticleModel);
  }
}

// ============================================================================
// Helpers
// ============================================================================

function buildLoader(...migrations: Migration[]): MigrationLoader {
  const loader = new MigrationLoader();
  for (const m of migrations) {
    loader.register(m, "myapp");
  }
  return loader;
}

/** Silence executor console output during tests. */
function silentExecutor(
  executor: MigrationExecutor,
): MigrationExecutor {
  // verbosity: 0 suppresses logs inside executor methods
  return executor;
}

// ============================================================================
// DenoKV Integration Tests
// ============================================================================

Deno.test({
  name: "DenoKV: forwards() creates table metadata, backwards() deprecates it",
  async fn() {
    const backend = new DenoKVBackend({ name: "test", path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001CreateArticles());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // --- forwards ---
      const fwdResults = await executor.migrate({ verbosity: 0 });
      assertEquals(fwdResults.length, 1);
      assertEquals(fwdResults[0].success, true, fwdResults[0].error);
      assertEquals(fwdResults[0].direction, "forward");

      // Table metadata must exist after forwards()
      const backendEditor = backend.getMigrationSchemaEditor();
      assertEquals(
        await backendEditor.tableExists("articles"),
        true,
        "Table 'articles' should exist after forwards()",
      );

      // --- backwards (auto-reversed) ---
      const bwdResults = await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(bwdResults.length, 1);
      assertEquals(bwdResults[0].success, true, bwdResults[0].error);
      assertEquals(bwdResults[0].direction, "backward");

      // After auto-reversal, original table name must be gone and a
      // deprecated name must have appeared
      assertEquals(
        await backendEditor.tableExists("articles"),
        false,
        "Original table 'articles' should be gone after backwards()",
      );

      // The deprecated name follows the pattern _deprecated_<migname>_articles
      const kv = (backend as unknown as { _kv: Deno.Kv })._kv!;
      let foundDeprecated = false;
      for await (
        const entry of kv.list({ prefix: ["_schema", "tables"] })
      ) {
        const tableName = String(entry.key[2]);
        if (
          tableName.startsWith("_deprecated_") &&
          tableName.endsWith("_articles")
        ) {
          foundDeprecated = true;
        }
      }
      assertEquals(
        foundDeprecated,
        true,
        "A deprecated table key should exist after backwards()",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name: "DenoKV: addField forwards() → backwards() deprecates the column",
  async fn() {
    const backend = new DenoKVBackend({ name: "test", path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Migration0001CreateArticles(),
      new Migration0002AddSlug(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));
    const backendEditor = backend.getMigrationSchemaEditor();

    try {
      // Apply both migrations
      await executor.migrate({ verbosity: 0 });

      // slug column metadata should exist
      const kv = (backend as unknown as { _kv: Deno.Kv })._kv!;
      const slugMeta = await kv.get(["_schema", "columns", "articles", "slug"]);
      assertExists(
        slugMeta.value,
        "slug column metadata should exist after addField",
      );

      // Roll back only 0002 (back to state after 0001)
      await executor.migrate({
        to: "myapp.0001_create_articles",
        verbosity: 0,
      });

      // Original slug column name should be gone
      const slugMetaAfter = await kv.get([
        "_schema",
        "columns",
        "articles",
        "slug",
      ]);
      assertEquals(
        slugMetaAfter.value,
        null,
        "slug column should be deprecated (renamed) after backwards()",
      );

      // articles table itself must still exist (only the field is deprecated)
      assertEquals(
        await backendEditor.tableExists("articles"),
        true,
        "Table 'articles' should still exist after rolling back addField",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name: "DenoKV: forward → backward → forward (re-apply) works",
  async fn() {
    const backend = new DenoKVBackend({ name: "test", path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001CreateArticles());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));
    const backendEditor = backend.getMigrationSchemaEditor();

    try {
      // forward
      await executor.migrate({ verbosity: 0 });
      assertEquals(await backendEditor.tableExists("articles"), true);

      // backward
      await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(await backendEditor.tableExists("articles"), false);

      // forward again — must succeed without errors
      const secondFwd = await executor.migrate({ verbosity: 0 });
      assertEquals(secondFwd.length, 1);
      assertEquals(secondFwd[0].success, true, secondFwd[0].error);
      assertEquals(await backendEditor.tableExists("articles"), true);
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name: "DenoKV: explicit backwards() is used when defined",
  async fn() {
    const backend = new DenoKVBackend({ name: "test", path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001Explicit());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));
    const backendEditor = backend.getMigrationSchemaEditor();

    try {
      await executor.migrate({ verbosity: 0 });
      assertEquals(await backendEditor.tableExists("articles"), true);

      const bwdResults = await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(bwdResults[0].success, true, bwdResults[0].error);
      assertEquals(await backendEditor.tableExists("articles"), false);
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// SQLite Integration Tests
// ============================================================================

Deno.test({
  name:
    "SQLite: forwards() creates table, backwards() renames it to _deprecated_*",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001CreateArticles());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // forwards
      const fwdResults = await executor.migrate({ verbosity: 0 });
      assertEquals(fwdResults.length, 1);
      assertEquals(fwdResults[0].success, true, fwdResults[0].error);

      assertEquals(
        await backend.tableExists("articles"),
        true,
        "Table 'articles' should exist after forwards()",
      );

      // backwards (auto-reversed)
      const bwdResults = await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(bwdResults.length, 1);
      assertEquals(bwdResults[0].success, true, bwdResults[0].error);

      assertEquals(
        await backend.tableExists("articles"),
        false,
        "Original table 'articles' should be gone after backwards()",
      );

      // A deprecated table should exist in sqlite_master
      const backendEditor = backend.getMigrationSchemaEditor();
      const deprecatedExists = await (async () => {
        // Query sqlite_master for any table starting with _deprecated_ and ending with articles
        const db = (backend as unknown as {
          db: {
            prepare: (sql: string) => { all: () => Array<{ name: string }> };
          };
        }).db;
        const rows = db.prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '_deprecated_%_articles'`,
        ).all();
        return rows.length > 0;
      })();

      assertEquals(
        deprecatedExists,
        true,
        "A deprecated table should exist in SQLite after backwards()",
      );

      assertExists(backendEditor); // editor was created without error
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite: addField forwards() adds column, backwards() renames it to _deprecated_*",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Migration0001CreateArticles(),
      new Migration0002AddSlug(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // Apply both
      await executor.migrate({ verbosity: 0 });

      // Verify slug column exists
      const db = (backend as unknown as {
        db: {
          prepare: (
            sql: string,
          ) => { all: (t?: string) => Array<{ name: string }> };
        };
      }).db;
      const colsBefore: Array<{ name: string }> = db.prepare(
        `PRAGMA table_info(articles)`,
      ).all();
      const hasSlugBefore = colsBefore.some((c) => c.name === "slug");
      assertEquals(
        hasSlugBefore,
        true,
        "slug column should exist after addField",
      );

      // Roll back 0002 only
      await executor.migrate({
        to: "myapp.0001_create_articles",
        verbosity: 0,
      });

      const colsAfter: Array<{ name: string }> = db.prepare(
        `PRAGMA table_info(articles)`,
      ).all();
      const hasSlugAfter = colsAfter.some((c) => c.name === "slug");
      assertEquals(
        hasSlugAfter,
        false,
        "slug column should be deprecated (renamed) after rolling back addField",
      );

      // A deprecated column should exist
      const hasDeprecatedSlug = colsAfter.some((c) =>
        c.name.startsWith("_deprecated_") && c.name.endsWith("_slug")
      );
      assertEquals(
        hasDeprecatedSlug,
        true,
        "A _deprecated_*_slug column should exist after backwards()",
      );

      // articles table still present
      assertEquals(
        await backend.tableExists("articles"),
        true,
        "Table 'articles' should still exist",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name: "SQLite: forward → backward → forward (re-apply) works",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001CreateArticles());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // forward
      await executor.migrate({ verbosity: 0 });
      assertEquals(await backend.tableExists("articles"), true);

      // backward
      await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(await backend.tableExists("articles"), false);

      // forward again
      const secondFwd = await executor.migrate({ verbosity: 0 });
      assertEquals(secondFwd.length, 1);
      assertEquals(secondFwd[0].success, true, secondFwd[0].error);
      assertEquals(await backend.tableExists("articles"), true);
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite: alterField forwards() → backwards() restores previous column definition",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Migration0001CreateArticles(),
      new Migration0002AddSlug(),
      new Migration0003AlterTitle(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // Apply all three migrations
      await executor.migrate({ verbosity: 0 });

      const db = (backend as unknown as {
        db: {
          prepare: (
            sql: string,
          ) => { all: () => Array<{ name: string; type: string }> };
        };
      }).db;

      // After 0003, the original title column is renamed to _deprecated_*
      // and a new title is present. In SQLite, CharField always maps to TEXT
      // regardless of maxLength — the type affinity does not encode it.
      const colsAfterAlter: Array<{ name: string; type: string }> = db.prepare(
        `PRAGMA table_info(articles)`,
      ).all();
      const titleColAfterAlter = colsAfterAlter.find((c) => c.name === "title");
      assertExists(
        titleColAfterAlter,
        "title column must exist after alterField",
      );
      // The deprecated column (original) should exist under the _deprecated_ name
      const hasDeprecatedTitleAfterAlter = colsAfterAlter.some((c) =>
        c.name.startsWith("_deprecated_") && c.name.endsWith("_title")
      );
      assertEquals(
        hasDeprecatedTitleAfterAlter,
        true,
        "Original title should be deprecated after alterField",
      );

      // Roll back 0003 only
      await executor.migrate({
        to: "myapp.0002_add_slug",
        verbosity: 0,
      });

      const colsAfterRollback: Array<{ name: string; type: string }> = db
        .prepare(
          `PRAGMA table_info(articles)`,
        ).all();

      // The "new" title column from alterField should be deprecated
      const hasDeprecatedTitle = colsAfterRollback.some((c) =>
        c.name.startsWith("_deprecated_") && c.name.endsWith("_title")
      );
      assertEquals(
        hasDeprecatedTitle,
        true,
        "The altered title column should be deprecated after backwards()",
      );

      // The restored title column (original) should be present.
      // In SQLite, CharField always maps to TEXT regardless of maxLength.
      const restoredTitle = colsAfterRollback.find((c) => c.name === "title");
      assertExists(
        restoredTitle,
        "title column must be restored after rollback",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name: "SQLite: explicit backwards() is used when defined",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Migration0001Explicit());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      await executor.migrate({ verbosity: 0 });
      assertEquals(await backend.tableExists("articles"), true);

      const bwdResults = await executor.migrate({ to: "zero", verbosity: 0 });
      assertEquals(bwdResults[0].success, true, bwdResults[0].error);
      assertEquals(await backend.tableExists("articles"), false);
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// Fix #378 — DataMigration in --test mode must not be double-applied
// ============================================================================

// Counter to detect double-application
let forwardsCallCount = 0;

class MigrationSchema extends Migration {
  name = "myapp.0001_create_articles_for_data";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ArticleModel);
  }
}

class MigrationDataNonReversible extends DataMigration {
  readonly name = "myapp.0002_data_nonreversible";
  override dependencies = ["myapp.0001_create_articles_for_data"];

  override async forwards(_schema: MigrationSchemaEditor): Promise<void> {
    forwardsCallCount += 1;
  }
  // No backwards() — non-reversible DataMigration
}

Deno.test({
  name:
    "fix #378 — non-reversible DataMigration is not double-applied in --test mode",
  async fn() {
    forwardsCallCount = 0;

    const backend = new DenoKVBackend({ name: "test378", path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new MigrationSchema(),
      new MigrationDataNonReversible(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      const results = await executor.migrate({ verbosity: 0, testMode: true });

      // All results must succeed
      for (const r of results) {
        assertEquals(r.success, true, `Unexpected failure: ${r.error}`);
      }

      // forwards() of the DataMigration must have been called exactly once
      assertEquals(
        forwardsCallCount,
        1,
        "DataMigration.forwards() must be called exactly once, not double-applied",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// Fix #382 — autoReverse() must use column name "field_id" for FK/OneToOne
// ============================================================================

class CategoryModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(CategoryModel);
  static override meta = { dbTable: "categories" };
}

class ServiceModel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 200 });

  static objects = new Manager(ServiceModel);
  static override meta = { dbTable: "services" };
}

/** 0001 — create categories and services tables */
class Migration382Base extends Migration {
  name = "myapp382.0001_base";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(CategoryModel);
    await schema.createModel(ServiceModel);
  }
}

/** 0002 — add ForeignKey field "category" to services (column: category_id) */
class Migration382AddFK extends Migration {
  name = "myapp382.0002_add_fk";
  override dependencies = ["myapp382.0001_base"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.addField(
      ServiceModel,
      "category",
      new ForeignKey<CategoryModel>("CategoryModel", {
        onDelete: OnDelete.SET_NULL,
        null: true,
        blank: true,
      }),
    );
  }
  // backwards() intentionally omitted — auto-generated via autoReverse()
}

Deno.test({
  name:
    "fix #382 — autoReverse() correctly uses category_id column for ForeignKey addField",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = new MigrationLoader();
    loader.register(new Migration382Base(), "myapp382");
    loader.register(new Migration382AddFK(), "myapp382");

    const executor = new MigrationExecutor(backend, loader);

    try {
      // Apply forwards: creates tables + adds category_id column
      const fwdResults = await executor.migrate({ verbosity: 0 });
      for (const r of fwdResults) {
        assertEquals(r.success, true, `forwards failed: ${r.error}`);
      }

      // Verify category_id column exists
      const db = (backend as unknown as {
        _db: {
          prepare: (s: string) => { all: () => Array<{ name: string }> };
        };
      })._db;
      const colsAfterFwd: Array<{ name: string }> = db
        .prepare(`PRAGMA table_info(services)`)
        .all();
      const hasCategoryId = colsAfterFwd.some((c) => c.name === "category_id");
      assertEquals(
        hasCategoryId,
        true,
        "category_id column must exist after forwards()",
      );

      // Roll back only migration 0002: auto-reverse must deprecate category_id
      // (not "category") — that is the exact bug in #382.
      const bwdResults = await executor.migrate({
        to: "myapp382.0001_base",
        verbosity: 0,
      });
      for (const r of bwdResults) {
        assertEquals(
          r.success,
          true,
          `backwards failed (fix #382 — wrong column name?): ${r.error}`,
        );
      }

      // The services table still exists (only 0002 was rolled back).
      // Verify that category_id was deprecated (renamed) rather than failing.
      const colsAfterBwd: Array<{ name: string }> = db
        .prepare(`PRAGMA table_info(services)`)
        .all();

      // The original category_id column must be gone (renamed to _deprecated_*)
      const hasCategoryIdAfterBwd = colsAfterBwd.some(
        (c) => c.name === "category_id",
      );
      assertEquals(
        hasCategoryIdAfterBwd,
        false,
        "category_id column must be renamed (deprecated) after backwards()",
      );

      // A deprecated column with the _id suffix must be present
      const hasDeprecatedCategoryId = colsAfterBwd.some(
        (c) =>
          c.name.startsWith("_deprecated_") &&
          c.name.endsWith("_category_id"),
      );
      assertEquals(
        hasDeprecatedCategoryId,
        true,
        "deprecated category_id column must exist after backwards()",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

// Tracks which backend instance the ORM resolved when the data migration ran
let resolvedBackendDuringTest: unknown = null;

class MigrationSchemaForRegistry extends Migration {
  name = "myapp.0001_create_for_registry";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ArticleModel);
  }
}

class MigrationDataRegistry extends DataMigration {
  readonly name = "myapp.0002_data_registry";
  override dependencies = ["myapp.0001_create_for_registry"];

  override async forwards(_schema: MigrationSchemaEditor): Promise<void> {
    // Capture whichever backend "default" resolves to at migration time
    resolvedBackendDuringTest = getBackendByName("default") ?? null;
  }
}

Deno.test({
  name:
    "fix #380 — global registry points to testCopy during --test data migration",
  async fn() {
    resolvedBackendDuringTest = null;

    const originalBackend = new DenoKVBackend({
      name: "original380",
      path: ":memory:",
    });
    await originalBackend.connect();

    // Register original backend under "default" so the data migration can
    // look it up via getBackendByName("default")
    registerBackend("default", originalBackend);

    // Simulate what MigrateCommand does: create a testCopy and swap the registry
    const testCopy = await originalBackend.copyForTest();

    const savedBackends: Array<[string, ReturnType<typeof getBackendByName>]> =
      getBackendNames().map((name) => [name, getBackendByName(name)]);
    for (const [name] of savedBackends) {
      registerBackend(name, testCopy);
    }

    const loader = buildLoader(
      new MigrationSchemaForRegistry(),
      new MigrationDataRegistry(),
    );
    const executor = silentExecutor(new MigrationExecutor(testCopy, loader));

    try {
      const results = await executor.migrate({ verbosity: 0 });

      for (const r of results) {
        assertEquals(r.success, true, `Unexpected failure: ${r.error}`);
      }

      // The data migration must have resolved "default" to the test copy, not
      // the original backend.
      assertEquals(
        resolvedBackendDuringTest,
        testCopy,
        "Data migration must see the testCopy as 'default', not the original backend",
      );
    } finally {
      // Restore original backends
      for (const [name, original] of savedBackends) {
        if (original) {
          registerBackend(name, original);
        }
      }
      await testCopy.destroyTestCopy();
      await originalBackend.disconnect();
    }
  },
});

// ============================================================================
// fix #384 — SQLite FIELD_TYPE_MAP missing ImageField and FileField
// ============================================================================

/** Snapshot model with ImageField and FileField for fix #384 */
class UserProfileModel384 extends Model {
  id = new AutoField({ primaryKey: true });
  username = new CharField({ maxLength: 150 });
  avatar = new ImageField({ uploadTo: "avatars/", null: true, blank: true });
  resume = new FileField({ uploadTo: "resumes/", null: true, blank: true });

  static objects = new Manager(UserProfileModel384);
  static override meta = { dbTable: "user_profiles_384" };
}

/** 0001 — create user_profiles_384 table with ImageField and FileField */
class Migration384Create extends Migration {
  name = "myapp384.0001_create";
  override dependencies = [];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserProfileModel384);
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.deprecateModel(UserProfileModel384);
  }
}

Deno.test({
  name:
    "fix #384 — SQLite createTable includes ImageField and FileField columns",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = new MigrationLoader();
    loader.register(new Migration384Create(), "myapp384");

    const executor = new MigrationExecutor(backend, loader);

    try {
      // Apply forwards: CREATE TABLE must include avatar and resume columns
      const fwdResults = await executor.migrate({ verbosity: 0 });
      for (const r of fwdResults) {
        assertEquals(r.success, true, `forwards failed: ${r.error}`);
      }

      // Inspect the created table columns
      const db = (backend as unknown as {
        _db: {
          prepare: (s: string) => { all: () => Array<{ name: string }> };
        };
      })._db;
      const cols: Array<{ name: string }> = db
        .prepare(`PRAGMA table_info(user_profiles_384)`)
        .all();
      const colNames = cols.map((c) => c.name);

      assertEquals(
        colNames.includes("avatar"),
        true,
        "avatar (ImageField) column must exist in the table",
      );
      assertEquals(
        colNames.includes("resume"),
        true,
        "resume (FileField) column must exist in the table",
      );

      // Verify the columns have TEXT affinity (file fields store paths/URLs)
      const avatarCol = cols.find((c) => c.name === "avatar") as
        | { name: string; type: string }
        | undefined;
      const resumeCol = cols.find((c) => c.name === "resume") as
        | { name: string; type: string }
        | undefined;
      assertEquals(avatarCol?.type, "TEXT", "ImageField column must be TEXT");
      assertEquals(resumeCol?.type, "TEXT", "FileField column must be TEXT");
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// fix #455 — deprecateField with explicit field arg resolves FK column name
// ============================================================================

class ProviderModel455 extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(ProviderModel455);
  static override meta = { dbTable: "providers_455" };
}

class TicketModel455 extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  provider = new ForeignKey<ProviderModel455>("ProviderModel455", {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(TicketModel455);
  static override meta = { dbTable: "tickets_455" };
}

class Migration455Base extends Migration {
  name = "myapp455.0001_base";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ProviderModel455);
    await schema.createModel(TicketModel455);
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.dropModel(TicketModel455);
    await schema.dropModel(ProviderModel455);
  }
}

/** Explicitly deprecates the FK field using the field instance */
class Migration455DeprecateFk extends Migration {
  name = "myapp455.0002_deprecate_provider";
  override dependencies = ["myapp455.0001_base"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.deprecateField(
      TicketModel455,
      "provider",
      new ForeignKey<ProviderModel455>("ProviderModel455", {
        onDelete: OnDelete.CASCADE,
      }),
    );
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.restoreField(TicketModel455, "provider_id");
  }
}

Deno.test({
  name:
    "fix #455 — deprecateField with FK field arg renames provider_id, not provider",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = new MigrationLoader();
    loader.register(new Migration455Base(), "myapp455");
    loader.register(new Migration455DeprecateFk(), "myapp455");

    const executor = new MigrationExecutor(backend, loader);

    const db = (backend as unknown as {
      _db: {
        prepare: (s: string) => { all: () => Array<{ name: string }> };
      };
    })._db;

    try {
      // Apply forwards: create tables + deprecate provider_id
      const fwdResults = await executor.migrate({ verbosity: 0 });
      for (const r of fwdResults) {
        assertEquals(r.success, true, `forwards failed: ${r.error}`);
      }

      // After forwards, provider_id must be renamed to _deprecated_*_provider_id
      const colsAfterFwd: Array<{ name: string }> = db
        .prepare(`PRAGMA table_info(tickets_455)`)
        .all();

      const hasProviderIdAfterFwd = colsAfterFwd.some(
        (c) => c.name === "provider_id",
      );
      assertEquals(
        hasProviderIdAfterFwd,
        false,
        "provider_id must be renamed after deprecateField forwards()",
      );

      const hasDeprecatedProviderId = colsAfterFwd.some(
        (c) =>
          c.name.startsWith("_deprecated_") &&
          c.name.endsWith("_provider_id"),
      );
      assertEquals(
        hasDeprecatedProviderId,
        true,
        "deprecated provider_id column must exist (fix #455: column was 'provider', not 'provider_id')",
      );

      // Roll back migration 0002
      const bwdResults = await executor.migrate({
        to: "myapp455.0001_base",
        verbosity: 0,
      });
      for (const r of bwdResults) {
        assertEquals(
          r.success,
          true,
          `backwards failed: ${r.error}`,
        );
      }

      // After backwards, provider_id must be restored
      const colsAfterBwd: Array<{ name: string }> = db
        .prepare(`PRAGMA table_info(tickets_455)`)
        .all();
      const hasProviderIdAfterBwd = colsAfterBwd.some(
        (c) => c.name === "provider_id",
      );
      assertEquals(
        hasProviderIdAfterBwd,
        true,
        "provider_id must be restored after backwards()",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// fix #456 — dropModel permanently drops the table
// ============================================================================

class ThreadModel456 extends Model {
  id = new AutoField({ primaryKey: true });
  body = new CharField({ maxLength: 1000 });

  static objects = new Manager(ThreadModel456);
  static override meta = { dbTable: "threads_456" };
}

class Migration456Create extends Migration {
  name = "myapp456.0001_create_threads";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(ThreadModel456);
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.dropModel(ThreadModel456);
  }
}

Deno.test({
  name: "fix #456 — dropModel permanently drops the table (not rename)",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = new MigrationLoader();
    loader.register(new Migration456Create(), "myapp456");

    const executor = new MigrationExecutor(backend, loader);

    const db = (backend as unknown as {
      _db: {
        prepare: (s: string) => {
          all: () => Array<{ name: string }>;
          get: () => { count: number } | undefined;
        };
      };
    })._db;

    try {
      // Apply forwards: create threads_456 table
      const fwdResults = await executor.migrate({ verbosity: 0 });
      for (const r of fwdResults) {
        assertEquals(r.success, true, `forwards failed: ${r.error}`);
      }

      // Verify the table exists
      const tableExistsAfterFwd = db
        .prepare(
          `SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='threads_456'`,
        )
        .get();
      assertEquals(
        tableExistsAfterFwd?.count,
        1,
        "threads_456 must exist after forwards()",
      );

      // Roll back: backwards() calls dropModel → should permanently delete
      const bwdResults = await executor.migrate({
        to: "zero",
        verbosity: 0,
      });
      for (const r of bwdResults) {
        assertEquals(
          r.success,
          true,
          `backwards failed: ${r.error}`,
        );
      }

      // Table must be gone entirely (not renamed to _deprecated_*)
      const tableExistsAfterBwd = db
        .prepare(
          `SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='threads_456'`,
        )
        .get();
      assertEquals(
        tableExistsAfterBwd?.count,
        0,
        "threads_456 must be permanently dropped after backwards() dropModel()",
      );

      // Also confirm no _deprecated_* table was created
      const deprecatedExists = db
        .prepare(
          `SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name LIKE '_deprecated_%threads_456'`,
        )
        .get();
      assertEquals(
        deprecatedExists?.count,
        0,
        "No deprecated table must exist — dropModel drops permanently",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

// ============================================================================
// Fix #542 — alterField preserves NOT NULL & UNIQUE, deprecated col doesn't
// block inserts, parent table rebuild preserves CASCADE children, and
// alterUniqueTogether enforces/updates/reverses composite UNIQUE constraints
// ============================================================================

Deno.test({
  name:
    "SQLite (fix #542): alterField preserves NOT NULL and UNIQUE, allows new inserts, rejects duplicates/nulls, and cleans up",
  async fn() {
    class AccountModel extends Model {
      id = new AutoField({ primaryKey: true });
      email = new CharField({ maxLength: 100, unique: true });
      name = new CharField({ maxLength: 100 });

      static objects = new Manager(AccountModel);
      static override meta = { dbTable: "accounts_542" };
    }

    class Mig0001CreateAccounts extends Migration {
      name = "myapp.0001_create_accounts";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(AccountModel);
      }
    }

    class Mig0002AlterEmail extends Migration {
      name = "myapp.0002_alter_email";
      override dependencies = ["myapp.0001_create_accounts"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterField(
          AccountModel,
          "email",
          new CharField({ maxLength: 320, unique: true }),
        );
      }
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Mig0001CreateAccounts(),
      new Mig0002AlterEmail(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      // Apply 0001 and populate with an existing row
      const r1 = await executor.migrate({
        to: "myapp.0001_create_accounts",
        verbosity: 0,
      });
      assertEquals(r1[0].success, true, r1[0].error);

      await AccountModel.objects.using(backend).create({
        email: "alice@example.com",
        name: "Alice",
      });

      // Apply 0002 (alterField with NOT NULL + UNIQUE)
      const r2 = await executor.migrate({ verbosity: 0 });
      assertEquals(r2.length, 1);
      assertEquals(r2[0].success, true, r2[0].error);

      // Existing data must survive in both email and _deprecated_0002_email
      const db = (backend as unknown as {
        db: {
          prepare: (sql: string) => {
            all: () => Array<Record<string, unknown>>;
            run: (...args: unknown[]) => void;
          };
        };
      }).db;

      const cols = db.prepare(`PRAGMA table_info("accounts_542")`).all();
      const emailCol = cols.find((c) => c.name === "email");
      const depCol = cols.find((c) =>
        typeof c.name === "string" &&
        c.name.startsWith("_deprecated_") &&
        c.name.endsWith("_email")
      );
      assertExists(emailCol);
      assertExists(depCol);
      assertEquals(
        emailCol.notnull,
        1,
        "Altered email column must remain NOT NULL",
      );
      assertEquals(
        depCol.notnull,
        0,
        "Deprecated column must be nullable so it never blocks new inserts",
      );

      // New valid inserts via ORM must succeed (even multiple inserts!)
      const bob = await AccountModel.objects.using(backend).create({
        email: "bob@example.com",
        name: "Bob",
      });
      const carol = await AccountModel.objects.using(backend).create({
        email: "carol@example.com",
        name: "Carol",
      });
      assertExists(bob.id.get());
      assertExists(carol.id.get());

      // Duplicate email must be rejected (UNIQUE preserved)
      await assertRejects(
        () =>
          AccountModel.objects.using(backend).create({
            email: "alice@example.com",
            name: "Duplicate Alice",
          }),
        Error,
      );

      // NULL email must be rejected (NOT NULL preserved)
      let nullRejected = false;
      try {
        db.prepare(
          `INSERT INTO "accounts_542" ("email", "name") VALUES (NULL, 'NullUser')`,
        )
          .run();
      } catch {
        nullRejected = true;
      }
      assertEquals(nullRejected, true, "NULL email must be rejected");

      // Rollback + re-apply via testMode round-trip must succeed cleanly
      const bwd = await executor.migrate({
        to: "myapp.0001_create_accounts",
        verbosity: 0,
      });
      assertEquals(bwd[0].success, true, bwd[0].error);

      const reapply = await executor.migrate({
        verbosity: 0,
        testMode: true,
      });
      assertEquals(
        reapply.every((r) => r.success),
        true,
        `Re-apply testMode failed: ${JSON.stringify(reapply)}`,
      );

      // Cleanup must be able to drop the deprecated column without UNIQUE errors
      await executor.cleanup({ minAgeDays: 0, verbosity: 0 });
      const colsAfterCleanup = db.prepare(`PRAGMA table_info("accounts_542")`)
        .all();
      assertEquals(
        colsAfterCleanup.some((c) =>
          typeof c.name === "string" &&
          c.name.startsWith("_deprecated_") &&
          c.name.endsWith("_email")
        ),
        false,
        "Deprecated column must be dropped cleanly by cleanup()",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #542): alterField on parent table with ON DELETE CASCADE children preserves child rows and restores PRAGMA foreign_keys",
  async fn() {
    class Org542 extends Model {
      id = new AutoField({ primaryKey: true });
      slug = new CharField({ maxLength: 60, unique: true });

      static objects = new Manager(Org542);
      static override meta = { dbTable: "orgs_542" };
    }

    class Member542 extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 100 });
      org = new ForeignKey<Org542>(Org542, { onDelete: OnDelete.CASCADE });

      static objects = new Manager(Member542);
      static override meta = { dbTable: "members_542" };
    }

    class Mig0001 extends Migration {
      name = "myapp.0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(Org542);
        await schema.createModel(Member542);
      }
    }

    class Mig0002 extends Migration {
      name = "myapp.0002_alter_org_slug";
      override dependencies = ["myapp.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterField(
          Org542,
          "slug",
          new CharField({ maxLength: 120, unique: true }),
        );
      }
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(new Mig0001(), new Mig0002());
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      await executor.migrate({ to: "myapp.0001_init", verbosity: 0 });

      const org = await Org542.objects.using(backend).create({ slug: "acme" });
      await Member542.objects.using(backend).create({
        name: "Alice",
        org: org.id.get(),
      });

      const r2 = await executor.migrate({ verbosity: 0 });
      assertEquals(r2[0].success, true, r2[0].error);

      // Child row must NOT have been cascade-deleted during parent table rebuild
      const members = await Member542.objects.using(backend).all().fetch();
      assertEquals(
        members.length(),
        1,
        "Child rows must be preserved when rebuilding parent table",
      );

      // PRAGMA foreign_keys must still be ON after migration
      const db = (backend as unknown as {
        db: {
          prepare: (
            sql: string,
          ) => { all: () => Array<{ foreign_keys: number }> };
        };
      }).db;
      const fkRows = db.prepare("PRAGMA foreign_keys").all();
      assertEquals(fkRows[0]?.foreign_keys, 1);
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #542): alterField relaxing NOT NULL + UNIQUE allows nulls and duplicates, and failed constraint tightens roll back atomically",
  async fn() {
    class Profile542 extends Model {
      id = new AutoField({ primaryKey: true });
      handle = new CharField({ maxLength: 50, unique: true });

      static objects = new Manager(Profile542);
      static override meta = { dbTable: "profiles_542" };
    }

    class Mig0001 extends Migration {
      name = "myapp.0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(Profile542);
      }
    }

    class Mig0002Relax extends Migration {
      name = "myapp.0002_relax_handle";
      override dependencies = ["myapp.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterField(
          Profile542,
          "handle",
          new CharField({ maxLength: 50, null: true, unique: false }),
        );
      }
    }

    class Mig0003Tighten extends Migration {
      name = "myapp.0003_tighten_handle";
      override dependencies = ["myapp.0002_relax_handle"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterField(
          Profile542,
          "handle",
          new CharField({ maxLength: 50, null: false, unique: true }),
        );
      }
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Mig0001(),
      new Mig0002Relax(),
      new Mig0003Tighten(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      await executor.migrate({ to: "myapp.0002_relax_handle", verbosity: 0 });

      // Now duplicates and NULLs must be allowed
      const db = (backend as unknown as {
        db: {
          prepare: (sql: string) => {
            all: () => Array<Record<string, unknown>>;
            run: () => void;
          };
        };
      }).db;
      db.prepare(`INSERT INTO "profiles_542" ("handle") VALUES ('same')`).run();
      db.prepare(`INSERT INTO "profiles_542" ("handle") VALUES ('same')`).run();
      db.prepare(`INSERT INTO "profiles_542" ("handle") VALUES (NULL)`).run();

      // Applying 0003 must fail (NULL/duplicate data violates NOT NULL UNIQUE) and roll back cleanly
      const r3 = await executor.migrate({ verbosity: 0 });
      assertEquals(r3.length, 1);
      assertEquals(r3[0].success, false);

      // All 3 rows must still be intact and no rebuild table left behind
      const rows = db.prepare(`SELECT * FROM "profiles_542"`).all();
      assertEquals(rows.length, 3);
      assertEquals(
        await backend.tableExists("_alexi_rebuild_profiles_542"),
        false,
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #542): alterUniqueTogether enforces, updates, removes, and auto-reverses composite UNIQUE constraints",
  async fn() {
    class Membership542 extends Model {
      id = new AutoField({ primaryKey: true });
      tenant = new CharField({ maxLength: 50 });
      username = new CharField({ maxLength: 50 });
      email = new CharField({ maxLength: 100 });

      static objects = new Manager(Membership542);
      static override meta = { dbTable: "memberships_542" };
    }

    class Mig0001 extends Migration {
      name = "myapp.0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(Membership542);
      }
    }

    class Mig0002AddUT extends Migration {
      name = "myapp.0002_add_ut";
      override dependencies = ["myapp.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterUniqueTogether(
          Membership542,
          [["tenant", "username"]],
          [],
        );
      }
    }

    class Mig0003ChangeUT extends Migration {
      name = "myapp.0003_change_ut";
      override dependencies = ["myapp.0002_add_ut"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterUniqueTogether(
          Membership542,
          [["tenant", "email"]],
          [["tenant", "username"]],
        );
      }
    }

    class Mig0004RemoveUT extends Migration {
      name = "myapp.0004_remove_ut";
      override dependencies = ["myapp.0003_change_ut"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterUniqueTogether(
          Membership542,
          [],
          [["tenant", "email"]],
        );
      }
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = buildLoader(
      new Mig0001(),
      new Mig0002AddUT(),
      new Mig0003ChangeUT(),
      new Mig0004RemoveUT(),
    );
    const executor = silentExecutor(new MigrationExecutor(backend, loader));

    try {
      await executor.migrate({ to: "myapp.0002_add_ut", verbosity: 0 });

      await Membership542.objects.using(backend).create({
        tenant: "acme",
        username: "alice",
        email: "alice@acme.com",
      });

      // Duplicate (tenant, username) must be rejected
      await assertRejects(
        () =>
          Membership542.objects.using(backend).create({
            tenant: "acme",
            username: "alice",
            email: "alice2@acme.com",
          }),
        Error,
      );

      // Same username in different tenant is allowed
      await Membership542.objects.using(backend).create({
        tenant: "beta",
        username: "alice",
        email: "alice@beta.com",
      });

      // Apply 0003: switch uniqueTogether from (tenant, username) -> (tenant, email)
      const r3 = await executor.migrate({
        to: "myapp.0003_change_ut",
        verbosity: 0,
      });
      assertEquals(r3.length, 1);
      assertEquals(r3[0].success, true, r3[0].error);

      // Now duplicate (tenant, username) with different email is allowed!
      const dupUsername = await Membership542.objects.using(backend).create({
        tenant: "acme",
        username: "alice",
        email: "alice2@acme.com",
      });

      // But duplicate (tenant, email) is rejected!
      await assertRejects(
        () =>
          Membership542.objects.using(backend).create({
            tenant: "acme",
            username: "bob",
            email: "alice@acme.com",
          }),
        Error,
      );

      // Apply 0004: remove uniqueTogether completely
      const r4 = await executor.migrate({ verbosity: 0 });
      assertEquals(r4.length, 1);
      assertEquals(r4[0].success, true, r4[0].error);

      // Duplicate (tenant, email) is now allowed after constraint removal!
      const dupEmail = await Membership542.objects.using(backend).create({
        tenant: "acme",
        username: "bob",
        email: "alice@acme.com",
      });
      assertExists(dupEmail.id.get());

      // Clean up the duplicate (tenant, email) row before rolling back 0004 -> 0003
      await dupEmail.delete();

      // Auto-reverse 0004 -> 0003: restores UNIQUE(tenant, email)
      const bwd4 = await executor.migrate({
        to: "myapp.0003_change_ut",
        verbosity: 0,
      });
      assertEquals(bwd4.length, 1);
      assertEquals(bwd4[0].direction, "backward");
      assertEquals(bwd4[0].success, true, bwd4[0].error);

      // UNIQUE(tenant, email) must be enforced again after auto-reversing 0004
      await assertRejects(
        () =>
          Membership542.objects.using(backend).create({
            tenant: "acme",
            username: "charlie",
            email: "alice@acme.com",
          }),
        Error,
      );

      // Clean up the duplicate (tenant, username) row before rolling back 0003 -> 0002
      await dupUsername.delete();

      // Auto-reverse 0003 -> 0002: restores UNIQUE(tenant, username) and removes UNIQUE(tenant, email)
      const bwd3 = await executor.migrate({
        to: "myapp.0002_add_ut",
        verbosity: 0,
      });
      assertEquals(bwd3.length, 1);
      assertEquals(bwd3[0].direction, "backward");
      assertEquals(bwd3[0].success, true, bwd3[0].error);

      // Duplicate (tenant, username) must be rejected again
      await assertRejects(
        () =>
          Membership542.objects.using(backend).create({
            tenant: "acme",
            username: "alice",
            email: "alice3@acme.com",
          }),
        Error,
      );
      // Duplicate (tenant, email) with different username is allowed again
      await Membership542.objects.using(backend).create({
        tenant: "acme",
        username: "dave",
        email: "alice@acme.com",
      });

      // Auto-reverse 0002 -> 0001: removes UNIQUE(tenant, username)
      const bwd2 = await executor.migrate({
        to: "myapp.0001_init",
        verbosity: 0,
      });
      assertEquals(bwd2.length, 1);
      assertEquals(bwd2[0].direction, "backward");
      assertEquals(bwd2[0].success, true, bwd2[0].error);

      // Duplicate (tenant, username) is now allowed again after full rollback
      const dupAfterRollback = await Membership542.objects.using(backend)
        .create({
          tenant: "acme",
          username: "alice",
          email: "alice4@acme.com",
        });
      assertExists(dupAfterRollback.id.get());
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (PR #547 review): non-rebuild, DataMigration, and post-rebuild FK violations fail, roll back, and keep PRAGMA foreign_keys ON",
  async fn() {
    class ParentFK extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 100 });

      static objects = new Manager(ParentFK);
      static override meta = { dbTable: "parents_fk_guard" };
    }

    class ChildFK extends Model {
      id = new AutoField({ primaryKey: true });
      label = new CharField({ maxLength: 100 });
      parent = new ForeignKey<ParentFK>(ParentFK, {
        onDelete: OnDelete.CASCADE,
      });

      static objects = new Manager(ChildFK);
      static override meta = { dbTable: "children_fk_guard" };
    }

    class Mig0001Init extends Migration {
      name = "fkapp.0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(ParentFK);
        await schema.createModel(ChildFK);
      }
    }

    class Mig0002RawSqlBadFk extends Migration {
      name = "fkapp.0002_raw_sql_bad_fk";
      override dependencies = ["fkapp.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.executeSQL(
          `INSERT INTO "children_fk_guard" ("label", "parent_id") VALUES ('orphan', 9999)`,
        );
      }
    }

    class Mig0002DataBadFk extends DataMigration {
      readonly name = "fkapp.0002_data_bad_fk";
      override dependencies = ["fkapp.0001_init"];
      override async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.executeSQL(
          `INSERT INTO "children_fk_guard" ("label", "parent_id") VALUES ('orphan_data', 9999)`,
        );
      }
    }

    class Mig0002RebuildThenBadFk extends Migration {
      name = "fkapp.0002_rebuild_then_bad_fk";
      override dependencies = ["fkapp.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.alterField(
          ParentFK,
          "name",
          new CharField({ maxLength: 200 }),
        );
        await schema.executeSQL(
          `INSERT INTO "children_fk_guard" ("label", "parent_id") VALUES ('post_rebuild_orphan', 9999)`,
        );
      }
    }

    // Case 1: Non-rebuild Migration with executeSQL violating FK must fail & roll back
    {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();
      try {
        const loader = new MigrationLoader();
        loader.register(new Mig0001Init(), "fkapp");
        loader.register(new Mig0002RawSqlBadFk(), "fkapp");
        const executor = new MigrationExecutor(backend, loader);

        const r1 = await executor.migrate({
          to: "fkapp.0001_init",
          verbosity: 0,
        });
        assertEquals(r1[0].success, true, r1[0].error);

        const r2 = await executor.migrate({ verbosity: 0 });
        assertEquals(r2.length, 1);
        assertEquals(
          r2[0].success,
          false,
          "Non-rebuild migration violating FK must fail",
        );

        const db = (backend as unknown as {
          db: {
            prepare: (sql: string) => {
              all: () => Array<Record<string, unknown>>;
            };
          };
        }).db;
        const rows = db.prepare(`SELECT * FROM "children_fk_guard"`).all();
        assertEquals(rows.length, 0, "Failed migration must roll back insert");
        const fkRows = db.prepare("PRAGMA foreign_keys").all();
        assertEquals(
          fkRows[0]?.foreign_keys,
          1,
          "PRAGMA foreign_keys must remain ON after failed migration",
        );
      } finally {
        await backend.disconnect();
      }
    }

    // Case 2: DataMigration violating FK must fail & roll back with FK enforcement active
    {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();
      try {
        const loader = new MigrationLoader();
        loader.register(new Mig0001Init(), "fkapp");
        loader.register(new Mig0002DataBadFk(), "fkapp");
        const executor = new MigrationExecutor(backend, loader);

        await executor.migrate({ to: "fkapp.0001_init", verbosity: 0 });

        const r2 = await executor.migrate({ verbosity: 0 });
        assertEquals(r2.length, 1);
        assertEquals(
          r2[0].success,
          false,
          "DataMigration violating FK must fail",
        );

        const db = (backend as unknown as {
          db: {
            prepare: (sql: string) => {
              all: () => Array<Record<string, unknown>>;
            };
          };
        }).db;
        const rows = db.prepare(`SELECT * FROM "children_fk_guard"`).all();
        assertEquals(rows.length, 0);
        const fkRows = db.prepare("PRAGMA foreign_keys").all();
        assertEquals(fkRows[0]?.foreign_keys, 1);
      } finally {
        await backend.disconnect();
      }
    }

    // Case 3: Post-rebuild statement violating FK must fail & roll back both rebuild and insert
    {
      const backend = new SQLiteBackend({ path: ":memory:" });
      await backend.connect();
      try {
        const loader = new MigrationLoader();
        loader.register(new Mig0001Init(), "fkapp");
        loader.register(new Mig0002RebuildThenBadFk(), "fkapp");
        const executor = new MigrationExecutor(backend, loader);

        await executor.migrate({ to: "fkapp.0001_init", verbosity: 0 });
        await ParentFK.objects.using(backend).create({ name: "Parent 1" });

        const r2 = await executor.migrate({ verbosity: 0 });
        assertEquals(r2.length, 1);
        assertEquals(
          r2[0].success,
          false,
          "Post-rebuild statement violating FK must fail",
        );

        const db = (backend as unknown as {
          db: {
            prepare: (sql: string) => {
              all: () => Array<Record<string, unknown>>;
            };
          };
        }).db;
        const childRows = db.prepare(`SELECT * FROM "children_fk_guard"`).all();
        assertEquals(childRows.length, 0);
        const parentCols = db.prepare(`PRAGMA table_info("parents_fk_guard")`)
          .all();
        assertEquals(
          parentCols.some((c) =>
            typeof c.name === "string" && c.name.startsWith("_deprecated_")
          ),
          false,
          "Table rebuild must also be rolled back when post-rebuild FK check fails",
        );
        const fkRows = db.prepare("PRAGMA foreign_keys").all();
        assertEquals(fkRows[0]?.foreign_keys, 1);
      } finally {
        await backend.disconnect();
      }
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #551): alterField rollback restores original NOT NULL and UNIQUE constraints across widen, relax, tighten, and repeated cycles",
  async fn() {
    class Account551 extends Model {
      id = new AutoField({ primaryKey: true });
      email = new CharField({ maxLength: 100, unique: true });
      bio = new CharField({ maxLength: 100, null: true });

      static objects = new Manager(Account551);
      static override meta = { dbTable: "accounts_551" };
    }

    class Mig0001Init extends Migration {
      name = "myapp551.0001_init";
      override dependencies = [];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        await schema.createModel(Account551);
      }
    }

    class Mig0002AlterFields extends Migration {
      name = "myapp551.0002_alter_fields";
      override dependencies = ["myapp551.0001_init"];
      async forwards(schema: MigrationSchemaEditor): Promise<void> {
        // Relax NOT NULL + UNIQUE on email
        await schema.alterField(
          Account551,
          "email",
          new CharField({ maxLength: 320, null: true, unique: false }),
        );
        // Tighten nullable non-unique bio -> NOT NULL UNIQUE
        await schema.alterField(
          Account551,
          "bio",
          new CharField({ maxLength: 200, null: false, unique: true }),
        );
      }
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const loader = new MigrationLoader();
    loader.register(new Mig0001Init(), "myapp551");
    loader.register(new Mig0002AlterFields(), "myapp551");
    const executor = new MigrationExecutor(backend, loader);

    const db = (backend as unknown as {
      db: {
        prepare: (sql: string) => {
          all: () => Array<Record<string, unknown>>;
          run: (...args: unknown[]) => void;
        };
      };
    }).db;

    try {
      // Apply 0001 and insert seed row
      const r1 = await executor.migrate({
        to: "myapp551.0001_init",
        verbosity: 0,
      });
      assertEquals(r1[0].success, true, r1[0].error);

      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES ('alice@example.com', 'Alice bio')`,
      ).run();

      // Apply 0002
      const r2 = await executor.migrate({ verbosity: 0 });
      assertEquals(r2[0].success, true, r2[0].error);

      // During 0002: email is relaxed (allows NULL and duplicates), bio is tightened
      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES (NULL, 'Null email bio')`,
      ).run();
      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES ('alice@example.com', 'Dup email bio')`,
      ).run();

      // Rollback must FAIL while NULL/duplicate email rows violate restored constraints
      const badBwd = await executor.migrate({
        to: "myapp551.0001_init",
        verbosity: 0,
      });
      assertEquals(badBwd[0].success, false);

      // Remove violating rows and add a valid post-migration row
      db.prepare(`DELETE FROM "accounts_551" WHERE "id" > 1`).run();
      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES ('bob@example.com', 'Bob bio')`,
      ).run();

      // Rollback 0002 -> 0001 must succeed and restore original constraints
      const bwd = await executor.migrate({
        to: "myapp551.0001_init",
        verbosity: 0,
      });
      assertEquals(bwd[0].success, true, bwd[0].error);

      // Check table_info: email must be NOT NULL again, bio must be nullable again
      const cols = db.prepare(`PRAGMA table_info("accounts_551")`).all();
      const emailCol = cols.find((c) => c.name === "email");
      const bioCol = cols.find((c) => c.name === "bio");
      assertEquals(
        emailCol?.notnull,
        1,
        "email must be NOT NULL after rollback",
      );
      assertEquals(bioCol?.notnull, 0, "bio must be nullable after rollback");

      // Duplicate email must be REJECTED after rollback
      let dupRejected = false;
      try {
        db.prepare(
          `INSERT INTO "accounts_551" ("email", "bio") VALUES ('alice@example.com', 'Unique bio')`,
        ).run();
      } catch {
        dupRejected = true;
      }
      assertEquals(
        dupRejected,
        true,
        "Duplicate email insert must be rejected after alterField rollback",
      );

      // NULL email must be REJECTED after rollback
      let nullRejected = false;
      try {
        db.prepare(
          `INSERT INTO "accounts_551" ("email", "bio") VALUES (NULL, 'Another bio')`,
        ).run();
      } catch {
        nullRejected = true;
      }
      assertEquals(
        nullRejected,
        true,
        "NULL email insert must be rejected after alterField rollback",
      );

      // Original nullable/non-unique bio allows NULL and duplicates again
      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES ('carol@example.com', NULL)`,
      ).run();
      db.prepare(
        `INSERT INTO "accounts_551" ("email", "bio") VALUES ('dave@example.com', 'Alice bio')`,
      ).run();

      // Re-apply 0002 (clean bio first) and roll back a SECOND time to verify idempotence
      db.prepare(
        `DELETE FROM "accounts_551" WHERE "email" IN ('carol@example.com', 'dave@example.com')`,
      ).run();
      const reapply = await executor.migrate({ verbosity: 0 });
      assertEquals(reapply[0].success, true, reapply[0].error);
      const bwd2 = await executor.migrate({
        to: "myapp551.0001_init",
        verbosity: 0,
      });
      assertEquals(bwd2[0].success, true, bwd2[0].error);

      let dupRejected2 = false;
      try {
        db.prepare(
          `INSERT INTO "accounts_551" ("email", "bio") VALUES ('alice@example.com', 'Still rejected')`,
        ).run();
      } catch {
        dupRejected2 = true;
      }
      assertEquals(
        dupRejected2,
        true,
        "Duplicate email insert must still be rejected after second rollback cycle",
      );
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #551): parent-table rebuild inside an open transaction fails closed instead of triggering ON DELETE CASCADE",
  async fn() {
    class ParentTx551 extends Model {
      id = new AutoField({ primaryKey: true });
      slug = new CharField({ maxLength: 60, unique: true });

      static objects = new Manager(ParentTx551);
      static override meta = { dbTable: "parents_tx_551" };
    }

    class ChildTx551 extends Model {
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 100 });
      parent = new ForeignKey<ParentTx551>(ParentTx551, {
        onDelete: OnDelete.CASCADE,
      });

      static objects = new Manager(ChildTx551);
      static override meta = { dbTable: "children_tx_551" };
    }

    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const db = (backend as unknown as {
      db: {
        exec: (sql: string) => void;
        prepare: (sql: string) => {
          all: () => Array<Record<string, unknown>>;
        };
      };
    }).db;

    try {
      const editor = backend.getMigrationSchemaEditor();
      await editor.createTable(ParentTx551);
      await editor.createTable(ChildTx551);

      const parent = await ParentTx551.objects.using(backend).create({
        slug: "acme",
      });
      await ChildTx551.objects.using(backend).create({
        name: "Alice",
        parent: parent.id.get(),
      });

      // Open an explicit SQLite transaction so PRAGMA foreign_keys = OFF is a no-op
      db.exec("BEGIN");
      try {
        await assertRejects(
          () =>
            editor.alterFieldWithDeprecation!(
              "parents_tx_551",
              "slug",
              "_deprecated_0002_slug",
              new CharField({ maxLength: 120, unique: true }),
            ),
          Error,
          "ON DELETE CASCADE",
        );
      } finally {
        db.exec("ROLLBACK");
      }

      // Child row must still exist!
      const children = db.prepare(`SELECT * FROM "children_tx_551"`).all();
      assertEquals(children.length, 1);
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #559): rebuild inside open transaction checks tables matching _cf_% / sqlite_% SQL wildcards and excludes only literal prefixes",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const db = (backend as unknown as {
      db: {
        exec: (sql: string) => void;
        prepare: (sql: string) => {
          all: () => Array<Record<string, unknown>>;
        };
      };
    }).db;

    try {
      const editor = backend.getMigrationSchemaEditor();
      const cases: Array<{
        action: "CASCADE" | "SET NULL" | "SET DEFAULT";
        childTable: string;
      }> = [
        { action: "CASCADE", childTable: "acf_items" },
        { action: "SET NULL", childTable: "xcf_orders" },
        { action: "SET DEFAULT", childTable: "sqlitex_links" },
      ];

      for (const { action, childTable } of cases) {
        const parentTable = `parent_wc_559_${childTable}`;
        db.exec(
          `CREATE TABLE "${parentTable}" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "slug" VARCHAR(60) NOT NULL UNIQUE
          )`,
        );
        db.exec(
          `CREATE TABLE "${childTable}" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "parent_id" INTEGER DEFAULT 1 REFERENCES "${parentTable}"("id") ON DELETE ${action}
          )`,
        );
        db.exec(
          `INSERT INTO "${parentTable}" ("id", "slug") VALUES (1, 'acme')`,
        );
        db.exec(`INSERT INTO "${childTable}" ("parent_id") VALUES (1)`);

        db.exec("BEGIN");
        try {
          await assertRejects(
            () =>
              editor.alterFieldWithDeprecation!(
                parentTable,
                "slug",
                "_deprecated_0002_slug",
                new CharField({ maxLength: 120, unique: true }),
              ),
            Error,
            `ON DELETE ${action}`,
          );
        } finally {
          db.exec("ROLLBACK");
        }

        const rows = db.prepare(`SELECT "parent_id" FROM "${childTable}"`)
          .all();
        assertEquals(rows.length, 1);
        assertEquals(rows[0].parent_id, 1);
        assertEquals(
          await backend.tableExists(`_alexi_rebuild_${parentTable}`),
          false,
        );
      }

      // Literal _cf_ prefixed internal table must remain excluded
      db.exec(
        `CREATE TABLE "parent_cf_lit_559" (
          "id" INTEGER PRIMARY KEY AUTOINCREMENT,
          "slug" VARCHAR(60) NOT NULL UNIQUE
        )`,
      );
      db.exec(
        `CREATE TABLE "_cf_internal_559" (
          "id" INTEGER PRIMARY KEY AUTOINCREMENT,
          "parent_id" INTEGER REFERENCES "parent_cf_lit_559"("id") ON DELETE CASCADE
        )`,
      );
      db.exec("BEGIN");
      try {
        await editor.alterFieldWithDeprecation!(
          "parent_cf_lit_559",
          "slug",
          "_deprecated_0002_slug",
          new CharField({ maxLength: 120, unique: true }),
        );
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      assertEquals(await backend.tableExists("parent_cf_lit_559"), true);
    } finally {
      await backend.disconnect();
    }
  },
});

Deno.test({
  name:
    "SQLite (fix #559): self-referencing table rebuild inside open transaction fails closed for CASCADE, SET NULL, and SET DEFAULT",
  async fn() {
    const backend = new SQLiteBackend({ path: ":memory:" });
    await backend.connect();

    const db = (backend as unknown as {
      db: {
        exec: (sql: string) => void;
        prepare: (sql: string) => {
          all: () => Array<Record<string, unknown>>;
        };
      };
    }).db;

    try {
      const editor = backend.getMigrationSchemaEditor();
      const actions: Array<"CASCADE" | "SET NULL" | "SET DEFAULT"> = [
        "CASCADE",
        "SET NULL",
        "SET DEFAULT",
      ];

      for (const [idx, action] of actions.entries()) {
        const tableName = `self_ref_559_${idx}`;
        db.exec(
          `CREATE TABLE "${tableName}" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "label" VARCHAR(60) NOT NULL UNIQUE,
            "parent_id" INTEGER DEFAULT 1 REFERENCES "${tableName}"("id") ON DELETE ${action}
          )`,
        );
        db.exec(
          `INSERT INTO "${tableName}" ("id", "label", "parent_id") VALUES (1, 'root', NULL)`,
        );
        db.exec(
          `INSERT INTO "${tableName}" ("id", "label", "parent_id") VALUES (2, 'child', 1)`,
        );

        db.exec("BEGIN");
        try {
          await assertRejects(
            () =>
              editor.alterFieldWithDeprecation!(
                tableName,
                "label",
                "_deprecated_0002_label",
                new CharField({ maxLength: 120, unique: true }),
              ),
            Error,
            `ON DELETE ${action}`,
          );
        } finally {
          db.exec("ROLLBACK");
        }

        const rows = db.prepare(
          `SELECT "id", "label", "parent_id" FROM "${tableName}" ORDER BY "id"`,
        ).all();
        assertEquals(rows.length, 2);
        assertEquals(rows[1].label, "child");
        assertEquals(rows[1].parent_id, 1);
        assertEquals(
          await backend.tableExists(`_alexi_rebuild_${tableName}`),
          false,
        );
      }
    } finally {
      await backend.disconnect();
    }
  },
});
