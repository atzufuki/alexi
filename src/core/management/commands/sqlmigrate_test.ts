/**
 * Regression tests for the `sqlmigrate` management command and its fallback
 * `DryRunSchemaEditor`.
 *
 * @module
 */

import { assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { SqlmigrateCommand } from "./sqlmigrate.ts";
import { resetConfiguration } from "../settings_utils.ts";
import type { CommandOptions, IConsole } from "../types.ts";
import { reset as resetDb } from "../../db/mod.ts";

class MockConsole implements IConsole {
  logs: string[] = [];
  errors: string[] = [];
  infos: string[] = [];
  warns: string[] = [];

  log(...args: unknown[]): void {
    this.logs.push(args.map(String).join(" "));
  }
  error(...args: unknown[]): void {
    this.errors.push(args.map(String).join(" "));
  }
  info(...args: unknown[]): void {
    this.infos.push(args.map(String).join(" "));
  }
  warn(...args: unknown[]): void {
    this.warns.push(args.map(String).join(" "));
  }
}

function makeOptions(args: Record<string, unknown>): CommandOptions {
  return {
    args: { _: [], ...args },
    rawArgs: [],
    debug: false,
  };
}

Deno.test(
  "sqlmigrate: DryRunSchemaEditor emits valid SQL for descending and mixed-direction indexes",
  async () => {
    const tmpDir = await Deno.makeTempDir({ prefix: "alexi_sqlmigrate_test_" });
    const dbModUrl = new URL("../../db/mod.ts", import.meta.url).href;
    const migrationsModUrl = new URL(
      "../../db/migrations/mod.ts",
      import.meta.url,
    ).href;

    try {
      // Settings module registering a minimal DatabaseBackend without
      // getMigrationSchemaEditor() so SqlmigrateCommand uses DryRunSchemaEditor.
      const settingsPath = join(tmpDir, "settings.ts");
      await Deno.writeTextFile(
        settingsPath,
        `import { DatabaseBackend } from ${JSON.stringify(dbModUrl)};

class MinimalDryRunBackend extends DatabaseBackend {
  constructor() {
    super({ engine: "stub", name: "stub" });
  }
  async connect() { this._connected = true; }
  async disconnect() { this._connected = false; }
  async execute() { return []; }
  async executeRaw() { return []; }
  async insert() { return {}; }
  async update() {}
  async partialUpdate() {}
  async delete() {}
  async deleteById() {}
  async getById() { return null; }
  async existsById() { return false; }
  async bulkInsert() { return []; }
  async bulkUpdate() { return 0; }
  async updateMany() { return 0; }
  async deleteMany() { return 0; }
  async count() { return 0; }
  async aggregate() { return {}; }
  async beginTransaction() {
    return { commit: async () => {}, rollback: async () => {}, isActive: true };
  }
  getSchemaEditor() { return {}; }
  async tableExists() { return false; }
  compile() { return { operation: {}, params: [] }; }
  protected async executeSimpleFilter() { return []; }
}

export const DATABASES = {
  default: new MinimalDryRunBackend(),
};
`,
      );

      // Migration with single descending, mixed-direction, and custom-named
      // unique partial descending indexes.
      const migrationsDir = join(tmpDir, "apps", "ledger", "migrations");
      await Deno.mkdir(migrationsDir, { recursive: true });
      const migrationPath = join(migrationsDir, "0001_desc_indexes.ts");
      await Deno.writeTextFile(
        migrationPath,
        `import { AutoField, CharField, DateTimeField, Model } from ${
          JSON.stringify(dbModUrl)
        };
import { Migration, type MigrationSchemaEditor } from ${
          JSON.stringify(migrationsModUrl)
        };

class Post extends Model {
  static override meta = { dbTable: "posts" };
  id = new AutoField({ primaryKey: true });
  created_at = new DateTimeField();
}

class Entry extends Model {
  static override meta = { dbTable: "entries" };
  id = new AutoField({ primaryKey: true });
  account = new CharField({ maxLength: 64 });
  document_date = new DateTimeField();
}

export default class Migration0001 extends Migration {
  name = "0001_desc_indexes";
  dependencies = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createIndex(Post, ["-created_at"]);
    await schema.createIndex(Entry, ["account", "-document_date"]);
    await schema.createIndex(Entry, ["account", "-document_date"], {
      name: "idx_entries_acct_date",
      unique: true,
      where: "deleted_at IS NULL",
    });
  }

  async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.dropIndex(Entry, "idx_entries_acct_date");
    await schema.dropIndex(Entry, "idx_entries_account_document_date_desc");
    await schema.dropIndex(Post, "idx_posts_created_at_desc");
  }
}
`,
      );

      const cmd = new SqlmigrateCommand();
      const forwardOut = new MockConsole();
      cmd.setConsole(forwardOut);

      const forwardResult = await cmd.handle(
        makeOptions({
          settings: settingsPath,
          app: "ledger",
          migration: "0001",
          backwards: false,
          "migrations-dir": tmpDir,
          "no-color": true,
        }),
      );

      assertEquals(forwardResult.exitCode, 0, forwardOut.errors.join("\n"));
      const forwardOutput = forwardOut.logs.join("\n");

      assertStringIncludes(
        forwardOutput,
        'CREATE INDEX IF NOT EXISTS "idx_posts_created_at_desc" ON "posts" ("created_at" DESC);',
      );
      assertStringIncludes(
        forwardOutput,
        'CREATE INDEX IF NOT EXISTS "idx_entries_account_document_date_desc" ON "entries" ("account", "document_date" DESC);',
      );
      assertStringIncludes(
        forwardOutput,
        'CREATE UNIQUE INDEX IF NOT EXISTS "idx_entries_acct_date" ON "entries" ("account", "document_date" DESC) WHERE deleted_at IS NULL;',
      );
      assertFalse(
        forwardOutput.includes('"-created_at"'),
        "should not quote raw descending prefix",
      );
      assertFalse(
        forwardOutput.includes("idx_posts_-created_at"),
        "should not include raw '-' in default index name",
      );

      // Verify backwards SQL uses the matching _desc index names
      const backwardOut = new MockConsole();
      cmd.setConsole(backwardOut);

      const backwardResult = await cmd.handle(
        makeOptions({
          settings: settingsPath,
          app: "ledger",
          migration: "0001",
          backwards: true,
          "migrations-dir": tmpDir,
          "no-color": true,
        }),
      );

      assertEquals(backwardResult.exitCode, 0, backwardOut.errors.join("\n"));
      const backwardOutput = backwardOut.logs.join("\n");
      assertStringIncludes(
        backwardOutput,
        'DROP INDEX IF EXISTS "idx_entries_acct_date";',
      );
      assertStringIncludes(
        backwardOutput,
        'DROP INDEX IF EXISTS "idx_entries_account_document_date_desc";',
      );
      assertStringIncludes(
        backwardOutput,
        'DROP INDEX IF EXISTS "idx_posts_created_at_desc";',
      );
    } finally {
      await resetDb();
      resetConfiguration();
      await Deno.remove(tmpDir, { recursive: true });
    }
  },
);
