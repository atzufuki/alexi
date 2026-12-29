/**
 * Tests for MakemigrationsCommand generated migration output
 *
 * Verifies that `MakemigrationsCommand` generates runnable TypeScript
 * migrations with snapshot models, executable `forwards()` calls using
 * `deprecateModel` / `deprecateField`, and auto-reversal comments referencing
 * `restoreModel` / `restoreField` (never the old `undeprecate` terminology).
 *
 * @module @alexi/core/tests/makemigrations_scaffold_test
 */

import {
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { MakemigrationsCommand } from "../management/commands/makemigrations.ts";
import { AutoField, CharField, Model, type ModelMeta } from "../db/mod.ts";
import { ModelState, ProjectState } from "../db/migrations/mod.ts";

// =============================================================================
// Test Models
// =============================================================================

class Article extends Model {
  static override meta: ModelMeta = { dbTable: "articles" };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
}

class ArticleWithLegacy extends Model {
  static override meta: ModelMeta = { dbTable: "articles" };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  legacy = new CharField({ maxLength: 100 });
}
Object.defineProperty(ArticleWithLegacy, "name", { value: "Article" });

// =============================================================================
// Helpers
// =============================================================================

async function runDryRun(
  models: Array<new () => Model>,
  fromState: ProjectState,
  extraArgs: Record<string, unknown> = {},
): Promise<{ exitCode: number; output: string }> {
  const logs: string[] = [];
  const command = new MakemigrationsCommand();
  command.setModels(new Map([["blog", models]]));
  command.setMigrationState(fromState);
  command.setConsole({
    log: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
  });

  const result = await command.handle({
    args: {
      _: [],
      app: "blog",
      check: false,
      empty: false,
      "dry-run": true,
      ...extraArgs,
    },
    rawArgs: [],
    debug: false,
  });

  return { exitCode: result.exitCode, output: logs.join("\n") };
}

// =============================================================================
// Tests
// =============================================================================

Deno.test(
  "makemigrations: generates runnable createModel migration with snapshot model",
  async () => {
    const { exitCode, output } = await runDryRun(
      [Article],
      ProjectState.empty(),
    );
    assertEquals(exitCode, 0);
    assertStringIncludes(output, "class Article extends Model {");
    assertStringIncludes(output, 'dbTable: "articles"');
    assertStringIncludes(output, "await schema.createModel(Article);");
    assertStringIncludes(output, "restoreModel");
    assertStringIncludes(output, "restoreField");
    // Must NOT throw "Migration not implemented" or contain old undeprecate terminology
    assertMatch(output, /^(?!.*Migration not implemented)[\s\S]*$/);
    assertMatch(output, /^(?!.*undeprecate)[\s\S]*$/);
  },
);

Deno.test(
  "makemigrations: generates runnable deprecateModel for delete_model",
  async () => {
    const fromState = ProjectState.empty().withAddedModel(
      ModelState.fromModel(Article, "blog"),
    );
    const { exitCode, output } = await runDryRun([], fromState);
    assertEquals(exitCode, 0);
    assertStringIncludes(output, "await schema.deprecateModel(Article);");
    assertStringIncludes(output, "restoreModel");
  },
);

Deno.test(
  "makemigrations: generates runnable deprecateField for remove_field",
  async () => {
    const fromState = ProjectState.empty().withAddedModel(
      ModelState.fromModel(ArticleWithLegacy, "blog"),
    );
    const { exitCode, output } = await runDryRun([Article], fromState);
    assertEquals(exitCode, 0);
    assertStringIncludes(
      output,
      'await schema.deprecateField(Article, "legacy");',
    );
    assertStringIncludes(output, "restoreField");
  },
);

Deno.test(
  "makemigrations: --empty generates clean runnable empty migration skeleton",
  async () => {
    const { exitCode, output } = await runDryRun([], ProjectState.empty(), {
      empty: true,
    });
    assertEquals(exitCode, 0);
    assertStringIncludes(
      output,
      "async forwards(schema: MigrationSchemaEditor): Promise<void>",
    );
    assertMatch(output, /^(?!.*Migration not implemented)[\s\S]*$/);
  },
);

Deno.test(
  "makemigrations: discovers src/<app>/migrations and generates 0002 there",
  async () => {
    const tmpDir = await Deno.makeTempDir({ prefix: "alexi_src_app_mig_" });
    try {
      const appDir = `${tmpDir}/src/blog`;
      const migrationsDir = `${appDir}/migrations`;
      await Deno.mkdir(migrationsDir, { recursive: true });

      const coreDbUrl = new URL("../db/mod.ts", import.meta.url).href;
      const coreMigrationsUrl =
        new URL("../db/migrations/mod.ts", import.meta.url).href;

      await Deno.writeTextFile(
        `${migrationsDir}/0001_init.ts`,
        `import { Migration } from "${coreMigrationsUrl}";
import type { MigrationDependency, MigrationSchemaEditor } from "${coreMigrationsUrl}";
import { AutoField, CharField, Model } from "${coreDbUrl}";

class Article extends Model {
  static override meta = { dbTable: "articles" };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
}

export default class Migration0001Init extends Migration {
  readonly name: string = "0001_init";
  override dependencies: MigrationDependency[] = [];

  async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(Article);
  }
}
`,
      );

      await Deno.writeTextFile(
        `${appDir}/models.ts`,
        `import { AutoField, CharField, Model } from "${coreDbUrl}";

export class Article extends Model {
  static override meta = { dbTable: "articles" };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  summary = new CharField({ maxLength: 500, blank: true });
}
`,
      );

      // 1. With app label: writes 0002 into src/blog/migrations/
      const logs: string[] = [];
      const command = new MakemigrationsCommand();
      command.setConsole({
        log: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      });

      const res = await command.handle({
        args: {
          _: [],
          app: "blog",
          check: false,
          empty: false,
          "dry-run": false,
          "migrations-dir": tmpDir,
        },
        rawArgs: [],
        debug: false,
      });

      assertEquals(res.exitCode, 0, logs.join("\n"));

      const entries: string[] = [];
      for await (const entry of Deno.readDir(migrationsDir)) {
        if (entry.isFile) entries.push(entry.name);
      }
      entries.sort();

      assertEquals(entries.length, 2, `Expected 2 migrations, got ${entries}`);
      assertEquals(entries[0], "0001_init.ts");
      assertMatch(entries[1], /^0002_.*\.ts$/);

      const mig2 = await Deno.readTextFile(`${migrationsDir}/${entries[1]}`);
      assertStringIncludes(mig2, '["0001_init"]');
      assertStringIncludes(
        mig2,
        'await schema.addField(Article, "summary", new CharField({ maxLength: 500, blank: true }));',
      );
      assertMatch(mig2, /^(?!.*createModel\(Article\))[\s\S]*$/);

      // Ensure no duplicate blog/migrations/ directory was created at root
      let rootBlogExists = true;
      try {
        await Deno.stat(`${tmpDir}/blog`);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          rootBlogExists = false;
        } else {
          throw error;
        }
      }
      assertEquals(rootBlogExists, false);

      // 2. Without app label (--check): discovers src/blog/models.ts and
      //    src/blog/migrations/ and reports 0 unmigrated changes
      const checkLogs: string[] = [];
      const checkCommand = new MakemigrationsCommand();
      checkCommand.setConsole({
        log: (...a: unknown[]) => checkLogs.push(a.map(String).join(" ")),
        error: (...a: unknown[]) => checkLogs.push(a.map(String).join(" ")),
        warn: (...a: unknown[]) => checkLogs.push(a.map(String).join(" ")),
        info: (...a: unknown[]) => checkLogs.push(a.map(String).join(" ")),
      });

      const checkRes = await checkCommand.handle({
        args: {
          _: [],
          check: true,
          empty: false,
          "dry-run": false,
          "migrations-dir": tmpDir,
        },
        rawArgs: [],
        debug: false,
      });

      assertEquals(checkRes.exitCode, 0, checkLogs.join("\n"));
      assertStringIncludes(checkLogs.join("\n"), "No changes detected.");
    } finally {
      await Deno.remove(tmpDir, { recursive: true });
    }
  },
);

