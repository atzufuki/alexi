/**
 * Comprehensive tests for Django 5.2-style CompositePrimaryKey support:
 * - Field validation & Model API (`pk`, `isPkSet`, `getPrimaryKeyFields`, `refreshFromDb`)
 * - Full ORM CRUD & QuerySet lookups on DenoKV and IndexedDB
 * - `OnDelete.CASCADE` when parent FK of a composite-PK model is deleted
 * - Migrations: `ModelState`, `StateComparator`, `generateMigrationFile`,
 *   round-trip replay idempotency, and `MigrationSchemaEditor` guards
 * - System checks (`models.E026`, `models.E042`, `fields.E347`)
 */

import "fake-indexeddb/auto";
import {
  assertEquals,
  assertExists,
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
  isCompositePrimaryKey,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
  OneToOneField,
  Q,
  serializePrimaryKeyValue,
  Sum,
  ValidationError,
} from "../mod.ts";
import { DenoKVBackend } from "../backends/denokv/mod.ts";
import { IndexedDBBackend } from "../backends/indexeddb/mod.ts";
import {
  buildProjectStateFromMigrations,
  generateMigrationFile,
  Migration,
  MigrationSchemaEditor,
  ModelState,
  ProjectState,
  StateComparator,
} from "../migrations/mod.ts";
import { createQueryState } from "../query/types.ts";
import { checkModels } from "../../management/checks/builtins.ts";

// ============================================================================
// Test Models
// ============================================================================

class CpkObligation extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(CpkObligation);
  static override meta = {
    dbTable: "cpk_obligations",
  };
}

class CpkObligationCompletion extends Model {
  id = new CompositePrimaryKey("obligation", "periodKey");
  obligation = new ForeignKey(CpkObligation, {
    onDelete: OnDelete.CASCADE,
    relatedName: "completions",
  });
  periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
  status = new CharField({ maxLength: 20, default: "done" });
  notes = new CharField({ maxLength: 200, blank: true, default: "" });

  static objects = new Manager(CpkObligationCompletion);
  static override meta = {
    dbTable: "cpk_obligation_completions",
  };
}

class CpkPureJunction extends Model {
  id = new CompositePrimaryKey("tenantId", "memberCode");
  tenantId = new IntegerField();
  memberCode = new CharField({ maxLength: 32 });

  static objects = new Manager(CpkPureJunction);
  static override meta = {
    dbTable: "cpk_pure_junctions",
  };
}

// ============================================================================
// CompositePrimaryKey Field & Model API Tests
// ============================================================================

Deno.test("CompositePrimaryKey: constructor validation and metadata", () => {
  assertThrows(
    () => new CompositePrimaryKey(),
    Error,
    "at least 2 field names",
  );
  assertThrows(
    () => new CompositePrimaryKey("onlyOne"),
    Error,
    "at least 2 field names",
  );
  assertThrows(
    () => new CompositePrimaryKey("a", "a"),
    Error,
    "duplicate field name",
  );
  assertThrows(
    () => new CompositePrimaryKey("a", "  "),
    Error,
    "non-empty strings",
  );

  const pk = new CompositePrimaryKey("obligation", "periodKey");
  assertEquals(pk.fields, ["obligation", "periodKey"]);
  assertEquals(pk.options.primaryKey, true);
  assertEquals(pk.options.editable, false);
  assertEquals(pk.contributesToColumns(), false);
  assertEquals(isCompositePrimaryKey(pk), true);
  assertEquals(isCompositePrimaryKey(new AutoField()), false);

  const cloned = pk.clone();
  assertEquals(cloned.fields, ["obligation", "periodKey"]);
  assertEquals(pk.serialize().fields, ["obligation", "periodKey"]);
  assertEquals(
    serializePrimaryKeyValue([1, "2026-01"]),
    JSON.stringify([1, "2026-01"]),
  );
});

Deno.test("CompositePrimaryKey: Model pk getter, setter, isPkSet, toString, clone", () => {
  const item = new CpkObligationCompletion();
  assertEquals(item.hasCompositePrimaryKey(), true);
  assertEquals(item.getPrimaryKeyFields().map((f) => f.name), [
    "obligation",
    "periodKey",
  ]);
  assertEquals(item.getPrimaryKeyFields().map((f) => f.getColumnName()), [
    "obligation_id",
    "period_key",
  ]);
  assertEquals(item.isPkSet(), false);
  assertEquals(item.pk, null);
  assertEquals(item.toString(), "<CpkObligationCompletion: unsaved>");

  // Partial PK is still unset
  item.obligation.set(10 as never);
  assertEquals(item.isPkSet(), false);
  assertEquals(item.pk, null);
  assertEquals(item.getPrimaryKeyValues(), [10, null]);

  // Complete PK
  item.periodKey.set("2026-01");
  assertEquals(item.isPkSet(), true);
  assertEquals(item.pk, [10, "2026-01"]);
  assertEquals(item.toString(), "<CpkObligationCompletion: (10, 2026-01)>");

  // Setting via pk tuple
  item.pk = [20, "2026-02"];
  assertEquals(item.obligation.id, 20);
  assertEquals(item.periodKey.get(), "2026-02");
  assertEquals(item.pk, [20, "2026-02"]);

  // Invalid pk tuple rejected
  assertThrows(
    () => {
      item.pk = [20];
    },
    Error,
    "expects an array of 2 values",
  );
  assertThrows(
    () => {
      item.pk = "20,2026-02";
    },
    Error,
    "expects an array of 2 values",
  );

  // Clone preserves constituent values without touching virtual field
  const cloned = item.clone();
  assertEquals(cloned.pk, [20, "2026-02"]);
  assertEquals(cloned.status.get(), "done");

  // Clearing pk sets all components to null
  item.pk = null;
  assertEquals(item.isPkSet(), false);
  assertEquals(item.obligation.id, null);
  assertEquals(item.periodKey.get(), null);

  // Model.create with pk tuple
  const created = CpkObligationCompletion.create({
    pk: [30, "2026-03"],
    status: "pending",
  });
  assertEquals(created.pk, [30, "2026-03"]);
  assertEquals(created.status.get(), "pending");
});

// ============================================================================
// DenoKV Full CRUD, QuerySet Lookups, Validation & OnDelete Cascade
// ============================================================================

