/**
 * Cloudflare D1 CompositePrimaryKey DDL & CRUD Tests
 *
 * Uses a realistic SQLite-backed mock D1Database strictly inside `*_test.ts`.
 */

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  atomic,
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
import { D1Backend } from "./backend.ts";
import type {
  D1Database,
  D1ExecResult,
  D1PreparedStatement,
  D1Response,
  D1Result,
} from "./types.ts";

// deno-lint-ignore no-explicit-any
const { Database: SQLiteNativeDB } = await import("jsr:@db/sqlite@0.12") as any;

class MockD1Stmt implements D1PreparedStatement {
  // deno-lint-ignore no-explicit-any
  constructor(
    // deno-lint-ignore no-explicit-any
    private _db: any,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1Stmt(this._db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(
    colName?: string,
  ): Promise<T | null> {
    const rows = this._db.prepare(this.sql).all(...this.params) as Record<
      string,
      unknown
    >[];
    if (rows.length === 0) return null;
    return (colName ? rows[0][colName] : rows[0]) as T;
  }

  async run(): Promise<D1Response> {
    this._db.exec(this.sql, this.params);
    return {
      success: true,
      meta: {
        changes: this._db.changes,
        last_row_id: Number(this._db.lastInsertRowId),
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this._db.prepare(this.sql).all(...this.params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        changes: this._db.changes,
        last_row_id: Number(this._db.lastInsertRowId),
      },
    };
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    return this._db.prepare(this.sql).values(...this.params) as T[];
  }
}

function createMockD1(): { db: D1Database; close(): void } {
  const sqlite = new SQLiteNativeDB(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const db: D1Database = {
    prepare(query: string) {
      return new MockD1Stmt(sqlite, query);
    },
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      sqlite.exec("BEGIN");
      try {
        const results: D1Result<T>[] = [];
        for (const stmt of statements as MockD1Stmt[]) {
          results.push(await stmt.all<T>());
        }
        sqlite.exec("COMMIT");
        return results;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(query: string): Promise<D1ExecResult> {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
  };
  return { db, close: () => sqlite.close() };
}

class D1Obligation extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });

  static objects = new Manager(D1Obligation);
  static override meta = { dbTable: "d1_cpk_obligations" };
}

class D1ObligationCompletion extends Model {
  id = new CompositePrimaryKey("obligation", "periodKey");
  obligation = new ForeignKey(D1Obligation, {
    onDelete: OnDelete.CASCADE,
    relatedName: "completions",
  });
  periodKey = new CharField({ maxLength: 20, dbColumn: "period_key" });
  status = new CharField({ maxLength: 20, default: "done" });
  attempts = new IntegerField({ default: 1 });
  externalCode = new CharField({
    maxLength: 50,
    unique: true,
    null: true,
    dbColumn: "external_code",
  });

  static objects = new Manager(D1ObligationCompletion);
  static override meta = { dbTable: "d1_cpk_obligation_completions" };
}

class D1BadFkChild extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(D1ObligationCompletion, {
    onDelete: OnDelete.CASCADE,
  });

  static override meta = { dbTable: "d1_cpk_bad_fk_child" };
}

class D1CompletionAudit extends Model {
  id = new AutoField({ primaryKey: true });
  completion = new ForeignKey(D1ObligationCompletion, {
    toField: "externalCode",
    onDelete: OnDelete.CASCADE,
    null: true,
    relatedName: "audits",
  });
  note = new CharField({ maxLength: 100 });

  static objects = new Manager(D1CompletionAudit);
  static override meta = { dbTable: "d1_cpk_completion_audits" };
}

Deno.test("Cloudflare D1 CompositePrimaryKey: DDL, CRUD, atomic() batch, and FK rejection", async () => {
  const mock = createMockD1();
  const backend = new D1Backend({ database: mock.db });
  await backend.connect();

  try {
    const schema = backend.getMigrationSchemaEditor();
    await schema.createTable(D1Obligation);
    await schema.createTable(D1ObligationCompletion);

    const completionDDL = schema
      .getGeneratedSQL()
      .map((s) => s.sql)
      .find((s) => s.includes('"d1_cpk_obligation_completions"'))!;
    assertStringIncludes(
      completionDDL,
      'PRIMARY KEY ("obligation_id", "period_key")',
    );

    // Reject ForeignKey targeting composite-PK model
    await assertRejects(
      () => schema.createTable(D1BadFkChild),
      Error,
      "CompositePrimaryKey",
    );

    const ob = await D1Obligation.objects.using(backend).create({
      name: "D1 Tax Filing",
    });

    // Insert, get, updateFields, refreshFromDb
    const c1 = await D1ObligationCompletion.objects.using(backend).create({
      pk: [ob.id.get(), "2026-01"],
      status: "pending",
      attempts: 1,
    });
    assertEquals(c1.pk, [ob.id.get(), "2026-01"]);

    c1.status.set("done");
    c1.attempts.set(99);
    await c1.save({ using: backend, updateFields: ["status"] });

    const reloaded = await D1ObligationCompletion.objects.using(backend).get({
      pk: [ob.id.get(), "2026-01"],
    });
    assertEquals(reloaded.status.get(), "done");
    assertEquals(reloaded.attempts.get(), 1);

    // atomic() buffered writes with composite PKs (all PKs are explicit!)
    await atomic(async (tx) => {
      const c2 = new D1ObligationCompletion();
      c2.pk = [ob.id.get(), "2026-02"];
      c2.status.set("done");
      await c2.save({ using: backend, transaction: tx });

      reloaded.attempts.set(2);
      await reloaded.save({
        using: backend,
        updateFields: ["attempts"],
        transaction: tx,
      });
    }, { using: backend });

    assertEquals(
      await backend.existsById(D1ObligationCompletion, [
        ob.id.get(),
        "2026-02",
      ]),
      true,
    );
    await reloaded.refreshFromDb({ using: backend });
    assertEquals(reloaded.attempts.get(), 2);

    // bulkInsert & bulkUpdate
    const batch = await D1ObligationCompletion.objects.using(backend)
      .bulkCreate([
        { pk: [ob.id.get(), "2026-03"], status: "open", attempts: 1 },
        { pk: [ob.id.get(), "2026-04"], status: "open", attempts: 1 },
      ]);
    batch[0].status.set("closed");
    batch[1].status.set("closed");
    const updatedCount = await D1ObligationCompletion.objects.using(backend)
      .bulkUpdate(batch, ["status"]);
    assertEquals(updatedCount, 2);

    // Delete single instance
    await reloaded.delete({ using: backend });
    assertEquals(
      await backend.existsById(D1ObligationCompletion, [
        ob.id.get(),
        "2026-01",
      ]),
      false,
    );

    // Reverse-FK annotate() on parent pointing to composite-PK child model
    // Remaining completions for `ob`: 2026-02, 2026-03, 2026-04 (3 rows)
    const obEmpty = await D1Obligation.objects.using(backend).create({
      name: "D1 Empty Obligation",
    });
    const annotatedParents = await D1Obligation.objects.using(backend)
      .annotate({ completionCount: Count("completions") })
      .orderBy("id")
      .fetch();
    assertEquals(
      annotatedParents.array().map((o) => ({
        id: o.id.get(),
        count: (o as unknown as Record<string, unknown>).completionCount,
      })),
      [
        { id: ob.id.get(), count: 3 },
        { id: obEmpty.id.get(), count: 0 },
      ],
    );

    // toField FK selectRelated + cross-relation filtering on D1
    await schema.createTable(D1CompletionAudit);
    const tagged = await D1ObligationCompletion.objects.using(backend).create({
      pk: [ob.id.get(), "2026-09"],
      status: "verified",
      attempts: 1,
      externalCode: "D1-EXT-09",
    });
    await D1CompletionAudit.objects.using(backend).create({
      completion: tagged,
      note: "d1-audit-ok",
    });
    await D1CompletionAudit.objects.using(backend).create({
      completion: null,
      note: "d1-audit-null",
    });

    const d1Audits = await D1CompletionAudit.objects.using(backend)
      .selectRelated("completion")
      .filter({ completion__periodKey: "2026-09" })
      .fetch();
    assertEquals(d1Audits.array().length, 1);
    assertEquals(d1Audits.array()[0].note.get(), "d1-audit-ok");
    assertEquals(d1Audits.array()[0].completion.isLoaded(), true);
    assertEquals(
      d1Audits.array()[0].completion.get().pk,
      [ob.id.get(), "2026-09"],
    );
    assertEquals(
      await D1CompletionAudit.objects.using(backend)
        .selectRelated("completion")
        .filter({ completion__status: "verified" })
        .count(),
      1,
    );
  } finally {
    await backend.disconnect();
    mock.close();
  }
});
