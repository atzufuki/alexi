/**
 * Tests for PostgresMigrationSchemaEditor
 *
 * Runs in `dryRun` mode — no real database connection required.
 * Verifies that `FileField` and `ImageField` produce `VARCHAR(500)` columns
 * in the generated `CREATE TABLE` SQL (regression test for #435).
 *
 * @module
 */

import { assertMatch, assertStringIncludes } from "jsr:@std/assert@1";
import type { Pool } from "npm:pg@8";
import { PostgresMigrationSchemaEditor } from "./migration_schema_editor.ts";
import {
  AutoField,
  FileField,
  ImageField,
  Manager,
  Model,
} from "@alexi/core/db";

// Minimal stub — never called in dryRun mode.
const stubPool = null as unknown as Pool;

function makeEditor(): PostgresMigrationSchemaEditor {
  return new PostgresMigrationSchemaEditor(stubPool, { dryRun: true });
}

// ---------------------------------------------------------------------------
// Snapshot model with FileField and ImageField
// ---------------------------------------------------------------------------

class DocumentModel extends Model {
  static override meta = { dbTable: "documents" };
  id = new AutoField({ primaryKey: true });
  attachment = new FileField({ uploadTo: "attachments/" });
  thumbnail = new ImageField({ uploadTo: "thumbnails/" });

