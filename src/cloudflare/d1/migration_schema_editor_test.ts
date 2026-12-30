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
    // Simulate real Cloudflare D1: PRAGMA foreign_keys = OFF is ignored and
    // foreign key enforcement remains active on every statement/batch.
    if (/^\s*PRAGMA\s+foreign_keys\s*=\s*(OFF|0|FALSE)\b/i.test(this.sql)) {
      return {
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      };
    }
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
    if (/^PRAGMA\s+foreign_keys\s*=\s*(OFF|0|FALSE)\b/i.test(trimmed)) {
      return {
        results: [],
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      };
    }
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
    // Real Cloudflare D1 enforces foreign keys inside every db.batch()
    this._sqlite.exec("PRAGMA foreign_keys = ON");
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

  await t.step(
    "fix #551: D1 parent-table rebuild fails closed before DROP TABLE to prevent ON DELETE CASCADE / SET NULL / SET DEFAULT data loss",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({ database: d1, name: "d1-551-fk" });

        class Org551 extends Model {
          id = new AutoField({ primaryKey: true });
          slug = new CharField({ maxLength: 60, unique: true });

          static objects = new Manager(Org551);
          static override meta = { dbTable: "d1_orgs_551" };
        }

        class Member551 extends Model {
          id = new AutoField({ primaryKey: true });
          name = new CharField({ maxLength: 100 });
          org = new ForeignKey<Org551>(Org551, { onDelete: OnDelete.CASCADE });

          static objects = new Manager(Member551);
          static override meta = { dbTable: "d1_members_551" };
        }

        class Note551 extends Model {
          id = new AutoField({ primaryKey: true });
          body = new CharField({ maxLength: 200 });
          org = new ForeignKey<Org551>(Org551, {
            onDelete: OnDelete.SET_NULL,
            null: true,
          });

          static objects = new Manager(Note551);
          static override meta = { dbTable: "d1_notes_551" };
        }

        class Mig1 extends Migration {
          name = "d1fk.0001_init";
          override dependencies = [];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.createModel(Org551);
            await schema.createModel(Member551);
            await schema.createModel(Note551);
          }
        }

        class Mig2AlterParent extends Migration {
          name = "d1fk.0002_alter_org_slug";
          override dependencies = ["d1fk.0001_init"];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.alterField(
              Org551,
              "slug",
              new CharField({ maxLength: 120, unique: true }),
            );
          }
        }

        const loader = new MigrationLoader();
        loader.register(new Mig1(), "d1fk");
        loader.register(new Mig2AlterParent(), "d1fk");
        const executor = new MigrationExecutor(backend, loader);

        const r1 = await executor.migrate({
          to: "d1fk.0001_init",
          verbosity: 0,
        });
        assertEquals(r1[0].success, true, r1[0].error);

        // Also add a SET DEFAULT referencing table
        await backend.executeRaw(
          `CREATE TABLE "d1_tags_551" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "org_id" INTEGER DEFAULT 1 REFERENCES "d1_orgs_551"("id") ON DELETE SET DEFAULT
          )`,
        );

        await backend.executeRaw(
          `INSERT INTO "d1_orgs_551" ("id", "slug") VALUES (1, 'acme')`,
        );
        await backend.executeRaw(
          `INSERT INTO "d1_members_551" ("name", "org_id") VALUES ('Alice', 1)`,
        );
        await backend.executeRaw(
          `INSERT INTO "d1_notes_551" ("body", "org_id") VALUES ('Keep me', 1)`,
        );
        await backend.executeRaw(
          `INSERT INTO "d1_tags_551" ("org_id") VALUES (1)`,
        );

        // Attempting to rebuild parent table on D1 must FAIL CLOSED before DROP TABLE
        const r2 = await executor.migrate({ verbosity: 0 });
        assertEquals(r2.length, 1);
        assertEquals(
          r2[0].success,
          false,
          "Parent-table rebuild on D1 must fail closed when destructive child FKs exist",
        );
        assertEquals(
          r2[0].error?.includes("ON DELETE CASCADE"),
          true,
          `Expected error to report ON DELETE CASCADE, got: ${r2[0].error}`,
        );
        assertEquals(
          r2[0].error?.includes("ON DELETE SET NULL"),
          true,
          `Expected error to report ON DELETE SET NULL, got: ${r2[0].error}`,
        );
        assertEquals(
          r2[0].error?.includes("ON DELETE SET DEFAULT"),
          true,
          `Expected error to report ON DELETE SET DEFAULT, got: ${r2[0].error}`,
        );

        // Zero child rows deleted or mutated!
        const members = await backend.executeRaw<
          { name: string; org_id: number }
        >(
          `SELECT "name", "org_id" FROM "d1_members_551"`,
        );
        assertEquals(members.length, 1);
        assertEquals(members[0].name, "Alice");
        assertEquals(members[0].org_id, 1);

        const notes = await backend.executeRaw<
          { body: string; org_id: number | null }
        >(
          `SELECT "body", "org_id" FROM "d1_notes_551"`,
        );
        assertEquals(notes.length, 1);
        assertEquals(notes[0].org_id, 1);

        const tags = await backend.executeRaw<{ org_id: number }>(
          `SELECT "org_id" FROM "d1_tags_551"`,
        );
        assertEquals(tags.length, 1);
        assertEquals(tags[0].org_id, 1);

        // Parent table must remain completely untouched
        assertEquals(
          await backend.tableExists("_alexi_rebuild_d1_orgs_551"),
          false,
        );

        // alterUniqueTogether on the parent table must also fail closed
        const editor = backend.getMigrationSchemaEditor();
        await assertRejects(
          () => editor.alterUniqueTogether("d1_orgs_551", [], [["slug"]]),
          Error,
          "ON DELETE CASCADE",
        );
        const membersAfterUT = await backend.executeRaw(
          `SELECT * FROM "d1_members_551"`,
        );
        assertEquals(membersAfterUT.length, 1);
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "fix #551: D1 alterField rollback restores original NOT NULL and UNIQUE constraints",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({ database: d1, name: "d1-551-rb" });

        class UserD1 extends Model {
          id = new AutoField({ primaryKey: true });
          email = new CharField({ maxLength: 100, unique: true });

          static objects = new Manager(UserD1);
          static override meta = { dbTable: "d1_users_551" };
        }

        class Mig1 extends Migration {
          name = "d1rb.0001_init";
          override dependencies = [];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.createModel(UserD1);
          }
        }

        class Mig2Relax extends Migration {
          name = "d1rb.0002_relax_email";
          override dependencies = ["d1rb.0001_init"];
          async forwards(schema: MigrationSchemaEditor): Promise<void> {
            await schema.alterField(
              UserD1,
              "email",
              new CharField({ maxLength: 320, null: true, unique: false }),
            );
          }
        }

        const loader = new MigrationLoader();
        loader.register(new Mig1(), "d1rb");
        loader.register(new Mig2Relax(), "d1rb");
        const executor = new MigrationExecutor(backend, loader);

        await executor.migrate({ to: "d1rb.0001_init", verbosity: 0 });
        await backend.executeRaw(
          `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
          ["alice@example.com"],
        );

        // Apply 0002 (relaxes NOT NULL and UNIQUE)
        const fwd = await executor.migrate({ verbosity: 0 });
        assertEquals(fwd[0].success, true, fwd[0].error);

        // During 0002, duplicate and NULL inserts are allowed
        await backend.executeRaw(
          `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
          ["alice@example.com"],
        );
        await backend.executeRaw(
          `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
          [null],
        );

        // Rollback must fail while violating rows exist (constraints are restored!)
        const failedRollback = await executor.migrate({
          to: "d1rb.0001_init",
          verbosity: 0,
        });
        assertEquals(failedRollback[0].success, false);

        // Remove violating rows, leaving only clean data + a valid post-migration row
        await backend.executeRaw(
          `DELETE FROM "d1_users_551" WHERE "id" > 1`,
        );
        await backend.executeRaw(
          `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
          ["bob@example.com"],
        );

        // Rollback 0002 -> 0001 now succeeds
        const bwd = await executor.migrate({
          to: "d1rb.0001_init",
          verbosity: 0,
        });
        assertEquals(bwd[0].success, true, bwd[0].error);

        // Both pre- and post-migration rows are preserved
        const rows = await backend.executeRaw<{ email: string }>(
          `SELECT "email" FROM "d1_users_551" ORDER BY "id" ASC`,
        );
        assertEquals(rows.map((r) => r.email), [
          "alice@example.com",
          "bob@example.com",
        ]);

        // Original UNIQUE constraint must reject duplicates again
        await assertRejects(
          () =>
            backend.executeRaw(
              `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
              ["alice@example.com"],
            ),
          Error,
        );

        // Original NOT NULL constraint must reject NULL again
        await assertRejects(
          () =>
            backend.executeRaw(
              `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
              [null],
            ),
          Error,
        );

        // Valid distinct non-null insert still succeeds
        await backend.executeRaw(
          `INSERT INTO "d1_users_551" ("email") VALUES (?)`,
          ["carol@example.com"],
        );
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "fix #559: D1 rebuild checks tables matching _cf_% / sqlite_% SQL wildcards and excludes only literal prefixes",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({
          database: d1,
          name: "d1-559-wildcard",
        });
        const editor = backend.getMigrationSchemaEditor();

        const actions: Array<{
          action: "CASCADE" | "SET NULL" | "SET DEFAULT";
          childTable: string;
        }> = [
          { action: "CASCADE", childTable: "acf_items" },
          { action: "SET NULL", childTable: "xcf_orders" },
          { action: "SET DEFAULT", childTable: "sqlitex_links" },
        ];

        for (const { action, childTable } of actions) {
          const parentTable = `d1_parent_wc_${childTable}`;
          await backend.executeRaw(
            `CREATE TABLE "${parentTable}" (
              "id" INTEGER PRIMARY KEY AUTOINCREMENT,
              "slug" VARCHAR(60) NOT NULL UNIQUE
            )`,
          );
          await backend.executeRaw(
            `CREATE TABLE "${childTable}" (
              "id" INTEGER PRIMARY KEY AUTOINCREMENT,
              "parent_id" INTEGER DEFAULT 1 REFERENCES "${parentTable}"("id") ON DELETE ${action}
            )`,
          );
          await backend.executeRaw(
            `INSERT INTO "${parentTable}" ("id", "slug") VALUES (1, 'acme')`,
          );
          await backend.executeRaw(
            `INSERT INTO "${childTable}" ("parent_id") VALUES (1)`,
          );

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

          const rows = await backend.executeRaw<{ parent_id: number }>(
            `SELECT "parent_id" FROM "${childTable}"`,
          );
          assertEquals(rows.length, 1);
          assertEquals(rows[0].parent_id, 1);
          assertEquals(
            await backend.tableExists(`_alexi_rebuild_${parentTable}`),
            false,
          );
        }

        // Literal _cf_ prefixed internal table must remain excluded
        await backend.executeRaw(
          `CREATE TABLE "d1_parent_cf_lit" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "slug" VARCHAR(60) NOT NULL UNIQUE
          )`,
        );
        await backend.executeRaw(
          `CREATE TABLE "_cf_internal_559" (
            "id" INTEGER PRIMARY KEY AUTOINCREMENT,
            "parent_id" INTEGER REFERENCES "d1_parent_cf_lit"("id") ON DELETE CASCADE
          )`,
        );
        await editor.alterFieldWithDeprecation!(
          "d1_parent_cf_lit",
          "slug",
          "_deprecated_0002_slug",
          new CharField({ maxLength: 120, unique: true }),
        );
        assertEquals(await backend.tableExists("d1_parent_cf_lit"), true);
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "fix #559: D1 rebuild fails closed for self-referencing tables with CASCADE, SET NULL, and SET DEFAULT",
    async () => {
      const d1 = new MockD1DB();
      try {
        const backend = new D1Backend({ database: d1, name: "d1-559-self" });
        const editor = backend.getMigrationSchemaEditor();

        const actions: Array<"CASCADE" | "SET NULL" | "SET DEFAULT"> = [
          "CASCADE",
          "SET NULL",
          "SET DEFAULT",
        ];

        for (const [idx, action] of actions.entries()) {
          const tableName = `d1_self_559_${idx}`;
          await backend.executeRaw(
            `CREATE TABLE "${tableName}" (
              "id" INTEGER PRIMARY KEY AUTOINCREMENT,
              "label" VARCHAR(60) NOT NULL UNIQUE,
              "parent_id" INTEGER DEFAULT 1 REFERENCES "${tableName}"("id") ON DELETE ${action}
            )`,
          );
          await backend.executeRaw(
            `INSERT INTO "${tableName}" ("id", "label", "parent_id") VALUES (1, 'root', NULL)`,
          );
          await backend.executeRaw(
            `INSERT INTO "${tableName}" ("id", "label", "parent_id") VALUES (2, 'child', 1)`,
          );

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

          const rows = await backend.executeRaw<
            { id: number; label: string; parent_id: number | null }
          >(
            `SELECT "id", "label", "parent_id" FROM "${tableName}" ORDER BY "id"`,
          );
          assertEquals(rows.length, 2);
          assertEquals(rows[1].label, "child");
          assertEquals(rows[1].parent_id, 1);
          assertEquals(
            await backend.tableExists(`_alexi_rebuild_${tableName}`),
            false,
          );
        }
      } finally {
        d1.close();
      }
    },
  );

  await t.step(
    "D1SchemaEditor emits DESC for descending and mixed-direction indexes",
    async () => {
      class D1DescEntry extends Model {
        id = new AutoField({ primaryKey: true });
        account = new CharField({ maxLength: 64 });
        documentDate = new CharField({
          maxLength: 32,
          dbColumn: "document_date",
        });
        createdAt = new CharField({ maxLength: 32, dbColumn: "created_at" });

        static objects = new Manager(D1DescEntry);
        static override meta = {
          dbTable: "d1_desc_entries",
          indexes: [
            { fields: ["-createdAt"] },
            { fields: ["account", "-documentDate"], name: "idx_d1_acct_doc" },
          ],
        };
      }

      const d1 = new MockD1DB();
      try {
        const dryEditor = new D1SchemaEditor(d1, { dryRun: true });
        await dryEditor.createTable(D1DescEntry);
        await dryEditor.createIndex(D1DescEntry, ["-account"], {
          unique: true,
        });
        const drySql = dryEditor.getGeneratedSQL().map((s) => s.sql);
        assertEquals(
          drySql.some((s) =>
            s.includes(
              'CREATE INDEX IF NOT EXISTS "idx_d1_desc_entries_created_at_desc" ON "d1_desc_entries" ("created_at" DESC)',
            )
          ),
          true,
        );
        assertEquals(
          drySql.some((s) =>
            s.includes(
              'CREATE INDEX IF NOT EXISTS "idx_d1_acct_doc" ON "d1_desc_entries" ("account", "document_date" DESC)',
            )
          ),
          true,
        );
        assertEquals(
          drySql.some((s) =>
            s.includes(
              'CREATE UNIQUE INDEX IF NOT EXISTS "idx_d1_desc_entries_account_desc" ON "d1_desc_entries" ("account" DESC)',
            )
          ),
          true,
        );

        const liveEditor = new D1SchemaEditor(d1);
        await liveEditor.createTable(D1DescEntry);
        const info = await d1.prepare(`PRAGMA index_xinfo("idx_d1_acct_doc")`)
          .all<{ name: string | null; desc: number; key: number }>();
        assertEquals(
          info.results
            .filter((c) => c.key === 1)
            .map((c) => ({ name: c.name, desc: c.desc })),
          [
            { name: "account", desc: 0 },
            { name: "document_date", desc: 1 },
          ],
        );
      } finally {
        d1.close();
      }
    },
  );
});
