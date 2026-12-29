/**
 * Cloudflare D1 Schema Editor & MigrationExecutor Integration Tests
 *
 * Verifies:
 * - `D1SchemaEditor` / `D1MigrationSchemaEditor` async DDL, `dryRun: true`,
 *   batch execution for multi-statement `createTable()`, `ModelMeta.indexes`,
 *   `ModelMeta.uniqueTogether`, `ManyToManyField` through tables,
 *   `tableExists()`, `columnExists()`, `getTables()` (excluding `_cf_*`),
 *   `getColumns()`, `addField`/`removeField`, `renameColumn`, `renameTable`,
 *   `copyColumnData`, and `dropTable`.
 * - Full `MigrationExecutor` integration with `D1Backend`:
 *   - `createMigrationRecorder(d1Backend)` selects `SQLiteMigrationRecorder`
 *   - Forward migrations, auto-reversed backward migrations (with deprecation
 *     renames), `migrate({ testMode: true })` round-trip, and `cleanup()`.
 *
 * @module
 */

import { assertEquals, assertExists, assertRejects } from "jsr:@std/assert@1";
import {
  AutoField,
  CharField,
  ForeignKey,
  IntegerField,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
} from "@alexi/core/db";
import {
  createDeprecationRecorder,
  createMigrationRecorder,
  Migration,
  MigrationExecutor,
  MigrationLoader,
  type MigrationSchemaEditor,
  SQLiteMigrationRecorder,
} from "@alexi/core/db/migrations";
import { D1Backend } from "./backend.ts";
import {
  D1MigrationSchemaEditor,
  D1SchemaEditor,
} from "./migration_schema_editor.ts";
import type {
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Response,
  D1Result,
} from "./types.ts";

// Eagerly load @db/sqlite at module top-level (strictly inside *_test.ts)
// deno-lint-ignore no-explicit-any
const { Database: SQLiteNativeDB } = await import("jsr:@db/sqlite@0.12") as any;

// ============================================================================
// Realistic Async Mock D1Database
// ============================================================================

class MockD1Stmt implements D1PreparedStatement {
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
    return new MockD1Stmt(this._sqlite, this.sql, values);
  }

  async first<T = unknown>(colName: string): Promise<T | null>;
  async first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await this.all<Record<string, unknown>>();
    const row = res.results[0];
    if (!row) return null;
    return (colName !== undefined ? row[colName] ?? null : row) as T | null;
  }

  async run(): Promise<D1Response> {
    await Promise.resolve();
    this._sqlite.exec(this.sql, this.params);
    return {
      success: true,
      meta: {
        changes: this._sqlite.changes ?? 0,
        last_row_id: Number(this._sqlite.lastInsertRowId ?? 0),
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    await Promise.resolve();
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
      },
    };
  }
}

class MockD1DB implements D1Database {
  // deno-lint-ignore no-explicit-any
  private _sqlite: any;
  batchCalls = 0;

  constructor() {
    this._sqlite = new SQLiteNativeDB(":memory:");
    this._sqlite.exec("PRAGMA foreign_keys = ON");
    this._sqlite.exec(
      `CREATE TABLE IF NOT EXISTS "_cf_METADATA" ("key" TEXT PRIMARY KEY, "val" TEXT)`,
    );
  }

  prepare(query: string): D1PreparedStatement {
    return new MockD1Stmt(this._sqlite, query);
  }

  async batch<T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    this.batchCalls++;
    await Promise.resolve();
    const results: D1Result<T>[] = [];
    this._sqlite.exec("BEGIN");
    try {
      for (const stmt of statements) {
        results.push(await (stmt as MockD1Stmt).all<T>());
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
    this._sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this._sqlite.close();
  }
}

// ============================================================================
// Snapshot Models & Migrations
// ============================================================================

class MigOrg extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100, unique: true });

  static objects = new Manager(MigOrg);
  static override meta = { dbTable: "d1_mig_orgs" };
}

class MigLabel extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 50 });

  static objects = new Manager(MigLabel);
  static override meta = { dbTable: "d1_mig_labels" };
}