  static objects = new Manager(DocumentModel);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test(
  "PostgresMigrationSchemaEditor: FileField maps to VARCHAR(500)",
  async () => {
    const editor = makeEditor();
    await editor.createTable(DocumentModel);

    const [stmt] = editor.getGeneratedSQL();
    assertStringIncludes(
      stmt.sql,
      `"attachment" VARCHAR(500)`,
      "FileField column should be VARCHAR(500)",
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: ImageField maps to VARCHAR(500)",
  async () => {
    const editor = makeEditor();
    await editor.createTable(DocumentModel);

    const [stmt] = editor.getGeneratedSQL();
    assertStringIncludes(
      stmt.sql,
      `"thumbnail" VARCHAR(500)`,
      "ImageField column should be VARCHAR(500)",
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: CREATE TABLE includes both file columns",
  async () => {
    const editor = makeEditor();
    await editor.createTable(DocumentModel);

    const [stmt] = editor.getGeneratedSQL();
    // Both columns must appear in the same CREATE TABLE statement
    assertMatch(
      stmt.sql,
      /CREATE TABLE IF NOT EXISTS "public"\."documents"/,
    );
    assertStringIncludes(stmt.sql, `"attachment" VARCHAR(500)`);
    assertStringIncludes(stmt.sql, `"thumbnail" VARCHAR(500)`);
  },
);

// ---------------------------------------------------------------------------
// fix #542 — alterFieldWithDeprecation & alterUniqueTogether
// ---------------------------------------------------------------------------

import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  CharField,
  type DatabaseBackend,
  ForeignKey,
  OnDelete,
} from "@alexi/core/db";
import { MigrationSchemaEditor } from "@alexi/core/db/migrations";

Deno.test(
  "PostgresMigrationSchemaEditor: alterFieldWithDeprecation relaxes deprecated column and restores NOT NULL + UNIQUE (dryRun)",
  async () => {
    const editor = makeEditor();
    await editor.alterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
      new CharField({ maxLength: 320, unique: true }),
    );

    const sqls = editor.getGeneratedSQL().map((s) => s.sql);

    // 1. Temp column staged without NOT NULL or UNIQUE
    assertEquals(
      sqls.some((s) =>
        s ===
          `ALTER TABLE "public"."users" ADD COLUMN "_temp_email" VARCHAR(320)`
      ),
      true,
      `Expected nullable/non-unique temp column DDL, got:\n${sqls.join("\n")}`,
    );

    // 2. Data copied from original column
    assertEquals(
      sqls.some((s) =>
        s === `UPDATE "public"."users" SET "_temp_email" = "email"`
      ),
      true,
    );

    // 3. Old column renamed to deprecated and its NOT NULL / UNIQUE dropped
    assertEquals(
      sqls.some((s) =>
        s ===
          `ALTER TABLE "public"."users" RENAME COLUMN "email" TO "_deprecated_0002_email"`
      ),
      true,
    );
    assertEquals(
      sqls.some((s) =>
        s ===
          `ALTER TABLE "public"."users" ALTER COLUMN "_deprecated_0002_email" DROP NOT NULL`
      ),
      true,
    );
    assertEquals(
      sqls.some((s) => s.includes(`DROP CONSTRAINT IF EXISTS`)),
      true,
    );

    // 4. Temp column renamed to email, then NOT NULL and UNIQUE restored
    const renameTempIdx = sqls.findIndex((s) =>
      s ===
        `ALTER TABLE "public"."users" RENAME COLUMN "_temp_email" TO "email"`
    );
    const setNotNullIdx = sqls.findIndex((s) =>
      s ===
        `ALTER TABLE "public"."users" ALTER COLUMN "email" SET NOT NULL`
    );
    const addUniqueIdx = sqls.findIndex((s) =>
      s ===
        `ALTER TABLE "public"."users" ADD CONSTRAINT "uniq_users_email" UNIQUE ("email")`
    );
    assertEquals(renameTempIdx >= 0, true);
    assertEquals(setNotNullIdx > renameTempIdx, true);
    assertEquals(addUniqueIdx > renameTempIdx, true);
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: alterFieldWithDeprecation discovers and drops live pg_constraint unique constraints",
  async () => {
    const executed: string[] = [];
    const mockPool = {
      async query(sql: string, _params?: unknown[]) {
        await Promise.resolve();
        executed.push(sql);
        if (sql.includes("FROM information_schema.columns")) {
          return { rows: [{ exists: false }] };
        }
        if (sql.includes("FROM pg_constraint")) {
          return { rows: [{ conname: "users_email_key" }] };
        }
        return { rows: [] };
      },
    };

    const editor = new PostgresMigrationSchemaEditor(mockPool);
    await editor.alterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
      new CharField({ maxLength: 320, unique: true }),
    );

    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."users" DROP CONSTRAINT IF EXISTS "users_email_key"`
      ),
      true,
      `Expected discovered unique constraint to be dropped, got:\n${
        executed.join("\n")
      }`,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."users" ALTER COLUMN "email" SET NOT NULL`
      ),
      true,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."users" ADD CONSTRAINT "uniq_users_email" UNIQUE ("email")`
      ),
      true,
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: alterUniqueTogether drops removed constraints and adds new ones",
  async () => {
    const executed: string[] = [];
    const mockPool = {
      async query(sql: string, _params?: unknown[]) {
        await Promise.resolve();
        executed.push(sql);
        if (sql.includes("FROM pg_constraint")) {
          return {
            rows: [
              {
                conname: "articles_author_id_legacy_key",
                cols: ["author_id", "legacy"],
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const editor = new PostgresMigrationSchemaEditor(mockPool);
    await editor.alterUniqueTogether(
      "articles",
      [["author_id", "legacy"]],
      [["author_id", "slug"]],
    );

    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" DROP CONSTRAINT IF EXISTS "articles_author_id_legacy_key"`
      ),
      true,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" ADD CONSTRAINT "uniq_articles_author_id_slug" UNIQUE ("author_id", "slug")`
      ),
      true,
    );
  },
);

// ---------------------------------------------------------------------------
// PR #547 review — PostgreSQL type-changing alterField rollback & removed FK
// / dbColumn resolution in alterUniqueTogether
// ---------------------------------------------------------------------------

