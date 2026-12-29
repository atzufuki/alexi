/**
 * Phase 4a — PostgreSQL SchemaEditor & QueryBuilder Parity Tests
 *
 * Tests SQL generation without requiring a live PostgreSQL server:
 * - Unified `PostgresSchemaEditor` (`SchemaEditor` + `IBackendSchemaEditor`),
 *   `OnDelete` DDL, `ModelMeta.uniqueTogether`, `ModelMeta.indexes`,
 *   `ModelMeta.abstract`, and `ManyToManyField` through tables
 * - `PostgresQueryBuilder`: `selectRelated` JOIN + aliased columns,
 *   `annotate()` + `GROUP BY` + `HAVING` + `ORDER BY`, and `F()` expressions
 *   in `WHERE` and `UPDATE`.
 *
 * @module
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert";
import {
  AutoField,
  CharField,
  Count,
  F,
  ForeignKey,
  IntegerField,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
  Sum,
} from "@alexi/core/db";
import type { ModelMeta } from "@alexi/core/db";
import { createQueryState } from "@alexi/core/db/query";
import { PostgresQueryBuilder } from "./query_builder.ts";
import { PostgresSchemaEditor } from "./schema_editor.ts";
import { PostgresMigrationSchemaEditor } from "./migration_schema_editor.ts";

// ============================================================================
// Models
// ============================================================================

class PgAbstractBase extends Model {
  createdOrder = new IntegerField({ default: 0 });
  static override meta: ModelMeta = { abstract: true };
}

class PgAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(PgAuthor);
  static override meta: ModelMeta = {
    dbTable: "pg_p4_authors",
  };
}

class PgTag extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 50 });

  static objects = new Manager(PgTag);
  static override meta: ModelMeta = {
    dbTable: "pg_p4_tags",
  };
}

class PgArticle extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  slug = new CharField({ maxLength: 100 });
  views = new IntegerField({ default: 0 });
  price = new IntegerField({ default: 10 });
  cost = new IntegerField({ default: 5 });
  author = new ForeignKey<PgAuthor>(PgAuthor, {
    onDelete: OnDelete.PROTECT,
    relatedName: "articles",
  });
  tags = new ManyToManyField<PgTag>(PgTag, { relatedName: "articles" });

  static objects = new Manager(PgArticle);
  static override meta: ModelMeta = {
    dbTable: "pg_p4_articles",
    uniqueTogether: [["author", "slug"]],
    indexes: [{ fields: ["title"], name: "idx_pg_p4_title" }],
  };
}

// ============================================================================
// Tests
// ============================================================================

Deno.test("Phase 4a (Postgres): unified PostgresSchemaEditor DDL for OnDelete, Meta, abstract, and M2M", async () => {
  assertEquals(PostgresMigrationSchemaEditor, PostgresSchemaEditor);

  const mockPool = {
    query: async () => ({ rows: [] }),
  };
  const editor = new PostgresSchemaEditor(mockPool, {
    schema: "public",
    dryRun: true,
  });

  // Abstract model rejected
  await assertRejects(
    async () => {
      await editor.createTable(PgAbstractBase);
    },
    Error,
    "abstract",
  );

  await editor.createTable(PgArticle);
  const statements = editor.getGeneratedSQL().map((s) => s.sql);
  const joined = statements.join("\n;\n");

  // ON DELETE RESTRICT emitted for OnDelete.PROTECT
  assertStringIncludes(joined, "ON DELETE RESTRICT");
  // uniqueTogether resolves FK field name "author" -> "author_id"
  assertStringIncludes(joined, 'UNIQUE ("author_id", "slug")');
  // meta.indexes creates named index
  assertStringIncludes(joined, 'CREATE INDEX IF NOT EXISTS "idx_pg_p4_title"');
  // Auto-created M2M through table emitted
  assertStringIncludes(joined, '"public"."pg_p4_articles_tags"');
});

Deno.test("Phase 4a (Postgres): QueryBuilder selectRelated JOIN columns, annotate GROUP BY/HAVING, and F()", () => {
  // 1. selectRelated emits LEFT JOIN + aliased columns for related model
  const srState = createQueryState(PgArticle);
  srState.selectRelated = ["author"];
  const srBuilder = new PostgresQueryBuilder(srState, "public");
  const srCompiled = srBuilder.buildSelect();

  assertStringIncludes(
    srCompiled.sql!,
    'LEFT JOIN "public"."pg_p4_authors" AS "pg_p4_articles_author"',
  );
  assertStringIncludes(
    srCompiled.sql!,
    '"pg_p4_articles_author"."name" AS "___sr___author___col___name"',
  );
  assertEquals(srBuilder.getSelectRelatedModels().get("author"), PgAuthor);

  // 2. annotate with reverse FK emits LEFT JOIN + GROUP BY + HAVING + ORDER BY
  const annState = createQueryState(PgAuthor);
  annState.annotations = {
    articleCount: Count("articles"),
    totalViews: Sum("articles__views"),
  };
  annState.filters = [
    { field: "articleCount", lookup: "gte", value: 2, negated: false },
  ];
  annState.ordering = [{ field: "articleCount", direction: "DESC" }];
  const annBuilder = new PostgresQueryBuilder(annState, "public");
  const annCompiled = annBuilder.buildSelect();

  assertStringIncludes(
    annCompiled.sql!,
    'LEFT JOIN "public"."pg_p4_articles" AS "pg_p4_authors_articles"',
  );
  assertStringIncludes(
    annCompiled.sql!,
    'GROUP BY "public"."pg_p4_authors"."id"',
  );
  assertStringIncludes(annCompiled.sql!, "HAVING");
  assertStringIncludes(annCompiled.sql!, 'ORDER BY "articleCount" DESC');
  assertEquals(annCompiled.params, [2]);

  // 3. F() in WHERE filter and UPDATE
  const fState = createQueryState(PgArticle);
  fState.filters = [
    {
      field: "price",
      lookup: "gt",
      value: F("cost").mul(2),
      negated: false,
    },
  ];
  const fSelect = new PostgresQueryBuilder(fState, "public").buildSelect();
  assertStringIncludes(
    fSelect.sql!,
    'WHERE "public"."pg_p4_articles"."price" > ("public"."pg_p4_articles"."cost" * $1)',
  );
  assertEquals(fSelect.params, [2]);

  const fUpdate = new PostgresQueryBuilder(
    createQueryState(PgArticle),
    "public",
  ).buildUpdateMany({ views: F("views").add(1) });
  assertEquals(
    fUpdate.sql,
    'UPDATE "public"."pg_p4_articles" SET "views" = ("views" + $1)',
  );
  assertEquals(fUpdate.params, [1]);
});
