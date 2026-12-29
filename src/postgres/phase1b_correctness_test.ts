/**
 * Phase 1b PostgreSQL ORM P0 Correctness Regression Tests (Issue #463)
 *
 * Covers PostgresQueryBuilder, PostgresSchemaEditor, and
 * PostgresMigrationSchemaEditor without requiring a live PostgreSQL server.
 *
 * @module
 */

import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import type { Pool } from "npm:pg@8";
import {
  AutoField,
  BooleanField,
  CharField,
  DecimalField,
  IntegerField,
  Manager,
  Model,
  Q,
  UUIDField,
} from "@alexi/core/db";
import {
  PostgresMigrationSchemaEditor,
  PostgresQueryBuilder,
  PostgresSchemaEditor,
} from "./mod.ts";

class Phase1bItem extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  category = new CharField({ maxLength: 50 });
  status = new CharField({ maxLength: 20 });
  views = new IntegerField({ default: 0 });
  featured = new BooleanField({ default: false });

  static objects = new Manager(Phase1bItem);
  static override meta = {
    dbTable: "phase1b_items",
  };
}

class DefaultNamedWidget extends Model {
  id = new AutoField({ primaryKey: true });
  label = new CharField({ maxLength: 80 });

  static objects = new Manager(DefaultNamedWidget);
}

class SchemaConstrainedRecord extends Model {
  code = new UUIDField({ primaryKey: true });
  email = new CharField({ maxLength: 120, unique: true });
  nickname = new CharField({ maxLength: 50, null: true });
  score = new IntegerField({ default: 42 });
  amount = new DecimalField({ maxDigits: 12, decimalPlaces: 4 });
  active = new BooleanField({ default: true });

  static objects = new Manager(SchemaConstrainedRecord);
  static override meta = {
    dbTable: "phase1b_constrained",
  };
}

Deno.test("PostgresQueryBuilder - compiles compound Q.or() / .and() / .not() trees", () => {
  const q1 = new Q<Phase1bItem>({ status: "published" });
  const q2 = new Q<Phase1bItem>({ featured: true });
  const qs = Phase1bItem.objects.filter(q1.or(q2));

  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE ("public"."phase1b_items"."status" = $1 OR "public"."phase1b_items"."featured" = $2)',
  );
  assertEquals(compiled.params, ["published", true]);
});

Deno.test("PostgresQueryBuilder - compiles nested AND + OR + NOT Q trees", () => {
  const complex = new Q<Phase1bItem>({ category: "tech" }).and(
    new Q<Phase1bItem>({ views__gte: 100 }).or(
      new Q<Phase1bItem>({ featured: true }),
    ),
  );
  const qs = Phase1bItem.objects.filter(complex);
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE ("public"."phase1b_items"."category" = $1 AND ' +
      '("public"."phase1b_items"."views" >= $2 OR "public"."phase1b_items"."featured" = $3))',
  );
  assertEquals(compiled.params, ["tech", 100, true]);
});

Deno.test("PostgresQueryBuilder - exclude({ a, b }) compiles with De Morgan NOT (a AND b)", () => {
  const qs = Phase1bItem.objects.exclude({ status: "draft", views: 0 });
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE NOT ("public"."phase1b_items"."status" = $1 AND "public"."phase1b_items"."views" = $2)',
  );
  assertEquals(compiled.params, ["draft", 0]);
});

Deno.test("PostgresQueryBuilder - exclude(q1.or(q2)) compiles to NOT (q1 OR q2)", () => {
  const qs = Phase1bItem.objects.exclude(
    new Q<Phase1bItem>({ status: "draft" }).or(
      new Q<Phase1bItem>({ status: "archived" }),
    ),
  );
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();

  assertEquals(
    compiled.sql,
    'SELECT "public"."phase1b_items".* FROM "public"."phase1b_items" ' +
      'WHERE NOT ("public"."phase1b_items"."status" = $1 OR "public"."phase1b_items"."status" = $2)',
  );
  assertEquals(compiled.params, ["draft", "archived"]);
});

Deno.test("PostgresQueryBuilder - QuerySet.reverse() does not double-negate ORDER BY", () => {
  const qs = Phase1bItem.objects.orderBy("views").reverse();
  const compiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertStringIncludes(compiled.sql!, 'ORDER BY "views" DESC');

  const doubleReversed = qs.reverse();
  const compiled2 = new PostgresQueryBuilder(doubleReversed.state, "public")
    .buildSelect();
  assertStringIncludes(compiled2.sql!, 'ORDER BY "views" ASC');

  const reordered = qs.orderBy("name");
  const compiled3 = new PostgresQueryBuilder(reordered.state, "public")
    .buildSelect();
  assertStringIncludes(compiled3.sql!, 'ORDER BY "name" ASC');
});

Deno.test("PostgresQueryBuilder - distinct() without args emits SELECT DISTINCT", () => {
  const qs = Phase1bItem.objects.all().distinct();
  const pgCompiled = new PostgresQueryBuilder(qs.state, "public").buildSelect();
  assertStringIncludes(
    pgCompiled.sql!,
    'SELECT DISTINCT "public"."phase1b_items".*',
  );
});

Deno.test("PostgresQueryBuilder - unified default table naming matches Model.getTableName()", () => {
  assertEquals(DefaultNamedWidget.getTableName(), "defaultnamedwidgets");

  const qs = DefaultNamedWidget.objects.all();
  const pgSql = new PostgresQueryBuilder(qs.state, "public").buildSelect().sql!;
  assertStringIncludes(pgSql, 'FROM "public"."defaultnamedwidgets"');
});

Deno.test("PostgresSchemaEditor & PostgresMigrationSchemaEditor emit NOT NULL, UNIQUE, DEFAULT, PRIMARY KEY, NUMERIC(p,s)", async () => {
  const migEditor = new PostgresMigrationSchemaEditor(
    null as unknown as Pool,
    { dryRun: true },
  );
  await migEditor.createTable(SchemaConstrainedRecord);
  const [migStmt] = migEditor.getGeneratedSQL();

  assertStringIncludes(migStmt.sql, '"code" UUID PRIMARY KEY');
  assertStringIncludes(migStmt.sql, '"email" VARCHAR(120) NOT NULL UNIQUE');
  assertEquals(
    migStmt.sql.includes('"nickname" VARCHAR(50) NOT NULL'),
    false,
    "Nullable column must not have NOT NULL",
  );
  assertStringIncludes(migStmt.sql, '"score" INTEGER NOT NULL DEFAULT 42');
  assertStringIncludes(migStmt.sql, '"amount" NUMERIC(12, 4) NOT NULL');
  assertStringIncludes(migStmt.sql, '"active" BOOLEAN NOT NULL DEFAULT TRUE');

  const queries: string[] = [];
  const mockPool = {
    query: (sql: string) => {
      queries.push(sql);
      return Promise.resolve({ rows: [] });
    },
  } as unknown as Pool;

  const pgEditor = new PostgresSchemaEditor(mockPool, "public");
  await pgEditor.createTable(SchemaConstrainedRecord);
  assertEquals(queries.length, 1);
  assertStringIncludes(queries[0], '"code" UUID PRIMARY KEY');
  assertStringIncludes(queries[0], '"email" VARCHAR(120) NOT NULL UNIQUE');
  assertStringIncludes(queries[0], '"score" INTEGER NOT NULL DEFAULT 42');
  assertStringIncludes(queries[0], '"amount" NUMERIC(12, 4) NOT NULL');
  assertStringIncludes(queries[0], '"active" BOOLEAN NOT NULL DEFAULT TRUE');
});