Deno.test("CompositePrimaryKey (DenoKV): full CRUD, lookups, refreshFromDb, validation, cascade", async () => {
  const backend = new DenoKVBackend({
    name: "cpk_denokv_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(CpkObligation);
    await schema.createTable(CpkObligationCompletion);

    const ob1 = await CpkObligation.objects.using(backend).create({
      name: "Monthly VAT",
    });
    const ob2 = await CpkObligation.objects.using(backend).create({
      name: "Payroll Tax",
    });

    // Create via Manager.create (using FK model instance + field)
    const c1 = await CpkObligationCompletion.objects.using(backend).create({
      obligation: ob1,
      periodKey: "2026-01",
      status: "done",
      notes: "Filed on time",
    });
    assertEquals(c1.pk, [ob1.id.get(), "2026-01"]);

    // Create via pk tuple
    const c2 = await CpkObligationCompletion.objects.using(backend).create({
      pk: [ob1.id.get(), "2026-02"],
      status: "pending",
    });
    assertEquals(c2.pk, [ob1.id.get(), "2026-02"]);

    // Create via Model.save()
    const c3 = new CpkObligationCompletion();
    c3.pk = [ob2.id.get(), "2026-01"];
    c3.status.set("done");
    await c3.save({ using: backend });
    assertEquals(c3.isPersisted, true);

    // Duplicate composite PK rejected on insert
    const dup = new CpkObligationCompletion();
    dup.pk = [ob1.id.get(), "2026-01"];
    await assertRejects(
      () => dup.save({ using: backend }),
      Error,
      "Unique constraint violation",
    );

    // validateUnique detects duplicate unsaved composite PK
    await assertRejects(
      () => dup.validateUnique([], { using: backend }),
      ValidationError,
    );

    // Incomplete composite PK rejected on save
    const incomplete = new CpkObligationCompletion();
    incomplete.obligation.set(ob1);
    await assertRejects(
      () => incomplete.save({ using: backend }),
      Error,
      "all composite primary key fields",
    );

    // get({ pk: [...] }) — both raw ID and Model instance in tuple
    const fetched1 = await CpkObligationCompletion.objects.using(backend).get({
      pk: [ob1.id.get(), "2026-01"],
    });
    assertEquals(fetched1.notes.get(), "Filed on time");

    const fetchedByInst = await CpkObligationCompletion.objects.using(backend)
      .get({ pk: [ob1, "2026-01"] });
    assertEquals(fetchedByInst.pk, [ob1.id.get(), "2026-01"]);

    // filter({ pk__in: [...] })
    const inMatches = await CpkObligationCompletion.objects.using(backend)
      .filter({
        pk__in: [
          [ob1.id.get(), "2026-01"],
          [ob2.id.get(), "2026-01"],
        ],
      })
      .orderBy("pk")
      .fetch();
    assertEquals(inMatches.array().map((x) => x.pk), [
      [ob1.id.get(), "2026-01"],
      [ob2.id.get(), "2026-01"],
    ]);

    // exclude({ pk: [...] })
    const excluded = await CpkObligationCompletion.objects.using(backend)
      .exclude({ pk: [ob1.id.get(), "2026-02"] })
      .orderBy("-pk")
      .fetch();
    assertEquals(excluded.array().map((x) => x.pk), [
      [ob2.id.get(), "2026-01"],
      [ob1.id.get(), "2026-01"],
    ]);

    // Q expression with composite pk
    const qMatches = await CpkObligationCompletion.objects.using(backend)
      .filter(
        new Q({ pk: [ob1.id.get(), "2026-01"] }).or(
          new Q({ pk: [ob2.id.get(), "2026-01"] }),
        ),
      )
      .fetch();
    assertEquals(qMatches.array().length, 2);

    // Unsupported lookup on composite pk throws clearly
    assertThrows(
      () =>
        CpkObligationCompletion.objects.using(backend).filter({
          pk__contains: "2026",
        }),
      Error,
      "Unsupported lookup 'contains' for CompositePrimaryKey",
    );

    // Update + partialUpdate (updateFields) + refreshFromDb
    fetched1.status.set("audited");
    fetched1.notes.set("Updated note");
    await fetched1.save({ using: backend, updateFields: ["status"] });

    await c1.refreshFromDb({ using: backend });
    assertEquals(c1.status.get(), "audited");
    assertEquals(c1.notes.get(), "Filed on time"); // untouched by updateFields

    // Full save update
    c1.notes.set("Full update note");
    await c1.save({ using: backend });
    await fetched1.refreshFromDb({ using: backend });
    assertEquals(fetched1.notes.get(), "Full update note");

    // bulkUpdate
    c1.status.set("closed");
    c2.status.set("closed");
    const bulkCount = await CpkObligationCompletion.objects.using(backend)
      .bulkUpdate([c1, c2], ["status"]);
    assertEquals(bulkCount, 2);
    await c2.refreshFromDb({ using: backend });
    assertEquals(c2.status.get(), "closed");

    // updateMany
    const updatedMany = await CpkObligationCompletion.objects.using(backend)
      .filter({ pk: [ob2.id.get(), "2026-01"] })
      .update({ status: "archived" });
    assertEquals(updatedMany, 1);
    await c3.refreshFromDb({ using: backend });
    assertEquals(c3.status.get(), "archived");

    // Delete single instance
    await c2.delete({ using: backend });
    assertEquals(
      await backend.existsById(CpkObligationCompletion, [
        ob1.id.get(),
        "2026-02",
      ]),
      false,
    );

    // Deleting parent obligation cascades to composite-PK child rows
    await ob1.delete({ using: backend });
    assertEquals(
      await CpkObligationCompletion.objects.using(backend).filter({
        obligation: ob1.id.get(),
      }).count(),
      0,
    );
    // ob2's completion remains intact
    assertEquals(
      await CpkObligationCompletion.objects.using(backend).count(),
      1,
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("CompositePrimaryKey: in-memory QuerySet pk filtering with custom dbColumn", async () => {
  const backend = new DenoKVBackend({
    name: "cpk_in_memory_dbcol_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(CpkObligation);
    await schema.createTable(CpkObligationCompletion);

    const ob1 = await CpkObligation.objects.using(backend).create({
      name: "Monthly VAT",
    });
    const ob2 = await CpkObligation.objects.using(backend).create({
      name: "Payroll Tax",
    });

    await CpkObligationCompletion.objects.using(backend).create({
      obligation: ob1,
      periodKey: "2026-01",
      status: "done",
    });
    await CpkObligationCompletion.objects.using(backend).create({
      obligation: ob1,
      periodKey: "2026-02",
      status: "pending",
    });
    await CpkObligationCompletion.objects.using(backend).create({
      obligation: ob2,
      periodKey: "2026-01",
      status: "done",
    });

    // Fetch all rows once so subsequent filter()/exclude() run in memory
    const fetched = await CpkObligationCompletion.objects.using(backend)
      .orderBy("pk")
      .fetch();
    assertEquals(fetched.array().length, 3);

    // filter({ pk: [...] }) matches despite periodKey having dbColumn: "period_key"
    const exactMatch = fetched.filter({ pk: [ob1.id.get(), "2026-01"] });
    assertEquals(exactMatch.array().map((r) => r.pk), [
      [ob1.id.get(), "2026-01"],
    ]);

    // filter({ pk: [ModelInstance, ...] }) also matches in memory
    const modelInstMatch = fetched.filter({ pk: [ob2, "2026-01"] });
    assertEquals(modelInstMatch.array().map((r) => r.pk), [
      [ob2.id.get(), "2026-01"],
    ]);

    // filter({ pk__in: [...] }) matches in memory
    const inMatches = fetched.filter({
      pk__in: [
        [ob1.id.get(), "2026-01"],
        [ob2.id.get(), "2026-01"],
      ],
    });
    assertEquals(inMatches.array().map((r) => r.pk), [
      [ob1.id.get(), "2026-01"],
      [ob2.id.get(), "2026-01"],
    ]);

    // exclude({ pk: [...] }) excludes the matching row in memory
    const excluded = fetched.exclude({ pk: [ob1.id.get(), "2026-02"] });
    assertEquals(excluded.array().map((r) => r.pk), [
      [ob1.id.get(), "2026-01"],
      [ob2.id.get(), "2026-01"],
    ]);

    // Q expression with composite pk in memory
    const qMatches = fetched.filter(
      new Q({ pk: [ob1.id.get(), "2026-02"] }).or(
        new Q({ pk: [ob2.id.get(), "2026-01"] }),
      ),
    );
    assertEquals(qMatches.array().map((r) => r.pk), [
      [ob1.id.get(), "2026-02"],
      [ob2.id.get(), "2026-01"],
    ]);
  } finally {
    await backend.disconnect();
  }
});

Deno.test("CompositePrimaryKey (DenoKV): bulkInsert rejects in-batch and existing-row duplicates atomically", async () => {
  const backend = new DenoKVBackend({
    name: "cpk_denokv_bulkinsert_dup_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(CpkObligation);
    await schema.createTable(CpkObligationCompletion);

    const ob = await CpkObligation.objects.using(backend).create({
      name: "Quarterly Report",
    });

    // Seed initial rows via bulkCreate
    const initial = await CpkObligationCompletion.objects.using(backend)
      .bulkCreate([
        { pk: [ob.id.get(), "2026-01"], status: "original", notes: "keep me" },
        { pk: [ob.id.get(), "2026-02"], status: "original", notes: "keep 2" },
      ]);
    assertEquals(initial.length, 2);

    // 1. In-batch duplicate composite PK is rejected and writes nothing
    await assertRejects(
      () =>
        CpkObligationCompletion.objects.using(backend).bulkCreate([
          { pk: [ob.id.get(), "2026-03"], status: "batch-a" },
          { pk: [ob.id.get(), "2026-03"], status: "batch-b" },
        ]),
      Error,
      "Unique constraint violation",
    );
    assertEquals(
      await backend.existsById(CpkObligationCompletion, [
        ob.id.get(),
        "2026-03",
      ]),
      false,
    );

    // 2. Duplicate against an existing row is rejected atomically:
    //    - existing row is NOT overwritten
    //    - other new rows in the same batch are NOT committed
    await assertRejects(
      () =>
        CpkObligationCompletion.objects.using(backend).bulkCreate([
          { pk: [ob.id.get(), "2026-04"], status: "should-rollback" },
          {
            pk: [ob.id.get(), "2026-01"],
            status: "overwritten",
            notes: "corrupted",
          },
        ]),
      Error,
      "Unique constraint violation",
    );

    const untouched = await CpkObligationCompletion.objects.using(backend).get({
      pk: [ob.id.get(), "2026-01"],
    });
    assertEquals(untouched.status.get(), "original");
    assertEquals(untouched.notes.get(), "keep me");
    assertEquals(
      await backend.existsById(CpkObligationCompletion, [
        ob.id.get(),
        "2026-04",
      ]),
      false,
    );
    assertEquals(
      await CpkObligationCompletion.objects.using(backend).count(),
      2,
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("CompositePrimaryKey (DenoKV): concurrent insert() enforces uniqueness atomically without silent overwrite", async () => {
  const backend = new DenoKVBackend({
    name: "cpk_denokv_concurrent_insert_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(CpkObligation);
    await schema.createTable(CpkObligationCompletion);

    const ob = await CpkObligation.objects.using(backend).create({
      name: "Race Target",
    });

    const writers = Array.from({ length: 8 }, (_, idx) => `writer-${idx}`);
    const results = await Promise.allSettled(
      writers.map((label) =>
        CpkObligationCompletion.objects.using(backend).create({
          pk: [ob.id.get(), "2026-race"],
          status: label,
          notes: `payload-${label}`,
        })
      ),
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<CpkObligationCompletion> =>
        r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    assertEquals(fulfilled.length, 1);
    assertEquals(rejected.length, writers.length - 1);
    for (const rej of rejected) {
      assertStringIncludes(
        String(rej.reason),
        "Unique constraint violation",
      );
    }

    // Stored record matches the single winning writer (no silent overwrite)
    const winnerLabel = fulfilled[0].value.status.get();
    const stored = await CpkObligationCompletion.objects.using(backend).get({
      pk: [ob.id.get(), "2026-race"],
    });
    assertEquals(stored.status.get(), winnerLabel);
    assertEquals(stored.notes.get(), `payload-${winnerLabel}`);
    assertEquals(
      await CpkObligationCompletion.objects.using(backend).count(),
      1,
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("CompositePrimaryKey (DenoKV): toField selectRelated resolves custom dbColumn and rejects invalid composite FK", async () => {
  class CpkTaggedTarget extends Model {
    id = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField();
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
    externalCode = new CharField({
      maxLength: 40,
      unique: true,
      dbColumn: "external_code",
    });

    static objects = new Manager(CpkTaggedTarget);
    static override meta = { dbTable: "cpk_tagged_targets" };
  }

  class CpkValidRef extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkTaggedTarget, {
      toField: "externalCode",
      onDelete: OnDelete.CASCADE,
    });
    label = new CharField({ maxLength: 50 });

    static objects = new Manager(CpkValidRef);
    static override meta = { dbTable: "cpk_valid_refs" };
  }

  class CpkInvalidRef extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkTaggedTarget, {
      onDelete: OnDelete.CASCADE,
    });

    static objects = new Manager(CpkInvalidRef);
    static override meta = { dbTable: "cpk_invalid_refs" };
  }

  const backend = new DenoKVBackend({
    name: "cpk_denokv_tofield_sr_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const t1 = await CpkTaggedTarget.objects.using(backend).create({
      tenantId: 1,
      periodKey: "2026-05",
      externalCode: "CODE-5",
    });
    await CpkValidRef.objects.using(backend).create({
      target: t1,
      label: "linked",
    });

    const loaded = await CpkValidRef.objects.using(backend)
      .selectRelated("target")
      .fetch();
    assertEquals(loaded.array().length, 1);
    assertEquals(loaded.array()[0].target.isLoaded(), true);
    assertEquals(loaded.array()[0].target.get().pk, [1, "2026-05"]);
    assertEquals(loaded.array()[0].target.get().externalCode.get(), "CODE-5");

    // Invalid composite-PK FK without toField fails clearly in selectRelated()
    const bad = new CpkInvalidRef();
    bad.target.set("CODE-5" as unknown as CpkTaggedTarget);
    await bad.save({ using: backend });
    await assertRejects(
      () =>
        CpkInvalidRef.objects.using(backend).selectRelated("target").fetch(),
      Error,
      "toField",
    );
  } finally {
    await backend.disconnect();
  }
});

Deno.test("CompositePrimaryKey (DenoKV & IndexedDB): NoSQL nested FK filters with toField + dbColumn and DenoKV reverse-FK annotations", async () => {
  class CpkNoSqlTarget extends Model {
    id = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField({ dbColumn: "tenant_id" });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
    externalCode = new CharField({
      maxLength: 40,
      unique: true,
      dbColumn: "external_code",
    });

    static objects = new Manager(CpkNoSqlTarget);
    static override meta = { dbTable: "cpk_nosql_targets" };
  }

  class CpkNoSqlRef extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkNoSqlTarget, {
      toField: "externalCode",
      relatedName: "refs",
      onDelete: OnDelete.CASCADE,
    });
    label = new CharField({ maxLength: 50 });
    weight = new IntegerField({ dbColumn: "ref_weight", default: 1 });

    static objects = new Manager(CpkNoSqlRef);
    static override meta = { dbTable: "cpk_nosql_refs" };
  }

  class CpkNoSqlLeaf extends Model {
    id = new AutoField({ primaryKey: true });
    ref = new ForeignKey(CpkNoSqlRef, {
      onDelete: OnDelete.CASCADE,
    });
    tag = new CharField({ maxLength: 50 });

    static objects = new Manager(CpkNoSqlLeaf);
    static override meta = { dbTable: "cpk_nosql_leaves" };
  }

  class CpkNoSqlInvalidRef extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkNoSqlTarget, {
      onDelete: OnDelete.CASCADE,
    });

    static objects = new Manager(CpkNoSqlInvalidRef);
    static override meta = { dbTable: "cpk_nosql_invalid_refs" };
  }

  // --- 1. DenoKV: nested FK filters (1-hop & 2-hop, toField + custom dbColumn) + reverse-FK annotations ---
  const kvBackend = new DenoKVBackend({
    name: "cpk_denokv_tofield_nested_annotate_test",
    path: ":memory:",
  });
  await kvBackend.connect();

  try {
    const t1 = await CpkNoSqlTarget.objects.using(kvBackend).create({
      tenantId: 1,
      periodKey: "2026-05",
      externalCode: "EXT-A",
    });
    const t2 = await CpkNoSqlTarget.objects.using(kvBackend).create({
      tenantId: 2,
      periodKey: "2026-06",
      externalCode: "EXT-B",
    });
    await CpkNoSqlTarget.objects.using(kvBackend).create({
      tenantId: 3,
      periodKey: "2026-07",
      externalCode: "EXT-C",
    });

    const r1 = await CpkNoSqlRef.objects.using(kvBackend).create({
      target: t1,
      label: "ref-a1",
      weight: 10,
    });
    await CpkNoSqlRef.objects.using(kvBackend).create({
      target: t1,
      label: "ref-a2",
      weight: 5,
    });
    const r3 = await CpkNoSqlRef.objects.using(kvBackend).create({
      target: t2,
      label: "ref-b1",
      weight: 7,
    });

    await CpkNoSqlLeaf.objects.using(kvBackend).create({
      ref: r1,
      tag: "leaf-a1",
    });
    await CpkNoSqlLeaf.objects.using(kvBackend).create({
      ref: r3,
      tag: "leaf-b1",
    });

    // Single-hop nested filter through toField + custom dbColumn ("period_key")
    const refsForMay = await CpkNoSqlRef.objects.using(kvBackend)
      .filter({ target__periodKey: "2026-05" })
      .orderBy("label")
      .fetch();
    assertEquals(
      refsForMay.array().map((r) => r.label.get()),
      ["ref-a1", "ref-a2"],
    );

    // Count with nested filter through toField + custom dbColumn ("tenant_id")
    assertEquals(
      await CpkNoSqlRef.objects.using(kvBackend)
        .filter({ target__tenantId: 2 })
        .count(),
      1,
    );

    // Multi-hop nested filter (exercises fetchIdsMatchingFilters + toField + dbColumn)
    const leavesForJune = await CpkNoSqlLeaf.objects.using(kvBackend)
      .filter({ ref__target__periodKey: "2026-06" })
      .fetch();
    assertEquals(
      leavesForJune.array().map((l) => l.tag.get()),
      ["leaf-b1"],
    );

    // Compound Q with nested toField filter
    const qRefs = await CpkNoSqlRef.objects.using(kvBackend)
      .filter(
        new Q({ target__periodKey: "2026-05" }).or(
          new Q({ target__externalCode: "EXT-B" }),
        ),
      )
      .fetch();
    assertEquals(qRefs.array().length, 3);

    // Reverse-FK annotations on composite-PK parent over toField ("external_code")
    // including custom dbColumn ("ref_weight") and a parent with 0 children
    const annotated = await CpkNoSqlTarget.objects.using(kvBackend)
      .annotate({
        refCount: Count("refs"),
        totalWeight: Sum("refs__weight"),
      })
      .orderBy("pk")
      .fetch();
    assertEquals(
      annotated.array().map((t) => ({
        code: t.externalCode.get(),
        refCount: (t as unknown as Record<string, unknown>).refCount,
        totalWeight: (t as unknown as Record<string, unknown>).totalWeight,
      })),
      [
        { code: "EXT-A", refCount: 2, totalWeight: 15 },
        { code: "EXT-B", refCount: 1, totalWeight: 7 },
        { code: "EXT-C", refCount: 0, totalWeight: null },
      ],
    );

    // Invalid composite-PK FK without toField fails clearly in nested filters
    await assertRejects(
      () =>
        CpkNoSqlInvalidRef.objects.using(kvBackend)
          .filter({ target__periodKey: "2026-05" })
          .fetch(),
      Error,
      "toField",
    );
  } finally {
    await kvBackend.disconnect();
  }

  // --- 2. IndexedDB: nested FK filters (1-hop & 2-hop, toField + custom dbColumn) ---
  const idbBackend = new IndexedDBBackend({
    name: `cpk_idb_tofield_nested_${Date.now()}_${Math.random()}`,
    version: 1,
  });
  await idbBackend.connect();

  try {
    const schema = idbBackend.getMigrationSchemaEditor();
    await schema.createTable(CpkNoSqlTarget);
    await schema.createTable(CpkNoSqlRef);
    await schema.createTable(CpkNoSqlLeaf);

    const t1 = await CpkNoSqlTarget.objects.using(idbBackend).create({
      tenantId: 10,
      periodKey: "2026-Q1",
      externalCode: "IDB-1",
    });
    const t2 = await CpkNoSqlTarget.objects.using(idbBackend).create({
      tenantId: 20,
      periodKey: "2026-Q2",
      externalCode: "IDB-2",
    });

    const r1 = await CpkNoSqlRef.objects.using(idbBackend).create({
      target: t1,
      label: "idb-ref-1",
      weight: 4,
    });
    const r2 = await CpkNoSqlRef.objects.using(idbBackend).create({
      target: t2,
      label: "idb-ref-2",
      weight: 8,
    });

    await CpkNoSqlLeaf.objects.using(idbBackend).create({
      ref: r1,
      tag: "idb-leaf-1",
    });
    await CpkNoSqlLeaf.objects.using(idbBackend).create({
      ref: r2,
      tag: "idb-leaf-2",
    });

    const idbSingleHop = await CpkNoSqlRef.objects.using(idbBackend)
      .filter({ target__periodKey: "2026-Q1" })
      .fetch();
    assertEquals(
      idbSingleHop.array().map((r) => r.label.get()),
      ["idb-ref-1"],
    );

    const idbMultiHop = await CpkNoSqlLeaf.objects.using(idbBackend)
      .filter({ ref__target__periodKey: "2026-Q2" })
      .fetch();
    assertEquals(
      idbMultiHop.array().map((l) => l.tag.get()),
      ["idb-leaf-2"],
    );

    // Non-matching nested filter returns empty; negated returns all rows
    assertEquals(
      await CpkNoSqlRef.objects.using(idbBackend)
        .filter({ target__periodKey: "2099-Q9" })
        .count(),
      0,
    );
    assertEquals(
      await CpkNoSqlRef.objects.using(idbBackend)
        .exclude({ target__periodKey: "2099-Q9" })
        .count(),
      2,
    );

    await assertRejects(
      () =>
        CpkNoSqlInvalidRef.objects.using(idbBackend)
          .filter({ target__periodKey: "2026-Q1" })
          .fetch(),
      Error,
      "toField",
    );
  } finally {
    await idbBackend.disconnect();
  }
});

// ============================================================================
// IndexedDB Full CRUD & Compound keyPath Schema Editor
// ============================================================================

Deno.test("CompositePrimaryKey (IndexedDB): compound keyPath schema & CRUD", async () => {
  const dbName = `cpk_idb_test_${Date.now()}_${Math.random()}`;
  const backend = new IndexedDBBackend({ name: dbName, version: 1 });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(CpkPureJunction);

    // Create two records sharing tenantId but different memberCode
    const j1 = await CpkPureJunction.objects.using(backend).create({
      tenantId: 1,
      memberCode: "alpha",
    });
    const j2 = await CpkPureJunction.objects.using(backend).create({
      tenantId: 1,
      memberCode: "beta",
    });
    assertEquals(j1.pk, [1, "alpha"]);
    assertEquals(j2.pk, [1, "beta"]);

    // Duplicate composite PK rejected by IndexedDB compound keyPath
    await assertRejects(
      () =>
        CpkPureJunction.objects.using(backend).create({
          tenantId: 1,
          memberCode: "alpha",
        }),
    );

    // getById / existsById / get({ pk }) / filter({ pk__in })
    assertEquals(
      await backend.existsById(CpkPureJunction, [1, "alpha"]),
      true,
    );
    assertEquals(
      await backend.existsById(CpkPureJunction, [1, "gamma"]),
      false,
    );
    const fetched = await CpkPureJunction.objects.using(backend).get({
      pk: [1, "beta"],
    });
    assertEquals(fetched.memberCode.get(), "beta");

    // With mutable columns (CpkObligationCompletion)
    await schema.createTable(CpkObligationCompletion);
    const c1 = await CpkObligationCompletion.objects.using(backend).create({
      pk: [7, "2026-04"],
      status: "open",
      notes: "initial",
    });
    c1.status.set("done");
    await c1.save({ using: backend, updateFields: ["status"] });

    const reloaded = new CpkObligationCompletion();
    reloaded.pk = [7, "2026-04"];
    await reloaded.refreshFromDb({ using: backend });
    assertEquals(reloaded.status.get(), "done");
    assertEquals(reloaded.notes.get(), "initial");

    // bulkCreate + bulkUpdate + deleteMany
    const batch = await CpkObligationCompletion.objects.using(backend)
      .bulkCreate([
        { pk: [8, "2026-01"], status: "open" },
        { pk: [8, "2026-02"], status: "open" },
      ]);
    assertEquals(batch.length, 2);

    batch[0].status.set("done");
    batch[1].status.set("done");
    const updated = await CpkObligationCompletion.objects.using(backend)
      .bulkUpdate(batch, ["status"]);
    assertEquals(updated, 2);

    const deleted = await CpkObligationCompletion.objects.using(backend)
      .filter({ pk__in: [[8, "2026-01"], [8, "2026-02"]] })
      .delete();
    assertEquals(deleted, 2);

    // Single delete
    await reloaded.delete({ using: backend });
    assertEquals(
      await backend.existsById(CpkObligationCompletion, [7, "2026-04"]),
      false,
    );
  } finally {
    await backend.disconnect();
  }
});

// ============================================================================
// Migrations: ModelState, StateComparator, Codegen & SchemaEditor Guards
// ============================================================================

Deno.test("CompositePrimaryKey: makemigrations codegen, diffing & replay idempotency", async () => {
  const fromState = ProjectState.empty();
  const toState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["obligations", [CpkObligation, CpkObligationCompletion]],
    ]),
  );

  // ModelState captures compositeFields
  const compState = toState.getModel("obligations.CpkObligationCompletion");
  assertExists(compState);
  assertEquals(compState.getField("id")?.type, "CompositePrimaryKey");
  assertEquals(compState.getField("id")?.compositeFields, [
    "obligation",
    "periodKey",
  ]);

  const comparator = new StateComparator();
  const changes = comparator.compare(fromState, toState);
  assertEquals(changes.length, 2);

  const generated = generateMigrationFile({
    appLabel: "obligations",
    migrationName: "0001_initial",
    changes,
    fromState,
    toState,
    createdAt: "2026-01-01T00:00:00.000Z",
  });

  assertStringIncludes(generated, "CompositePrimaryKey");
  assertStringIncludes(
    generated,
    `id = new CompositePrimaryKey("obligation", "periodKey");`,
  );
  assertStringIncludes(
    generated,
    `await schema.createModel(CpkObligationCompletion);`,
  );

  // Replay migration in record-only mode -> second makemigrations diff is EMPTY
  class ReplayMigration extends Migration {
    readonly name = "0001_initial";
    async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.createModel(CpkObligation);
      await schema.createModel(CpkObligationCompletion);
    }
  }

  const replayed = await buildProjectStateFromMigrations([
    {
      name: "0001_initial",
      appLabel: "obligations",
      filePath: "0001_initial.ts",
      migration: new ReplayMigration(),
    },
  ]);
  const secondDiff = comparator.compare(replayed, toState);
  assertEquals(secondDiff, []);

  // Changing CompositePrimaryKey fields is detected by comparator & flagged in codegen
  class AlteredCompletion extends Model {
    id = new CompositePrimaryKey("obligation", "periodKey", "status");
    obligation = new ForeignKey(CpkObligation, {
      onDelete: OnDelete.CASCADE,
      relatedName: "completions",
    });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
    status = new CharField({ maxLength: 20, default: "done" });
    notes = new CharField({ maxLength: 200, blank: true, default: "" });

    static override meta = {
      dbTable: "cpk_obligation_completions",
    };
  }
  Object.defineProperty(AlteredCompletion, "name", {
    value: "CpkObligationCompletion",
  });

  const alteredState = ProjectState.fromModels(
    new Map<string, Array<new () => Model>>([
      ["obligations", [CpkObligation, AlteredCompletion]],
    ]),
  );
  const alterDiff = comparator.compare(toState, alteredState);
  assertEquals(alterDiff.length, 1);
  assertEquals(alterDiff[0].type, "alter_field");
  if (alterDiff[0].type === "alter_field") {
    assertEquals(alterDiff[0].fieldName, "id");
    assertEquals(alterDiff[0].changes, ["fields"]);
  }

  const alterCode = generateMigrationFile({
    appLabel: "obligations",
    migrationName: "0002_alter_pk",
    changes: alterDiff,
    fromState: toState,
    toState: alteredState,
  });
  assertStringIncludes(
    alterCode,
    "Altering CompositePrimaryKey CpkObligationCompletion.id requires recreating the table",
  );
  assertStringIncludes(alterCode, "throw new Error(");
});

Deno.test("CompositePrimaryKey: MigrationSchemaEditor rejects addField/alterField/deprecateField", async () => {
  const backend = new DenoKVBackend({
    name: "cpk_mig_guard_test",
    path: ":memory:",
  });
  await backend.connect();

  try {
    const editor = new MigrationSchemaEditor(
      backend,
      backend.getMigrationSchemaEditor({ dryRun: true }),
      "0002_test",
      { dryRun: true },
    );

    await assertRejects(
      () =>
        editor.addField(
          CpkObligation,
          "cpk",
          new CompositePrimaryKey("id", "name"),
        ),
      Error,
      "Cannot add CompositePrimaryKey",
    );

    await assertRejects(
      () =>
        editor.alterField(
          CpkObligationCompletion,
          "id",
          new CompositePrimaryKey("obligation", "periodKey"),
        ),
      Error,
      "Cannot alter CompositePrimaryKey",
    );

    await assertRejects(
      () => editor.deprecateField(CpkObligationCompletion, "id"),
      Error,
      "Cannot deprecate CompositePrimaryKey",
    );
  } finally {
    await backend.disconnect();
  }
});

// ============================================================================
// System Checks (models.E026, models.E042, fields.E347)
// ============================================================================

Deno.test("CompositePrimaryKey: system checks validate rules and reject ForeignKey targets", () => {
  const ctx = (models: Array<new () => Model>) => ({
    appConfigs: [],
    models,
    settings: null,
    databases: null,
  });

  // Valid composite-PK model passes with 0 errors
  const validMsgs = checkModels(ctx([CpkObligation, CpkObligationCompletion]));
  assertEquals(validMsgs, []);

  // Invalid: CompositePrimaryKey combined with another primaryKey: true -> models.E026
  class DualPkModel extends Model {
    pkField = new CompositePrimaryKey("a", "b");
    a = new IntegerField({ primaryKey: true });
    b = new CharField({ maxLength: 10 });
    static override meta = { dbTable: "cpk_chk_dual" };
  }
  const dualMsgs = checkModels(ctx([DualPkModel]));
  assertEquals(dualMsgs.some((m) => m.id === "models.E026"), true);

  // Invalid: nonexistent, nullable, and AutoField members -> models.E042
  class BadMembersModel extends Model {
    id = new CompositePrimaryKey("missingField", "nullableCol", "autoCol");
    nullableCol = new CharField({ maxLength: 10, null: true });
    autoCol = new AutoField({ primaryKey: false });
    static override meta = { dbTable: "cpk_chk_bad_members" };
  }
  const badMemberMsgs = checkModels(ctx([BadMembersModel]));
  assertEquals(
    badMemberMsgs.filter((m) => m.id === "models.E042").length,
    3,
  );

  // Invalid: ForeignKey targeting a composite-PK model -> fields.E347
  class ChildReferencingComposite extends Model {
    id = new AutoField({ primaryKey: true });
    completion = new ForeignKey(CpkObligationCompletion, {
      onDelete: OnDelete.CASCADE,
    });
    static override meta = { dbTable: "cpk_chk_bad_fk" };
  }
  const fkMsgs = checkModels(
    ctx([CpkObligation, CpkObligationCompletion, ChildReferencingComposite]),
  );
  assertEquals(fkMsgs.some((m) => m.id === "fields.E347"), true);

  // Invalid: OneToOneField targeting composite-PK model -> fields.E347
  class O2OReferencingComposite extends Model {
    id = new AutoField({ primaryKey: true });
    completion = new OneToOneField(CpkObligationCompletion, {
      onDelete: OnDelete.CASCADE,
    });
    static override meta = { dbTable: "cpk_chk_bad_o2o" };
  }
  const o2oMsgs = checkModels(
    ctx([CpkObligation, CpkObligationCompletion, O2OReferencingComposite]),
  );
  assertEquals(o2oMsgs.some((m) => m.id === "fields.E347"), true);

  // Invalid: ManyToManyField on or targeting composite-PK model -> fields.E347
  class M2MToComposite extends Model {
    id = new AutoField({ primaryKey: true });
    completions = new ManyToManyField(CpkObligationCompletion);
    static override meta = { dbTable: "cpk_chk_bad_m2m" };
  }
  const m2mMsgs = checkModels(
    ctx([CpkObligation, CpkObligationCompletion, M2MToComposite]),
  );
  assertEquals(m2mMsgs.some((m) => m.id === "fields.E347"), true);

  // Valid: ForeignKey with explicit toField pointing to a separate single unique column
  class CompositeWithUniqueCode extends Model {
    id = new CompositePrimaryKey("tenantId", "seq");
    tenantId = new IntegerField();
    seq = new IntegerField();
    externalCode = new CharField({ maxLength: 50, unique: true });
    static override meta = { dbTable: "cpk_chk_unique_code" };
  }
  class ChildToUniqueCode extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CompositeWithUniqueCode, {
      toField: "externalCode",
      onDelete: OnDelete.CASCADE,
    });
    static override meta = { dbTable: "cpk_chk_valid_to_field" };
  }
  const validToFieldMsgs = checkModels(
    ctx([CompositeWithUniqueCode, ChildToUniqueCode]),
  );
  assertEquals(validToFieldMsgs, []);
});

// ============================================================================
// Regression Tests: Reverse RelatedManager + prefetchRelated over toField,
// ModelMeta.ordering expansion, direct filter/orderBy custom dbColumn, and
// IndexedDB bulkInsert atomicity
// ============================================================================

Deno.test("CompositePrimaryKey (DenoKV): reverse RelatedManager & prefetchRelated over toField", async () => {
  class CpkRevTarget extends Model {
    id = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField({ dbColumn: "tenant_id" });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
    externalCode = new CharField({
      maxLength: 40,
      unique: true,
      dbColumn: "external_code",
    });

    static objects = new Manager(CpkRevTarget);
    static override meta = { dbTable: "cpk_rev_targets" };
  }

  class CpkRevChild extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkRevTarget, {
      toField: "externalCode",
      relatedName: "children",
      onDelete: OnDelete.CASCADE,
    });
    label = new CharField({ maxLength: 50, dbColumn: "child_label" });

    static objects = new Manager(CpkRevChild);
    static override meta = { dbTable: "cpk_rev_children" };
  }

  class CpkRevBadChild extends Model {
    id = new AutoField({ primaryKey: true });
    target = new ForeignKey(CpkRevTarget, {
      relatedName: "badChildren",
      onDelete: OnDelete.CASCADE,
    });

    static objects = new Manager(CpkRevBadChild);
    static override meta = { dbTable: "cpk_rev_bad_children" };
  }

  const kv = new DenoKVBackend({
    name: "cpk_denokv_reverse_tofield_test",
    path: ":memory:",
  });
  await kv.connect();

  try {
    const t1 = await CpkRevTarget.objects.using(kv).create({
      tenantId: 1,
      periodKey: "2026-01",
      externalCode: "CODE-1",
    });
    const t2 = await CpkRevTarget.objects.using(kv).create({
      tenantId: 2,
      periodKey: "2026-02",
      externalCode: "CODE-2",
    });

    const mgr1 = t1.getRelatedManager("children")!;
    const created1 = await mgr1.create({ label: "alpha" }) as CpkRevChild;
    assertEquals(created1.target.id, "CODE-1");
    await mgr1.create({ label: "beta" });

    assertEquals(await mgr1.count(), 2);
    assertEquals(
      (await mgr1.all().fetch()).array().map((c) =>
        (c as CpkRevChild).label.get()
      ).sort(),
      ["alpha", "beta"],
    );

    // Invalid composite-PK reverse FK without toField fails clearly
    const badMgr = t1.getRelatedManager("badChildren")!;
    assertThrows(() => badMgr.all(), Error, "toField");

    // prefetchRelated("children") over toField
    const prefetched = await CpkRevTarget.objects.using(kv)
      .prefetchRelated("children")
      .orderBy("pk")
      .fetch();
    const targets = prefetched.array();
    assertEquals(targets.length, 2);
    assertEquals(
      targets[0].getRelatedManager("children")!.isPrefetched(),
      true,
    );
    assertEquals(
      targets[0].getRelatedManager("children")!.array().map((c) =>
        (c as CpkRevChild).label.get()
      ).sort(),
      ["alpha", "beta"],
    );
    assertEquals(
      targets[1].getRelatedManager("children")!.array().length,
      0,
    );

    // Ensure t2 manager works too
    const mgr2 = t2.getRelatedManager("children")!;
    assertEquals(await mgr2.exists(), false);
  } finally {
    await kv.disconnect();
  }
});