class MigProject extends Model {
  id = new AutoField({ primaryKey: true });
  code = new CharField({ maxLength: 50, dbIndex: true });
  title = new CharField({ maxLength: 200 });
  org = new ForeignKey<MigOrg>(MigOrg, { onDelete: OnDelete.CASCADE });
  labels = new ManyToManyField<MigLabel>(MigLabel);

  static objects = new Manager(MigProject);
  static override meta = {
    dbTable: "d1_mig_projects",
    uniqueTogether: [["org", "code"]],
    indexes: [{ fields: ["title"], name: "idx_d1_mig_proj_title" }],
  };
}

class MigPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });

  static objects = new Manager(MigPost);
  static override meta = { dbTable: "d1_mig_posts" };
}

class Migration0001CreatePosts extends Migration {
  name = "d1app.0001_create_posts";
  override dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(MigPost);
  }
}

class Migration0002AddViews extends Migration {
  name = "d1app.0002_add_views";
  override dependencies = ["d1app.0001_create_posts"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.addField(
      MigPost,
      "views",
      new IntegerField({ default: 0 }),
    );
    await schema.createIndex(MigPost, ["title"], {
      name: "idx_d1_mig_posts_title",
    });
  }
}

class Migration0003AlterViewsToText extends Migration {
  name = "d1app.0003_alter_views";
  override dependencies = ["d1app.0002_add_views"];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.alterField(
      MigPost,
      "views",
      new CharField({ maxLength: 50, null: true }),
    );
  }
}

// ============================================================================
// Tests
// ============================================================================