Deno.test(
  "PostgresMigrationSchemaEditor: reverseAlterFieldWithDeprecation skips UPDATE when 0 rows need backfilling (INTEGER -> VARCHAR rollback)",
  async () => {
    const executed: string[] = [];
    const mockPool = {
      async query(sql: string, _params?: unknown[]) {
        await Promise.resolve();
        executed.push(sql);
        if (sql.includes("FROM information_schema.columns")) {
          return { rows: [{ exists: false }] };
        }
        if (sql.includes("AS needs_backfill")) {
          return { rows: [{ needs_backfill: false }] };
        }
        if (sql.includes("FROM pg_constraint")) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const editor = new PostgresMigrationSchemaEditor(mockPool);
    // Simulate widening INTEGER -> VARCHAR(50) forward, then immediately rolling back
    await editor.alterFieldWithDeprecation(
      "items",
      "code",
      "_deprecated_0002_code",
      new CharField({ maxLength: 50 }),
    );
    executed.length = 0;

    await editor.reverseAlterFieldWithDeprecation(
      "items",
      "code",
      "_deprecated_0002_code",
    );

    // Must NOT emit an unconditional UPDATE (would fail PG parse/bind on VARCHAR -> INTEGER)
    assertEquals(
      executed.some((s) => s.trimStart().startsWith("UPDATE ")),
      false,
      `Expected no UPDATE when 0 rows need backfilling, got:\n${
        executed.join("\n")
      }`,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."items" RENAME COLUMN "_deprecated_0002_code" TO "code"`
      ),
      true,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."items" RENAME COLUMN "_bwd_code" TO "_deprecated_0002_code"`
      ),
      true,
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: reverseAlterFieldWithDeprecation casts explicitly when backfilling post-migration rows across different types",
  async () => {
    const executed: string[] = [];
    const mockPool = {
      async query(sql: string, _params?: unknown[]) {
        await Promise.resolve();
        executed.push(sql);
        if (sql.includes("AS needs_backfill")) {
          return { rows: [{ needs_backfill: true }] };
        }
        if (sql.includes("format_type(")) {
          return {
            rows: [
              { name: "_deprecated_0002_code", formatted_type: "integer" },
              { name: "code", formatted_type: "character varying(50)" },
            ],
          };
        }
        if (sql.includes("FROM pg_constraint")) {
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const editor = new PostgresMigrationSchemaEditor(mockPool);
    await editor.reverseAlterFieldWithDeprecation(
      "items",
      "code",
      "_deprecated_0002_code",
    );

    assertEquals(
      executed.some((s) =>
        s ===
          `UPDATE "public"."items" SET "_deprecated_0002_code" = CAST("code" AS integer) WHERE "_deprecated_0002_code" IS NULL AND "code" IS NOT NULL`
      ),
      true,
      `Expected explicit CAST in backfill UPDATE, got:\n${executed.join("\n")}`,
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: reverseAlterFieldWithDeprecation surfaces clear error when post-migration row cannot cast back",
  async () => {
    const mockPool = {
      async query(sql: string, _params?: unknown[]) {
        await Promise.resolve();
        if (sql.includes("AS needs_backfill")) {
          return { rows: [{ needs_backfill: true }] };
        }
        if (sql.includes("format_type(")) {
          return {
            rows: [
              { name: "_deprecated_0002_code", formatted_type: "integer" },
              { name: "code", formatted_type: "character varying(50)" },
            ],
          };
        }
        if (sql.trimStart().startsWith("UPDATE ")) {
          throw new Error(`invalid input syntax for type integer: "not-a-num"`);
        }
        return { rows: [] };
      },
    };

    const editor = new PostgresMigrationSchemaEditor(mockPool);
    await assertRejects(
      () =>
        editor.reverseAlterFieldWithDeprecation(
          "items",
          "code",
          "_deprecated_0002_code",
        ),
      Error,
      'Cannot rollback alterField on "items"."code"',
    );
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor: reverseAlterFieldWithDeprecation works in dryRun mode without touching pool",
  async () => {
    const editor = makeEditor();
    await editor.reverseAlterFieldWithDeprecation(
      "items",
      "code",
      "_deprecated_0002_code",
    );

    const sqls = editor.getGeneratedSQL().map((s) => s.sql);
    assertEquals(
      sqls.some((s) => s.trimStart().startsWith("UPDATE ")),
      false,
    );
    assertEquals(
      sqls.some((s) =>
        s ===
          `ALTER TABLE "public"."items" RENAME COLUMN "_deprecated_0002_code" TO "code"`
      ),
      true,
    );
  },
);

Deno.test(
  "MigrationSchemaEditor + PostgresMigrationSchemaEditor: alterUniqueTogether resolves removed ForeignKey (runtime fallback) and custom dbColumn (fieldColumns) on forward & autoReverse",
  async () => {
    class AuthorPg extends Model {
      static override meta = { dbTable: "authors" };
      id = new AutoField({ primaryKey: true });
      name = new CharField({ maxLength: 100 });
      static objects = new Manager(AuthorPg);
    }

    // Target snapshot model: oldAuthor (FK) and legacyCode (custom dbColumn) were removed
    class ArticleV2Pg extends Model {
      static override meta = { dbTable: "articles" };
      id = new AutoField({ primaryKey: true });
      newAuthor = new ForeignKey<AuthorPg>(AuthorPg, {
        onDelete: OnDelete.CASCADE,
      });
      slug = new CharField({ maxLength: 150 });
      static objects = new Manager(ArticleV2Pg);
    }

    const executed: string[] = [];
    const existingColumns = new Set([
      "id",
      "oldAuthor_id",
      "legacy_code_col",
      "newAuthor_id",
      "slug",
    ]);

    const mockPool = {
      async query(sql: string, params?: unknown[]) {
        await Promise.resolve();
        executed.push(sql);
        if (sql.includes("FROM information_schema.columns")) {
          const colName = String(params?.[2] ?? "");
          return { rows: [{ exists: existingColumns.has(colName) }] };
        }
        if (sql.includes("FROM pg_constraint")) {
          return {
            rows: [
              {
                conname: "articles_old_author_legacy_key",
                cols: ["oldAuthor_id", "legacy_code_col"],
              },
              {
                conname: "uniq_articles_newAuthor_id_slug",
                cols: ["newAuthor_id", "slug"],
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const pgEditor = new PostgresMigrationSchemaEditor(mockPool);
    const schema = new MigrationSchemaEditor(
      null as unknown as DatabaseBackend,
      pgEditor,
      "0002_replace_unique_together",
      { verbosity: 0 },
    );

    // oldAuthor has NO explicit fieldColumns entry (resolved via columnExists fallback -> oldAuthor_id)
    // legacyCode uses explicit fieldColumns (resolved -> legacy_code_col)
    await schema.alterUniqueTogether(
      ArticleV2Pg,
      [["newAuthor", "slug"]],
      [["oldAuthor", "legacyCode"]],
      { fieldColumns: { legacyCode: "legacy_code_col" } },
    );

    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" DROP CONSTRAINT IF EXISTS "articles_old_author_legacy_key"`
      ),
      true,
      `Expected old constraint on (oldAuthor_id, legacy_code_col) to be dropped, got:\n${
        executed.join("\n")
      }`,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" ADD CONSTRAINT "uniq_articles_newAuthor_id_slug" UNIQUE ("newAuthor_id", "slug")`
      ),
      true,
    );

    // Now autoReverse() must drop (newAuthor_id, slug) and recreate (oldAuthor_id, legacy_code_col)
    const log = schema.getOperationLog();
    executed.length = 0;
    await schema.autoReverse(log);

    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" DROP CONSTRAINT IF EXISTS "uniq_articles_newAuthor_id_slug"`
      ),
      true,
    );
    assertEquals(
      executed.some((s) =>
        s ===
          `ALTER TABLE "public"."articles" ADD CONSTRAINT "uniq_articles_oldAuthor_id_legacy_code_col" UNIQUE ("oldAuthor_id", "legacy_code_col")`
      ),
      true,
      `Expected restored constraint on (oldAuthor_id, legacy_code_col), got:\n${
        executed.join("\n")
      }`,
    );
  },
);