Deno.test("CompositePrimaryKey: ModelMeta.ordering expands pk/virtual CPK & direct filter/orderBy honor custom dbColumn (DenoKV & IndexedDB)", async () => {
  class CpkMetaOrderModel extends Model {
    cpk = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField({ dbColumn: "tenant_id" });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
    displayName = new CharField({ maxLength: 50, dbColumn: "display_name" });

    static objects = new Manager(CpkMetaOrderModel);
    static override meta = {
      dbTable: "cpk_meta_order_models",
      ordering: ["-pk"],
    };
  }

  class CpkMetaVirtualOrderModel extends Model {
    cpk = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField({ dbColumn: "tenant_id" });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });

    static objects = new Manager(CpkMetaVirtualOrderModel);
    static override meta = {
      dbTable: "cpk_meta_virtual_order_models",
      ordering: ["cpk"],
    };
  }

  class CpkMetaCustomColOrderModel extends Model {
    id = new CompositePrimaryKey("tenantId", "periodKey");
    tenantId = new IntegerField({ dbColumn: "tenant_id" });
    periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });

    static objects = new Manager(CpkMetaCustomColOrderModel);
    static override meta = {
      dbTable: "cpk_meta_custom_col_order_models",
      ordering: ["-periodKey", "tenantId"],
    };
  }

  // Unit check: createQueryState expands pk, virtual CPK name, and custom dbColumn
  assertEquals(createQueryState(CpkMetaOrderModel).ordering, [
    { field: "tenant_id", direction: "DESC" },
    { field: "period_key", direction: "DESC" },
  ]);
  assertEquals(createQueryState(CpkMetaVirtualOrderModel).ordering, [
    { field: "tenant_id", direction: "ASC" },
    { field: "period_key", direction: "ASC" },
  ]);
  assertEquals(createQueryState(CpkMetaCustomColOrderModel).ordering, [
    { field: "period_key", direction: "DESC" },
    { field: "tenant_id", direction: "ASC" },
  ]);

  // Verify on both DenoKV and IndexedDB
  const kv = new DenoKVBackend({
    name: "cpk_denokv_meta_order_dbcol_test",
    path: ":memory:",
  });
  await kv.connect();

  const idb = new IndexedDBBackend({
    name: `cpk_idb_meta_order_dbcol_${Date.now()}_${Math.random()}`,
    version: 1,
  });
  await idb.connect();

  try {
    for (const backend of [kv, idb]) {
      await CpkMetaOrderModel.objects.using(backend).bulkCreate([
        { tenantId: 1, periodKey: "2026-01", displayName: "charlie" },
        { tenantId: 2, periodKey: "2026-01", displayName: "alpha" },
        { tenantId: 1, periodKey: "2026-03", displayName: "bravo" },
      ]);

      // ModelMeta.ordering = ["-pk"]
      const defaultRows = await CpkMetaOrderModel.objects.using(backend)
        .all()
        .fetch();
      assertEquals(
        defaultRows.array().map((r) => r.pk),
        [
          [2, "2026-01"],
          [1, "2026-03"],
          [1, "2026-01"],
        ],
      );

      // Direct filter() and orderBy() on custom dbColumn fields
      const filtered = await CpkMetaOrderModel.objects.using(backend)
        .filter({ periodKey: "2026-01" })
        .orderBy("displayName")
        .fetch();
      assertEquals(
        filtered.array().map((r) => r.displayName.get()),
        ["alpha", "charlie"],
      );

      const orderedDesc = await CpkMetaOrderModel.objects.using(backend)
        .orderBy("-displayName")
        .fetch();
      assertEquals(
        orderedDesc.array().map((r) => r.displayName.get()),
        ["charlie", "bravo", "alpha"],
      );
    }
  } finally {
    await kv.disconnect();
    await idb.disconnect();
  }
});

