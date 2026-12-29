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

// ---------------------------------------------------------------------------
// fix #551 — PostgreSQL alterField rollback restores original NOT NULL & UNIQUE
// ---------------------------------------------------------------------------

/**
 * Stateful in-memory PostgreSQL table & catalog simulator for verifying
 * forward + rollback `alterFieldWithDeprecation` constraint enforcement.
 */
function createStatefulPgMock(initial: {
  tableName: string;
  columns: Record<
    string,
    {
      type: string;
      notNull: boolean;
      comment: string | null;
    }
  >;
  uniqueConstraints: Record<string, string[]>;
  rows?: Array<Record<string, unknown>>;
}) {
  const cols = new Map(
    Object.entries(initial.columns).map(([k, v]) => [k, { ...v }]),
  );
  const uniqueConstraints = new Map<string, string[]>(
    Object.entries(initial.uniqueConstraints).map(([k, v]) => [k, [...v]]),
  );
  const rows: Array<Record<string, unknown>> = (initial.rows ?? []).map(
    (r) => ({ ...r }),
  );
  const executed: string[] = [];

  const insertRow = (record: Record<string, unknown>): void => {
    // Enforce live NOT NULL constraints
    for (const [colName, colMeta] of cols.entries()) {
      const val = record[colName] ?? null;
      if (colMeta.notNull && val === null) {
        throw new Error(
          `null value in column "${colName}" of relation "${initial.tableName}" violates not-null constraint`,
        );
      }
    }
    // Enforce live UNIQUE constraints (NULLs are distinct in PostgreSQL)
    for (const [conName, conCols] of uniqueConstraints.entries()) {
      const newTuple = conCols.map((c) => record[c] ?? null);
      if (newTuple.some((v) => v === null)) continue;
      for (const existing of rows) {
        const existingTuple = conCols.map((c) => existing[c] ?? null);
        if (
          existingTuple.length === newTuple.length &&
          existingTuple.every((v, i) => v === newTuple[i])
        ) {
          throw new Error(
            `duplicate key value violates unique constraint "${conName}"`,
          );
        }
      }
    }
    const row: Record<string, unknown> = {};
    for (const colName of cols.keys()) {
      row[colName] = record[colName] ?? null;
    }
    rows.push(row);
  };

  const pool = {
    async query(sql: string, params?: unknown[]) {
      await Promise.resolve();
      const trimmed = sql.trim();
      executed.push(trimmed);

      // Catalog: information_schema.columns
      if (trimmed.includes("FROM information_schema.columns")) {
        const colName = String(params?.[2] ?? "");
        return { rows: [{ exists: cols.has(colName) }] };
      }

      // Catalog: pg_attribute + col_description (rollback state inspection)
      if (trimmed.includes("col_description(")) {
        const colName = String(params?.[2] ?? "");
        const meta = cols.get(colName);
        if (!meta) return { rows: [] };
        return {
          rows: [{ not_null: meta.notNull, col_comment: meta.comment }],
        };
      }

      // Catalog: pg_attribute format_type
      if (trimmed.includes("format_type(")) {
        const names = [String(params?.[2] ?? ""), String(params?.[3] ?? "")];
        return {
          rows: names
            .filter((n) => cols.has(n))
            .map((n) => ({ name: n, formatted_type: cols.get(n)!.type })),
        };
      }

      // Catalog: single-column pg_constraint lookup
      if (
        trimmed.includes("FROM pg_constraint") &&
        trimmed.includes("array_length(c.conkey, 1) = 1")
      ) {
        const colName = String(params?.[2] ?? "");
        const matches: Array<{ conname: string }> = [];
        for (const [conname, conCols] of uniqueConstraints.entries()) {
          if (conCols.length === 1 && conCols[0] === colName) {
            matches.push({ conname });
          }
        }
        return { rows: matches };
      }

      // Backfill check: SELECT EXISTS (... WHERE "dep" IS NULL AND "col" IS NOT NULL)
      if (trimmed.includes("AS needs_backfill")) {
        const match =
          /WHERE\s+"([^"]+)"\s+IS NULL\s+AND\s+"([^"]+)"\s+IS NOT NULL/.exec(
            trimmed,
          );
        if (!match) return { rows: [{ needs_backfill: false }] };
        const [, depCol, curCol] = match;
        const needs = rows.some((r) =>
          (r[depCol] ?? null) === null && (r[curCol] ?? null) !== null
        );
        return { rows: [{ needs_backfill: needs }] };
      }

      // DDL: ADD COLUMN
      const addColMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" ADD COLUMN "([^"]+)" (.+)$/.exec(
          trimmed,
        );
      if (addColMatch) {
        const [, colName, colType] = addColMatch;
        cols.set(colName, { type: colType, notNull: false, comment: null });
        for (const r of rows) r[colName] = null;
        return { rows: [] };
      }

      // DDL: DROP COLUMN
      const dropColMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" DROP COLUMN(?: IF EXISTS)? "([^"]+)"$/
          .exec(trimmed);
      if (dropColMatch) {
        const [, colName] = dropColMatch;
        cols.delete(colName);
        for (const [conname, conCols] of [...uniqueConstraints.entries()]) {
          if (conCols.includes(colName)) uniqueConstraints.delete(conname);
        }
        for (const r of rows) delete r[colName];
        return { rows: [] };
      }

      // DDL: RENAME COLUMN
      const renameColMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" RENAME COLUMN "([^"]+)" TO "([^"]+)"$/
          .exec(trimmed);
      if (renameColMatch) {
        const [, oldName, newName] = renameColMatch;
        const meta = cols.get(oldName);
        if (!meta) {
          throw new Error(`column "${oldName}" does not exist`);
        }
        cols.delete(oldName);
        cols.set(newName, meta);
        for (const [conname, conCols] of uniqueConstraints.entries()) {
          uniqueConstraints.set(
            conname,
            conCols.map((c) => (c === oldName ? newName : c)),
          );
        }
        for (const r of rows) {
          r[newName] = r[oldName];
          delete r[oldName];
        }
        return { rows: [] };
      }

      // DDL: ALTER COLUMN DROP/SET NOT NULL
      const notNullMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" ALTER COLUMN "([^"]+)" (DROP|SET) NOT NULL$/
          .exec(trimmed);
      if (notNullMatch) {
        const [, colName, action] = notNullMatch;
        const meta = cols.get(colName);
        if (!meta) throw new Error(`column "${colName}" does not exist`);
        if (action === "SET") {
          if (rows.some((r) => (r[colName] ?? null) === null)) {
            throw new Error(
              `column "${colName}" of relation "${initial.tableName}" contains null values`,
            );
          }
          meta.notNull = true;
        } else {
          meta.notNull = false;
        }
        return { rows: [] };
      }

      // DDL: DROP CONSTRAINT IF EXISTS
      const dropConMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" DROP CONSTRAINT IF EXISTS "([^"]+)"$/
          .exec(trimmed);
      if (dropConMatch) {
        uniqueConstraints.delete(dropConMatch[1]);
        return { rows: [] };
      }

      // DDL: ADD CONSTRAINT UNIQUE
      const addConMatch =
        /^ALTER TABLE "[^"]+"\."[^"]+" ADD CONSTRAINT "([^"]+)" UNIQUE \((.+)\)$/
          .exec(trimmed);
      if (addConMatch) {
        const [, conname, colList] = addConMatch;
        const conCols = [...colList.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        // Validate existing rows against new UNIQUE constraint
        const seen = new Set<string>();
        for (const r of rows) {
          const vals = conCols.map((c) => r[c] ?? null);
          if (vals.some((v) => v === null)) continue;
          const key = JSON.stringify(vals);
          if (seen.has(key)) {
            throw new Error(
              `could not create unique index "${conname}": duplicate values`,
            );
          }
          seen.add(key);
        }
        uniqueConstraints.set(conname, conCols);
        return { rows: [] };
      }

      // DDL: COMMENT ON COLUMN ... IS NULL | '...'
      const commentMatch =
        /^COMMENT ON COLUMN "[^"]+"\."[^"]+"\."([^"]+)" IS (NULL|'(?:''|[^'])*')$/
          .exec(trimmed);
      if (commentMatch) {
        const [, colName, rawVal] = commentMatch;
        const meta = cols.get(colName);
        if (!meta) throw new Error(`column "${colName}" does not exist`);
        meta.comment = rawVal === "NULL"
          ? null
          : rawVal.slice(1, -1).replaceAll("''", "'");
        return { rows: [] };
      }

      // DML: UPDATE copy / backfill
      const updateBackfillMatch =
        /^UPDATE "[^"]+"\."[^"]+" SET "([^"]+)" = (?:CAST\()?"([^"]+)"(?:\s+AS .+\))? WHERE "([^"]+)" IS NULL AND "([^"]+)" IS NOT NULL$/
          .exec(trimmed);
      if (updateBackfillMatch) {
        const [, targetCol, srcCol, depCol, curCol] = updateBackfillMatch;
        for (const r of rows) {
          if ((r[depCol] ?? null) === null && (r[curCol] ?? null) !== null) {
            r[targetCol] = r[srcCol];
          }
        }
        return { rows: [] };
      }

      const updateCopyMatch =
        /^UPDATE "[^"]+"\."[^"]+" SET "([^"]+)" = "([^"]+)"$/.exec(trimmed);
      if (updateCopyMatch) {
        const [, targetCol, srcCol] = updateCopyMatch;
        for (const r of rows) {
          r[targetCol] = r[srcCol];
        }
        return { rows: [] };
      }

      return { rows: [] };
    },
  };

  return { pool, cols, uniqueConstraints, rows, executed, insertRow };
}

Deno.test(
  "PostgresMigrationSchemaEditor (fix #551): alterField rollback restores original NOT NULL & UNIQUE constraints and rejects duplicates/NULLs",
  async () => {
    const pg = createStatefulPgMock({
      tableName: "users",
      columns: {
        email: {
          type: "character varying(100)",
          notNull: true,
          comment: "Primary user email",
        },
      },
      uniqueConstraints: {
        users_email_key: ["email"],
      },
      rows: [{ email: "alice@example.com" }],
    });

    const editor = new PostgresMigrationSchemaEditor(pg.pool);

    // 1. Forward alterField relaxing NOT NULL + UNIQUE
    await editor.alterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
      new CharField({ maxLength: 320, null: true, unique: false }),
    );

    // Rollback metadata comment must be recorded on the deprecated column
    assertEquals(
      pg.cols.get("_deprecated_0002_email")?.comment?.startsWith(
        "alexi:alter_rollback=",
      ),
      true,
    );

    // During migration 0002, valid post-migration inserts (and relaxed inserts) succeed
    pg.insertRow({ email: "bob@example.com" });

    // 2. Rollback alterField
    pg.executed.length = 0;
    await editor.reverseAlterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
    );

    // Must reinstate NOT NULL, original UNIQUE constraint name, and original comment
    assertEquals(
      pg.executed.some((s) =>
        s === `ALTER TABLE "public"."users" ALTER COLUMN "email" SET NOT NULL`
      ),
      true,
      `Expected SET NOT NULL on rollback, got:\n${pg.executed.join("\n")}`,
    );
    assertEquals(
      pg.executed.some((s) =>
        s ===
          `ALTER TABLE "public"."users" ADD CONSTRAINT "users_email_key" UNIQUE ("email")`
      ),
      true,
      `Expected original UNIQUE constraint restored on rollback, got:\n${
        pg.executed.join("\n")
      }`,
    );
    assertEquals(
      pg.cols.get("email")?.comment,
      "Primary user email",
      "Original user column comment must be restored on rollback",
    );
    assertEquals(pg.cols.get("email")?.notNull, true);
    assertEquals(pg.uniqueConstraints.get("users_email_key"), ["email"]);

    // Parked deprecated column must remain relaxed (nullable, non-unique)
    assertEquals(pg.cols.get("_deprecated_0002_email")?.notNull, false);

    // Duplicate insert must be REJECTED after rollback
    let dupRejected = false;
    try {
      pg.insertRow({ email: "alice@example.com" });
    } catch {
      dupRejected = true;
    }
    assertEquals(
      dupRejected,
      true,
      "Duplicate insert must be rejected after PostgreSQL alterField rollback",
    );

    // NULL insert must be REJECTED after rollback
    let nullRejected = false;
    try {
      pg.insertRow({ email: null });
    } catch {
      nullRejected = true;
    }
    assertEquals(
      nullRejected,
      true,
      "NULL insert must be rejected after PostgreSQL alterField rollback",
    );

    // New distinct non-null insert must SUCCEED
    pg.insertRow({ email: "carol@example.com" });
    assertEquals(pg.rows.length, 3);

    // Second forward + rollback cycle (widen keeping NOT NULL + UNIQUE) must also restore constraints
    await editor.alterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
      new CharField({ maxLength: 320, unique: true }),
    );
    await editor.reverseAlterFieldWithDeprecation(
      "users",
      "email",
      "_deprecated_0002_email",
    );

    assertEquals(pg.cols.get("email")?.notNull, true);
    assertEquals(pg.uniqueConstraints.get("users_email_key"), ["email"]);

    let dupRejectedSecond = false;
    try {
      pg.insertRow({ email: "bob@example.com" });
    } catch {
      dupRejectedSecond = true;
    }
    assertEquals(dupRejectedSecond, true);
  },
);

Deno.test(
  "PostgresMigrationSchemaEditor (fix #551): rollback of nullable non-unique column does not spuriously add NOT NULL or UNIQUE",
  async () => {
    const pg = createStatefulPgMock({
      tableName: "profiles",
      columns: {
        bio: {
          type: "character varying(100)",
          notNull: false,
          comment: null,
        },
      },
      uniqueConstraints: {},
      rows: [{ bio: "hello" }],
    });

    const editor = new PostgresMigrationSchemaEditor(pg.pool);

    // Forward: tighten nullable/non-unique bio -> NOT NULL UNIQUE
    await editor.alterFieldWithDeprecation(
      "profiles",
      "bio",
      "_deprecated_0002_bio",
      new CharField({ maxLength: 200, null: false, unique: true }),
    );
    assertEquals(pg.cols.get("bio")?.notNull, true);
    assertEquals(pg.uniqueConstraints.has("uniq_profiles_bio"), true);

    // Rollback: bio must return to nullable, non-unique
    await editor.reverseAlterFieldWithDeprecation(
      "profiles",
      "bio",
      "_deprecated_0002_bio",
    );
    assertEquals(pg.cols.get("bio")?.notNull, false);
    assertEquals(pg.uniqueConstraints.size, 0);

    // NULL and duplicate inserts must succeed again
    pg.insertRow({ bio: null });
    pg.insertRow({ bio: "hello" });
    assertEquals(pg.rows.length, 3);
  },
);
