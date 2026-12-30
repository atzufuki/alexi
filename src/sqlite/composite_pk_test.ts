/**
 * SQLite CompositePrimaryKey DDL, CRUD, QuerySet & Migration Tests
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
  Q,
} from "@alexi/core/db";
import { SQLiteQueryBuilder } from "@alexi/core/db/dialects/sqlite";
import { MigrationSchemaEditor } from "@alexi/core/db/migrations";
import { SQLiteBackend } from "./backend.ts";

class SqliteObligation extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 100 });

  static objects = new Manager(SqliteObligation);
  static override meta = {
    dbTable: "sq_cpk_obligations",
  };
}

class SqliteObligationCompletion extends Model {
  id = new CompositePrimaryKey("obligation", "periodKey");
  obligation = new ForeignKey(SqliteObligation, {
    onDelete: OnDelete.CASCADE,
    relatedName: "completions",
  });
  periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
  status = new CharField({ maxLength: 20, default: "done" });
  score = new IntegerField({ default: 0 });
  externalCode = new CharField({
    maxLength: 50,
    unique: true,
    null: true,
    dbColumn: "external_code",
  });

  static objects = new Manager(SqliteObligationCompletion);
  static override meta = {
    dbTable: "sq_cpk_obligation_completions",
  };
}

class SqliteBadFkChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(SqliteObligationCompletion, {
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(SqliteBadFkChild);
  static override meta = {
    dbTable: "sq_cpk_bad_fk_child",
  };
}

class SqliteBadVirtualToFieldChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(SqliteObligationCompletion, {
    toField: "id",
    onDelete: OnDelete.CASCADE,
  });

  static objects = new Manager(SqliteBadVirtualToFieldChild);
  static override meta = {
    dbTable: "sq_cpk_bad_virtual_tofield_child",
  };
}

class SqliteCompletionAudit extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(SqliteObligationCompletion, {
    toField: "externalCode",
    onDelete: OnDelete.CASCADE,
    null: true,
    relatedName: "audits",
  });
  note = new CharField({ maxLength: 100 });

  static objects = new Manager(SqliteCompletionAudit);
  static override meta = {
    dbTable: "sq_cpk_completion_audits",
  };
}

Deno.test("SQLite CompositePrimaryKey: DDL emits PRIMARY KEY (col1, col2) and enforces constraints", async () => {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(SqliteObligation);
    await schema.createTable(SqliteObligationCompletion);

    const ddlStatements = schema.getGeneratedSQL().map((s) => s.sql);
    const completionDDL = ddlStatements.find((s) =>
      s.includes('"sq_cpk_obligation_completions"')
    )!;
    assertStringIncludes(
      completionDDL,
      'PRIMARY KEY ("obligation_id", "period_key")',
    );
    assertStringIncludes(completionDDL, '"obligation_id" INTEGER NOT NULL');
    assertStringIncludes(completionDDL, '"period_key" TEXT NOT NULL');

    // Verify PRAGMA table_info reflects composite PK positions (pk = 1, pk = 2)
    const cols = await backend.executeRaw<
      { name: string; pk: number; notnull: number }
    >(`PRAGMA table_info("sq_cpk_obligation_completions")`);
    const obCol = cols.find((c) => c.name === "obligation_id");
    const periodCol = cols.find((c) => c.name === "period_key");
    const idCol = cols.find((c) => c.name === "id");
    assertEquals(idCol, undefined); // virtual field creates no column
    assertEquals(obCol?.pk, 1);
    assertEquals(obCol?.notnull, 1);
    assertEquals(periodCol?.pk, 2);
    assertEquals(periodCol?.notnull, 1);

    // ForeignKey targeting composite-PK model is explicitly rejected
    await assertRejects(
      () => schema.createTable(SqliteBadFkChild),
      Error,
      "CompositePrimaryKey",
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("SQLite CompositePrimaryKey: full CRUD, lookups, ordering, reverse/last, annotate, bulk ops", async () => {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await backend.connect();

  try {
    const schema = backend.getSchemaEditor();
    await schema.createTable(SqliteObligation);
    await schema.createTable(SqliteObligationCompletion);

    const ob1 = await SqliteObligation.objects.using(backend).create({
      title: "Q1 Filing",
    });
    const ob2 = await SqliteObligation.objects.using(backend).create({
      title: "Q2 Filing",
    });

    const c1 = await SqliteObligationCompletion.objects.using(backend).create({
      obligation: ob1,
      periodKey: "2026-01",
      status: "done",
      score: 10,
    });
    const c2 = await SqliteObligationCompletion.objects.using(backend).create({
      pk: [ob1.id.get(), "2026-02"],
      status: "pending",
      score: 20,
    });
    const c3 = await SqliteObligationCompletion.objects.using(backend).create({
      pk: [ob2.id.get(), "2026-01"],
      status: "done",
      score: 30,
    });

    // Duplicate composite PK rejected by SQLite UNIQUE/PRIMARY KEY constraint
    await assertRejects(() =>
      SqliteObligationCompletion.objects.using(backend).create({
        pk: [ob1.id.get(), "2026-01"],
        status: "duplicate",
      })
    );

    // get({ pk }), filter({ pk__in }), exclude({ pk }), Q
    const fetched = await SqliteObligationCompletion.objects.using(backend).get(
      { pk: [ob1.id.get(), "2026-01"] },
    );
    assertEquals(fetched.score.get(), 10);

    const byIn = await SqliteObligationCompletion.objects.using(backend)
      .filter({
        pk__in: [
          [ob1.id.get(), "2026-01"],
          [ob2.id.get(), "2026-01"],
        ],
      })
      .orderBy("pk")
      .fetch();
    assertEquals(byIn.array().map((r) => r.pk), [
      [ob1.id.get(), "2026-01"],
      [ob2.id.get(), "2026-01"],
    ]);

    const excluded = await SqliteObligationCompletion.objects.using(backend)
      .exclude({ pk: [ob1.id.get(), "2026-02"] })
      .orderBy("-pk")
      .fetch();
    assertEquals(excluded.array().map((r) => r.pk), [
      [ob2.id.get(), "2026-01"],
      [ob1.id.get(), "2026-01"],
    ]);

    // last() uses reversed composite PK ordering without referencing non-existent "id"
    const lastRec = await SqliteObligationCompletion.objects.using(backend)
      .all()
      .last();
    assertEquals(lastRec?.pk, [ob2.id.get(), "2026-01"]);

    // annotate() uses GROUP BY on all composite PK columns
    const annotated = await SqliteObligationCompletion.objects.using(backend)
      .annotate({ rowCount: Count("*") })
      .orderBy("pk")
      .fetch();
    assertEquals(annotated.array().length, 3);

    // Reverse-FK annotate() on parent pointing to composite-PK child model
    // (including a parent with 0 children to verify LEFT JOIN counts 0, not 1)
    const ob3 = await SqliteObligation.objects.using(backend).create({
      title: "Q3 Filing",
    });
    const annotatedParents = await SqliteObligation.objects.using(backend)
      .annotate({ completionCount: Count("completions") })
      .orderBy("id")
      .fetch();
    assertEquals(
      annotatedParents.array().map((o) => ({
        id: o.id.get(),
        count: (o as unknown as Record<string, unknown>).completionCount,
      })),
      [
        { id: ob1.id.get(), count: 2 },
        { id: ob2.id.get(), count: 1 },
        { id: ob3.id.get(), count: 0 },
      ],
    );

    // Q OR lookup
    const qRes = await SqliteObligationCompletion.objects.using(backend)
      .filter(
        new Q({ pk: [ob1.id.get(), "2026-02"] }).or(
          new Q({ pk: [ob2.id.get(), "2026-01"] }),
        ),
      )
      .fetch();
    assertEquals(qRes.array().length, 2);

    // save() update + updateFields + refreshFromDb
    c1.status.set("verified");
    c1.score.set(99);
    await c1.save({ using: backend, updateFields: ["status"] });

    await fetched.refreshFromDb({ using: backend });
    assertEquals(fetched.status.get(), "verified");
    assertEquals(fetched.score.get(), 10);

    // bulkUpdate
    c2.score.set(25);
    c3.score.set(35);
    const updated = await SqliteObligationCompletion.objects.using(backend)
      .bulkUpdate([c2, c3], ["score"]);
    assertEquals(updated, 2);
    await c3.refreshFromDb({ using: backend });
    assertEquals(c3.score.get(), 35);

    // delete & existsById
    await c2.delete({ using: backend });
    assertEquals(
      await backend.existsById(SqliteObligationCompletion, [
        ob1.id.get(),
        "2026-02",
      ]),
      false,
    );

    // MigrationSchemaEditor createModel / deprecateModel round-trip
    const migEditor = new MigrationSchemaEditor(
      backend,
      backend.getMigrationSchemaEditor(),
      "0001_cpk",
    );
    await migEditor.deprecateModel(SqliteObligationCompletion);
    assertEquals(
      await backend.tableExists("sq_cpk_obligation_completions"),
      false,
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("SQLite CompositePrimaryKey: toField FK selectRelated, hydration, cross-relation filtering, and invalid FK rejection", async () => {
  const backend = new SQLiteBackend({ path: ":memory:" });
  await backend.connect();

  try {
    const schema = backend.getSchemaEditor();
    await schema.createTable(SqliteObligation);
    await schema.createTable(SqliteObligationCompletion);
    await schema.createTable(SqliteCompletionAudit);

    const ob1 = await SqliteObligation.objects.using(backend).create({
      title: "Q1 Filing",
    });
    const ob2 = await SqliteObligation.objects.using(backend).create({
      title: "Q2 Filing",
    });

    const c1 = await SqliteObligationCompletion.objects.using(backend).create({
      obligation: ob1,
      periodKey: "2026-01",
      status: "done",
      score: 10,
      externalCode: "EXT-001",
    });
    const c2 = await SqliteObligationCompletion.objects.using(backend).create({
      obligation: ob2,
      periodKey: "2026-02",
      status: "pending",
      score: 20,
      externalCode: "EXT-002",
    });

    await SqliteCompletionAudit.objects.using(backend).create({
      completion: c1,
      note: "audit-1",
    });
    await SqliteCompletionAudit.objects.using(backend).create({
      completion: c2,
      note: "audit-2",
    });
    await SqliteCompletionAudit.objects.using(backend).create({
      completion: null,
      note: "audit-null",
    });

    // 1. selectRelated() over toField hydrates composite-PK target from SQL JOIN
    //    and skips LEFT JOIN miss (NULL FK) cleanly
    const withRel = await SqliteCompletionAudit.objects.using(backend)
      .selectRelated("completion")
      .orderBy("id")
      .fetch();
    const rows = withRel.array();
    assertEquals(rows.length, 3);
    assertEquals(rows[0].completion.isLoaded(), true);
    assertEquals(rows[0].completion.get().pk, [ob1.id.get(), "2026-01"]);
    assertEquals(rows[0].completion.get().externalCode.get(), "EXT-001");
    assertEquals(rows[1].completion.isLoaded(), true);
    assertEquals(rows[1].completion.get().pk, [ob2.id.get(), "2026-02"]);
    assertEquals(rows[2].completion.id, null);
    assertEquals(rows[2].completion.get(), null);

    // 2. Nested selectRelated("completion__obligation") over toField
    const nested = await SqliteCompletionAudit.objects.using(backend)
      .selectRelated("completion__obligation")
      .filter({ note: "audit-1" })
      .first();
    assertEquals(nested?.completion.isLoaded(), true);
    assertEquals(nested?.completion.get().obligation.isLoaded(), true);
    assertEquals(
      nested?.completion.get().obligation.get().title.get(),
      "Q1 Filing",
    );

    // 3. Lazy ForeignKey.fetch() over toField
    const lazyAudit = await SqliteCompletionAudit.objects.using(backend)
      .get({ note: "audit-2" });
    assertEquals(lazyAudit.completion.isLoaded(), false);
    const lazyTarget = await lazyAudit.completion.fetch();
    assertEquals(lazyTarget?.pk, [ob2.id.get(), "2026-02"]);
    assertEquals(lazyTarget?.status.get(), "pending");

    // 4. Cross-relation filtering over toField (with & without selectRelated,
    //    including custom dbColumn "period_key", count(), Q, and multi-hop)
    const filteredWithSr = await SqliteCompletionAudit.objects.using(backend)
      .selectRelated("completion")
      .filter({ completion__status: "done" })
      .fetch();
    assertEquals(filteredWithSr.array().map((a) => a.note.get()), ["audit-1"]);
    assertEquals(filteredWithSr.array()[0].completion.isLoaded(), true);

    const filteredNoSr = await SqliteCompletionAudit.objects.using(backend)
      .filter({ completion__periodKey: "2026-02" })
      .fetch();
    assertEquals(filteredNoSr.array().map((a) => a.note.get()), ["audit-2"]);

    const countByToField = await SqliteCompletionAudit.objects.using(backend)
      .selectRelated("completion")
      .filter({ completion__periodKey: "2026-01" })
      .count();
    assertEquals(countByToField, 1);

    const qCross = await SqliteCompletionAudit.objects.using(backend)
      .filter(
        new Q({ completion__periodKey: "2026-01" }).or(
          new Q({ completion__status: "pending" }),
        ),
      )
      .orderBy("id")
      .fetch();
    assertEquals(qCross.array().map((a) => a.note.get()), [
      "audit-1",
      "audit-2",
    ]);

    const multiHop = await SqliteCompletionAudit.objects.using(backend)
      .filter({ completion__obligation__title: "Q2 Filing" })
      .fetch();
    assertEquals(multiHop.array().map((a) => a.note.get()), ["audit-2"]);

    // 5. Invalid composite-PK FKs (missing toField or pointing to virtual CompositePrimaryKey)
    //    fail clearly in SQLiteQueryBuilder (buildSelect + buildCount)
    assertThrows(
      () =>
        new SQLiteQueryBuilder(
          SqliteBadFkChild.objects.selectRelated("completion").state,
        ).buildSelect(),
      Error,
      "toField",
    );
    assertThrows(
      () =>
        new SQLiteQueryBuilder(
          SqliteBadFkChild.objects.selectRelated("completion").state,
        ).buildCount(),
      Error,
      "toField",
    );
    assertThrows(
      () =>
        new SQLiteQueryBuilder(
          SqliteBadFkChild.objects.filter({ completion__status: "done" }).state,
        ).buildSelect(),
      Error,
      "toField",
    );
    assertThrows(
      () =>
        new SQLiteQueryBuilder(
          SqliteBadVirtualToFieldChild.objects.selectRelated("completion")
            .state,
        ).buildSelect(),
      Error,
      "virtual/composite",
    );
  } finally {
    await backend.disconnect();
  }
});