Deno.test("CompositePrimaryKey (IndexedDB): bulkInsert validates atomically without partial commits", async () => {
  const idb = new IndexedDBBackend({
    name: `cpk_idb_bulk_atomic_${Date.now()}_${Math.random()}`,
    version: 1,
  });
  await idb.connect();

  try {
    // 1. Second instance has null composite PK component: must reject with 0 rows committed
    const validInst = new CpkPureJunction();
    validInst.tenantId.set(1);
    validInst.memberCode.set("M-1");

    const invalidInst = new CpkPureJunction();
    invalidInst.tenantId.set(2);
    // memberCode intentionally left null

    await assertRejects(
      () => idb.bulkInsert([validInst, invalidInst]),
      Error,
      "must be non-null",
    );

    const afterInvalid = await CpkPureJunction.objects.using(idb).all().fetch();
    assertEquals(afterInvalid.array().length, 0);

    // 2. Seed one row, then bulkInsert [newValidRow, duplicateRow]: must roll back newValidRow
    await CpkPureJunction.objects.using(idb).create({
      tenantId: 10,
      memberCode: "EXISTING",
    });

    const newRow = new CpkPureJunction();
    newRow.tenantId.set(10);
    newRow.memberCode.set("NEW-SHOULD-ROLLBACK");

    const dupRow = new CpkPureJunction();
    dupRow.tenantId.set(10);
    dupRow.memberCode.set("EXISTING");

    await assertRejects(() => idb.bulkInsert([newRow, dupRow]));

    const afterDup = await CpkPureJunction.objects.using(idb).all().fetch();
    assertEquals(
      afterDup.array().map((r) => r.pk),
      [[10, "EXISTING"]],
    );
  } finally {
    await idb.disconnect();
  }
});