Deno.test(
  "makemigrations: creates initial migration inside src/<app>/migrations when src/<app>/ exists",
  async () => {
    const tmpDir = await Deno.makeTempDir({ prefix: "alexi_src_app_init_" });
    try {
      const appDir = `${tmpDir}/src/notes`;
      await Deno.mkdir(appDir, { recursive: true });

      const coreDbUrl = new URL("../db/mod.ts", import.meta.url).href;
      await Deno.writeTextFile(
        `${appDir}/models.ts`,
        `import { AutoField, CharField, Model } from "${coreDbUrl}";

export class Note extends Model {
  static override meta = { dbTable: "notes" };
  id = new AutoField({ primaryKey: true });
  body = new CharField({ maxLength: 500 });
}
`,
      );

      const logs: string[] = [];
      const command = new MakemigrationsCommand();
      command.setConsole({
        log: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
        info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
      });

      const res = await command.handle({
        args: {
          _: [],
          app: "notes",
          check: false,
          empty: false,
          "dry-run": false,
          "migrations-dir": tmpDir,
        },
        rawArgs: [],
        debug: false,
      });

      assertEquals(res.exitCode, 0, logs.join("\n"));

      const expectedPath = `${appDir}/migrations/0001_initial.ts`;
      const content = await Deno.readTextFile(expectedPath);
      assertStringIncludes(content, "await schema.createModel(Note);");

      let rootNotesExists = true;
      try {
        await Deno.stat(`${tmpDir}/notes`);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          rootNotesExists = false;
        } else {
          throw error;
        }
      }
      assertEquals(rootNotesExists, false);
    } finally {
      await Deno.remove(tmpDir, { recursive: true });
    }
  },
);