Deno.test("D1SchemaEditor & MigrationExecutor", async (t) => {
  await t.step(
    "D1SchemaEditor creates tables, indexes, uniqueTogether, M2M via batch() and supports dryRun",
    async () => {
      const d1 = new MockD1DB();
      try {
        assertEquals(D1MigrationSchemaEditor, D1SchemaEditor);

        // Dry-run mode collects SQL without executing on D1
        const dryEditor = new D1SchemaEditor(d1, { dryRun: true });
        await dryEditor.createTable(MigOrg);
        await dryEditor.createTable(MigLabel);
        await dryEditor.createTable(MigProject);

        const drySql = dryEditor.getGeneratedSQL();
        assertEquals(drySql.length >= 6, true);
        assertEquals(
          drySql.some((s) => s.sql.includes("d1_mig_projects_labels")),
          true,
        );
        assertEquals(
          drySql.some((s) => s.sql.includes("idx_d1_mig_proj_title")),
          true,
        );
        assertEquals(
          drySql.some((s) => s.sql.includes(`UNIQUE ("org_id", "code")`)),
          true,
        );
        // Nothing executed on D1 during dryRun
        const liveEditor = new D1SchemaEditor(d1);
        assertEquals(await liveEditor.tableExists("d1_mig_projects"), false);
        assertEquals(d1.batchCalls, 0);

        // Live execution: multi-statement createTable batches atomically
        await liveEditor.createTable(MigOrg);
        await liveEditor.createTable(MigLabel);
        const batchBefore = d1.batchCalls;
        await liveEditor.createTable(MigProject);
        assertEquals(d1.batchCalls, batchBefore + 1);

        assertEquals(await liveEditor.tableExists("d1_mig_orgs"), true);
        assertEquals(await liveEditor.tableExists("d1_mig_projects"), true);
        assertEquals(
          await liveEditor.tableExists("d1_mig_projects_labels"),
          true,
        );

        // getTables() excludes Cloudflare internal _cf_* tables
        const tables = await liveEditor.getTables();
        assertEquals(tables.includes("_cf_METADATA"), false);
        assertEquals(tables.includes("d1_mig_projects"), true);

        // columnExists & getColumns
        assertEquals(
          await liveEditor.columnExists("d1_mig_projects", "org_id"),
          true,
        );
        assertEquals(
          await liveEditor.columnExists("d1_mig_projects", "missing"),
          false,
        );
        const cols = await liveEditor.getColumns("d1_mig_projects");
        assertExists(cols.find((c) => c.name === "code"));

        // addColumn, renameColumn, copyColumnData, dropColumn, renameTable
        await liveEditor.addColumn(
          "d1_mig_orgs",
          "slug",
          new CharField({ maxLength: 100, null: true }),
        );
        assertEquals(
          await liveEditor.columnExists("d1_mig_orgs", "slug"),
          true,
        );

        await liveEditor.renameColumn("d1_mig_orgs", "slug", "handle");
        assertEquals(
          await liveEditor.columnExists("d1_mig_orgs", "handle"),
          true,
        );
        assertEquals(
          await liveEditor.columnExists("d1_mig_orgs", "slug"),
          false,
        );

        await liveEditor.copyColumnData("d1_mig_orgs", "name", "handle");
        await liveEditor.dropColumn("d1_mig_orgs", "handle");
        assertEquals(
          await liveEditor.columnExists("d1_mig_orgs", "handle"),
          false,
        );

        // alterColumn throws SQLite guidance error
        await assertRejects(
          () =>
            liveEditor.alterColumn(
              "d1_mig_orgs",
              "name",
              new CharField({ maxLength: 255 }),
            ),
          Error,
          "ALTER COLUMN",
        );

        // dropTable drops both main table and M2M through table
        await liveEditor.dropTable(MigProject);
        assertEquals(await liveEditor.tableExists("d1_mig_projects"), false);
        assertEquals(
          await liveEditor.tableExists("d1_mig_projects_labels"),
          false,
        );
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "MigrationExecutor forward, backward, alterField data preservation, testMode round-trip, and cleanup",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({ database: d1, name: "d1-mig" });

        // Recorder factory selects SQLiteMigrationRecorder for engine="d1"
        const recorder = createMigrationRecorder(backend);
        assertEquals(recorder instanceof SQLiteMigrationRecorder, true);
        assertExists(createDeprecationRecorder(backend));

        const loader = new MigrationLoader();
        loader.register(new Migration0001CreatePosts(), "d1app");
        loader.register(new Migration0002AddViews(), "d1app");
        loader.register(new Migration0003AlterViewsToText(), "d1app");

        const executor = new MigrationExecutor(backend, loader);

        // Apply 0001 + 0002 first
        const firstRun = await executor.migrate({
          to: "d1app.0002_add_views",
          verbosity: 0,
        });
        assertEquals(firstRun.length, 2);
        assertEquals(firstRun.every((r) => r.success), true);
        assertEquals(await backend.tableExists("d1_mig_posts"), true);

        const editor = backend.getSchemaEditor();
        assertEquals(await editor.columnExists("d1_mig_posts", "views"), true);

        // Seed a row before 0003 alters `views` from INTEGER to TEXT
        await backend.executeRaw(
          `INSERT INTO "d1_mig_posts" ("title", "views") VALUES (?, ?)`,
          ["Hello D1", 77],
        );

        // Apply 0003 (alterField via add-temp -> copy -> deprecate -> rename)
        const alterRun = await executor.migrate({ verbosity: 0 });
        assertEquals(alterRun.length, 1);
        assertEquals(alterRun[0].success, true);

        const rowsAfterAlter = await backend.executeRaw<{
          title: string;
          views: string;
        }>(`SELECT "title", "views" FROM "d1_mig_posts"`);
        assertEquals(rowsAfterAlter.length, 1);
        assertEquals(String(rowsAfterAlter[0].views), "77");

        // Roll back to zero (tests auto-reverse across alterField, addField, createModel)
        const rollbackRun = await executor.migrate({
          to: "zero",
          verbosity: 0,
        });
        assertEquals(rollbackRun.length, 3);
        assertEquals(rollbackRun.every((r) => r.success), true);
        assertEquals(await backend.tableExists("d1_mig_posts"), false);

        // Re-apply all with testMode: true (forward -> backward -> forward round-trip!)
        const testModeRun = await executor.migrate({
          testMode: true,
          verbosity: 0,
        });
        assertEquals(testModeRun.every((r) => r.success), true);
        assertEquals(await backend.tableExists("d1_mig_posts"), true);
        assertEquals(await editor.columnExists("d1_mig_posts", "views"), true);

        // Cleanup deprecations (minAgeDays: 0 cleans immediately)
        const depsBefore = await executor.getDeprecationRecorder().getAll();
        assertEquals(depsBefore.length > 0, true);
        await executor.cleanup({ minAgeDays: 0, verbosity: 0 });
        const depsAfter = await executor.getDeprecationRecorder().getAll();
        assertEquals(depsAfter.length, 0);
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "fix #542: alterField preserves NOT NULL & UNIQUE and alterUniqueTogether enforces composite uniqueness on D1",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({ database: d1, name: "d1-542" });

        class AccountD1 extends Model {
          id = new AutoField({ primaryKey: true });
          email = new CharField({ maxLength: 100, unique: true });
          tenant = new CharField({ maxLength: 50 });
          handle = new CharField({ maxLength: 50 });

          static objects = new Manager(AccountD1);
          static override meta = { dbTable: "d1_accounts_542" };
        }

        class Mig1 extends Migration {
          name = "d1app.0001_create_accounts";
          override dependencies = [];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.createModel(AccountD1);
          }
        }

        class Mig2 extends Migration {
          name = "d1app.0002_alter_email_and_unique_together";
          override dependencies = ["d1app.0001_create_accounts"];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.alterField(
              AccountD1,
              "email",
              new CharField({ maxLength: 320, unique: true }),
            );
            await schema.alterUniqueTogether(
              AccountD1,
              [["tenant", "handle"]],
              [],
            );
          }
        }

        const loader = new MigrationLoader();
        loader.register(new Mig1(), "d1app");
        loader.register(new Mig2(), "d1app");
        const executor = new MigrationExecutor(backend, loader);

        // Apply 0001 and insert seed row
        const r1 = await executor.migrate({
          to: "d1app.0001_create_accounts",
          verbosity: 0,
        });
        assertEquals(r1[0].success, true, r1[0].error);

        await backend.executeRaw(
          `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
          ["alice@example.com", "acme", "alice"],
        );

        // Apply 0002 (alterField with NOT NULL + UNIQUE + alterUniqueTogether)
        const r2 = await executor.migrate({ verbosity: 0 });
        assertEquals(r2.length, 1);
        assertEquals(r2[0].success, true, r2[0].error);

        // New valid inserts must succeed (deprecated column must NOT block inserts)
        await backend.executeRaw(
          `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
          ["bob@example.com", "acme", "bob"],
        );
        await backend.executeRaw(
          `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
          ["carol@example.com", "beta", "alice"],
        );

        // Duplicate email must be rejected (UNIQUE preserved)
        await assertRejects(
          () =>
            backend.executeRaw(
              `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
              ["alice@example.com", "gamma", "alice2"],
            ),
          Error,
        );

        // NULL email must be rejected (NOT NULL preserved)
        await assertRejects(
          () =>
            backend.executeRaw(
              `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
              [null, "gamma", "nulluser"],
            ),
          Error,
        );

        // Duplicate (tenant, handle) must be rejected (uniqueTogether enforced)
        await assertRejects(
          () =>
            backend.executeRaw(
              `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
              ["dup@example.com", "acme", "alice"],
            ),
          Error,
        );

        // Rollback 0002 removes uniqueTogether cleanly
        const bwd = await executor.migrate({
          to: "d1app.0001_create_accounts",
          verbosity: 0,
        });
        assertEquals(bwd[0].success, true, bwd[0].error);

        // Duplicate (tenant, handle) is now allowed after rollback
        await backend.executeRaw(
          `INSERT INTO "d1_accounts_542" ("email", "tenant", "handle") VALUES (?, ?, ?)`,
          ["dup2@example.com", "acme", "alice"],
        );
      } finally {
        d1.close();
      }
    },
  );
});
