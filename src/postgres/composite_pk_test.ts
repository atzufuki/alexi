/**
 * PostgreSQL CompositePrimaryKey SchemaEditor & QueryBuilder Tests
 *
 * Pure unit tests (no live Postgres server required) verifying:
 * - `PostgresSchemaEditor` dry-run DDL emits `PRIMARY KEY ("col1", "col2")`
 * - `PostgresSchemaEditor` rejects `ForeignKey` targeting composite-PK models
 * - `PostgresQueryBuilder` builds composite-PK `UPDATE`, `DELETE`, `GROUP BY`,
 *   and reversed `ORDER BY` SQL accurately
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1";
import {
  AutoField,
  CharField,
  CompositePrimaryKey,
  Count,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  OnDelete,
} from "@alexi/core/db";
import { PostgresQueryBuilder } from "./query_builder.ts";
import { PostgresSchemaEditor } from "./schema_editor.ts";

class PgObligation extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(PgObligation);
  static override meta = { dbTable: "pg_cpk_obligations" };
}

class PgObligationCompletion extends Model {
  id = new CompositePrimaryKey("obligation", "periodKey");
  obligation = new ForeignKey(PgObligation, {
    onDelete: OnDelete.CASCADE,
    relatedName: "completions",
  });
  periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
  status = new CharField({ maxLength: 20, default: "done" });
  externalCode = new CharField({ maxLength: 50, unique: true, null: true });

  static objects = new Manager(PgObligationCompletion);
  static override meta = { dbTable: "pg_cpk_obligation_completions" };
}

class PgBadFkChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(PgObligationCompletion, {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(PgBadFkChild);
  static override meta = { dbTable: "pg_cpk_bad_fk_child" };
}

class PgValidToFieldChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(PgObligationCompletion, {
    toField: "externalCode",
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(PgValidToFieldChild);
  static override meta = { dbTable: "pg_cpk_valid_to_field_child" };
}

class PgBadVirtualToFieldChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(PgObligationCompletion, {
    toField: "id",
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(PgBadVirtualToFieldChild);
  static override meta = { dbTable: "pg_cpk_bad_virtual_tofield_child" };
}

const dummyPool = {
  query: async () => ({ rows: [] }),
};

Deno.test("PostgresSchemaEditor: CompositePrimaryKey DDL & ForeignKey target rejection", async () => {
  const editor = new PostgresSchemaEditor(dummyPool, {
    schema: "public",
    dryRun: true,
  });

  await editor.createTable(PgObligationCompletion);
  const stmts = editor.getGeneratedSQL().map((s) => s.sql);
  const createSql = stmts.find((s) =>
    s.includes('"pg_cpk_obligation_completions"')
  )!;

  assertStringIncludes(
    createSql,
    'PRIMARY KEY ("obligation_id", "period_key")',
  );
  assertStringIncludes(createSql, '"obligation_id" INTEGER NOT NULL');
  assertStringIncludes(createSql, '"period_key" VARCHAR(20) NOT NULL');
  assertStringIncludes(
    createSql,
    'FOREIGN KEY ("obligation_id") REFERENCES "public"."pg_cpk_obligations"("id") ON DELETE CASCADE',
  );
  // Virtual CompositePrimaryKey field must NOT emit an "id" column definition
  assertEquals(createSql.includes('"id" '), false);

  // ForeignKey targeting composite-PK model is rejected
  await assertRejects(
    () => editor.createTable(PgBadFkChild),
    Error,
    "CompositePrimaryKey",
  );

  // ForeignKey targeting a separate single unique column via toField succeeds
  await editor.createTable(PgValidToFieldChild);
  const childSql = editor
    .getGeneratedSQL()
    .map((s) => s.sql)
    .find((s) => s.includes('"pg_cpk_valid_to_field_child"'))!;
  assertStringIncludes(
    childSql,
    'REFERENCES "public"."pg_cpk_obligation_completions"("externalCode")',
  );
});

Deno.test("PostgresQueryBuilder: composite PK UPDATE, DELETE, GROUP BY, reversed ORDER BY, and pk lookups", () => {
  // buildUpdate with composite PK
  const upd = PostgresQueryBuilder.buildUpdate(
    "pg_cpk_obligation_completions",
    [42, "2026-01"],
    { status: "verified" },
    "public",
    ["obligation_id", "period_key"],
  );
  assertEquals(
    upd.sql,
    'UPDATE "public"."pg_cpk_obligation_completions" SET "status" = $1 WHERE "obligation_id" = $2 AND "period_key" = $3 RETURNING *',
  );
  assertEquals(upd.params, ["verified", 42, "2026-01"]);

  // buildDelete with composite PK
  const del = PostgresQueryBuilder.buildDelete(
    "pg_cpk_obligation_completions",
    [42, "2026-01"],
    "public",
    ["obligation_id", "period_key"],
  );
  assertEquals(
    del.sql,
    'DELETE FROM "public"."pg_cpk_obligation_completions" WHERE "obligation_id" = $1 AND "period_key" = $2',
  );
  assertEquals(del.params, [42, "2026-01"]);

  // QuerySet with pk, pk__in, annotate (GROUP BY), and reverse()
  const pkQs = PgObligationCompletion.objects.filter({
    pk: [42, "2026-01"],
  });
  const pkCompiled = new PostgresQueryBuilder(pkQs.state).buildSelect();
  assertStringIncludes(
    pkCompiled.sql!,
    'WHERE "public"."pg_cpk_obligation_completions"."obligation_id" = $1 AND "public"."pg_cpk_obligation_completions"."period_key" = $2',
  );
  assertEquals(pkCompiled.params, [42, "2026-01"]);

  const inQs = PgObligationCompletion.objects.filter({
    pk__in: [
      [1, "2026-01"],
      [2, "2026-02"],
    ],
  });
  const inCompiled = new PostgresQueryBuilder(inQs.state).buildSelect();
  assertStringIncludes(
    inCompiled.sql!,
    '("public"."pg_cpk_obligation_completions"."obligation_id" = $1 AND "public"."pg_cpk_obligation_completions"."period_key" = $2) OR ("public"."pg_cpk_obligation_completions"."obligation_id" = $3 AND "public"."pg_cpk_obligation_completions"."period_key" = $4)',
  );
  assertEquals(inCompiled.params, [1, "2026-01", 2, "2026-02"]);

  const aggQs = PgObligationCompletion.objects
    .annotate({ total: Count("*") })
    .reverse();
  const aggCompiled = new PostgresQueryBuilder(aggQs.state).buildSelect();
  assertStringIncludes(
    aggCompiled.sql!,
    'GROUP BY "public"."pg_cpk_obligation_completions"."obligation_id", "public"."pg_cpk_obligation_completions"."period_key"',
  );
  assertStringIncludes(
    aggCompiled.sql!,
    'ORDER BY "obligation_id" DESC, "period_key" DESC',
  );

  // Reverse-FK annotate() on parent pointing to composite-PK child model uses
  // a concrete PK column instead of the virtual CompositePrimaryKey name "id"
  new PgObligationCompletion(); // ensure reverse relation is registered
  const revAnnotateQs = PgObligation.objects.annotate({
    completionCount: Count("completions"),
  });
  const revCompiled = new PostgresQueryBuilder(revAnnotateQs.state)
    .buildSelect();
  assertStringIncludes(
    revCompiled.sql!,
    'COUNT("pg_cpk_obligations_completions"."obligation_id") AS "completionCount"',
  );
  assertStringIncludes(
    revCompiled.sql!,
    'LEFT JOIN "public"."pg_cpk_obligation_completions" AS "pg_cpk_obligations_completions" ON "pg_cpk_obligations_completions"."obligation_id" = "public"."pg_cpk_obligations"."id"',
  );
  assertEquals(
    revCompiled.sql!.includes('"pg_cpk_obligations_completions"."id"'),
    false,
  );
});

Deno.test("PostgresQueryBuilder: toField FK selectRelated, cross-relation filtering, and invalid composite FK rejection", () => {
  // 1. selectRelated() over toField joins on "externalCode" (not virtual "id")
  const srQs = PgValidToFieldChild.objects.selectRelated("completion");
  const srCompiled = new PostgresQueryBuilder(srQs.state).buildSelect();
  assertStringIncludes(
    srCompiled.sql!,
    'LEFT JOIN "public"."pg_cpk_obligation_completions" AS "pg_cpk_valid_to_field_child_completion" ON "public"."pg_cpk_valid_to_field_child"."completion_id" = "pg_cpk_valid_to_field_child_completion"."externalCode"',
  );
  assertEquals(
    srCompiled.sql!.includes('"pg_cpk_valid_to_field_child_completion"."id"'),
    false,
  );

  // 2. Cross-relation filter over toField (with selectRelated + buildCount/buildExists)
  const filterCountQs = PgValidToFieldChild.objects
    .selectRelated("completion")
    .filter({ completion__periodKey: "2026-01" });
  const countCompiled = new PostgresQueryBuilder(filterCountQs.state)
    .buildCount();
  assertStringIncludes(
    countCompiled.sql!,
    'LEFT JOIN "public"."pg_cpk_obligation_completions" AS "pg_cpk_valid_to_field_child_completion" ON "public"."pg_cpk_valid_to_field_child"."completion_id" = "pg_cpk_valid_to_field_child_completion"."externalCode"',
  );
  assertStringIncludes(
    countCompiled.sql!,
    'WHERE "pg_cpk_valid_to_field_child_completion"."period_key" = $1',
  );
  assertEquals(countCompiled.params, ["2026-01"]);

  // 3. Cross-relation filter WITHOUT selectRelated still adds the toField JOIN
  const filterOnlyQs = PgValidToFieldChild.objects.filter({
    completion__status: "done",
  });
  const filterSelect = new PostgresQueryBuilder(filterOnlyQs.state)
    .buildSelect();
  assertStringIncludes(
    filterSelect.sql!,
    'LEFT JOIN "public"."pg_cpk_obligation_completions" AS "pg_cpk_valid_to_field_child_completion" ON "public"."pg_cpk_valid_to_field_child"."completion_id" = "pg_cpk_valid_to_field_child_completion"."externalCode"',
  );
  assertStringIncludes(
    filterSelect.sql!,
    'WHERE "pg_cpk_valid_to_field_child_completion"."status" = $1',
  );

  const filterExists = new PostgresQueryBuilder(filterOnlyQs.state)
    .buildExists();
  assertStringIncludes(
    filterExists.sql!,
    'LEFT JOIN "public"."pg_cpk_obligation_completions" AS "pg_cpk_valid_to_field_child_completion"',
  );

  // 4. Invalid composite-PK FK (missing toField or virtual toField) throws clearly
  assertThrows(
    () =>
      new PostgresQueryBuilder(
        PgBadFkChild.objects.selectRelated("completion").state,
      ).buildSelect(),
    Error,
    "toField",
  );
  assertThrows(
    () =>
      new PostgresQueryBuilder(
        PgBadFkChild.objects.selectRelated("completion").state,
      ).buildCount(),
    Error,
    "toField",
  );
  assertThrows(
    () =>
      new PostgresQueryBuilder(
        PgBadFkChild.objects.filter({ completion__status: "done" }).state,
      ).buildSelect(),
    Error,
    "toField",
  );
  assertThrows(
    () =>
      new PostgresQueryBuilder(
        PgBadVirtualToFieldChild.objects.selectRelated("completion").state,
      ).buildSelect(),
    Error,
    "virtual/composite",
  );
});

Deno.test("PostgresQueryBuilder: ModelMeta.ordering expands pk/virtual CPK and direct filter/orderBy resolve custom dbColumn", () => {
  class PgMetaOrderedDescPk extends Model {
    id = new CompositePrimaryKey("obligation", "periodKey");
    obligation = new ForeignKey(PgObligation, {
      onDelete: OnDelete.CASCADE,
    });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });

    static objects = new Manager(PgMetaOrderedDescPk);
    static override meta = {
      dbTable: "pg_cpk_meta_desc_pk",
      ordering: ["-pk"],
    };
  }

  class PgMetaOrderedVirtual extends Model {
    cpk = new CompositePrimaryKey("obligation", "periodKey");
    obligation = new ForeignKey(PgObligation, {
      onDelete: OnDelete.CASCADE,
    });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });

    static objects = new Manager(PgMetaOrderedVirtual);
    static override meta = {
      dbTable: "pg_cpk_meta_virtual",
      ordering: ["cpk"],
    };
  }

  // 1. ModelMeta.ordering = ["-pk"] expands to constituent columns
  const descPkCompiled = new PostgresQueryBuilder(
    PgMetaOrderedDescPk.objects.all().state,
  ).buildSelect();
  assertStringIncludes(
    descPkCompiled.sql!,
    'ORDER BY "obligation_id" DESC, "period_key" DESC',
  );
  assertEquals(descPkCompiled.sql!.includes('"pk"'), false);

  // 2. ModelMeta.ordering = ["cpk"] (virtual CompositePrimaryKey field name)
  const virtualCompiled = new PostgresQueryBuilder(
    PgMetaOrderedVirtual.objects.all().state,
  ).buildSelect();
  assertStringIncludes(
    virtualCompiled.sql!,
    'ORDER BY "obligation_id" ASC, "period_key" ASC',
  );
  assertEquals(virtualCompiled.sql!.includes('"cpk"'), false);

  // 3. Direct filter() and orderBy() translate custom dbColumn ("period_key")
  const directCompiled = new PostgresQueryBuilder(
    PgObligationCompletion.objects
      .filter({ periodKey: "2026-01" })
      .orderBy("-periodKey")
      .state,
  ).buildSelect();
  assertStringIncludes(
    directCompiled.sql!,
    'WHERE "public"."pg_cpk_obligation_completions"."period_key" = $1',
  );
  assertStringIncludes(directCompiled.sql!, 'ORDER BY "period_key" DESC');
  assertEquals(directCompiled.params, ["2026-01"]);

  // 4. Raw QueryState.ordering without joins still resolves custom dbColumn
  const rawState = PgObligationCompletion.objects.all().state;
  rawState.ordering = [{ field: "periodKey", direction: "ASC" }];
  const rawCompiled = new PostgresQueryBuilder(rawState).buildSelect();
  assertStringIncludes(rawCompiled.sql!, 'ORDER BY "period_key" ASC');
});
