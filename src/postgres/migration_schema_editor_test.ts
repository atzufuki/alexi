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

import { assertEquals } from "jsr:@std/assert@1";
import { CharField } from "@alexi/core/db";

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
