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
