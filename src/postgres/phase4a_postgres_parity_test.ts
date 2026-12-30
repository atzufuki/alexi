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
import { _setAsyncStorageLoaderForTesting } from "../core/db/transaction.ts";
import { PostgresBackend } from "./backend.ts";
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

Deno.test(
  "PostgresBackend: bulkInsert() and bulkUpdate() execute on transaction PoolClient without AsyncLocalStorage",
  async () => {
    _setAsyncStorageLoaderForTesting(() => Promise.resolve(null));
    try {
      const poolQueries: string[] = [];
      const clientSessions: Array<{ queries: string[]; released: boolean }> =
        [];
      let failOnSecondInsert = false;
      let insertCount = 0;

      const fakePool = {
        query(sql: string) {
          poolQueries.push(sql);
          return Promise.resolve({ rows: [], rowCount: 0 });
        },
        connect() {
          const session = { queries: [] as string[], released: false };
          clientSessions.push(session);
          const client = {
            query(sql: string, params?: unknown[]) {
              session.queries.push(sql);
              if (sql.startsWith("INSERT INTO")) {
                insertCount++;
                if (failOnSecondInsert && insertCount === 2) {
                  return Promise.reject(new Error("simulated insert error"));
                }
                return Promise.resolve({
                  rows: [{ id: insertCount, name: params?.[0] ?? "author" }],
                  rowCount: 1,
                });
              }
              return Promise.resolve({ rows: [], rowCount: 1 });
            },
            release() {
              session.released = true;
            },
          };
          return Promise.resolve(client);
        },
      };

      const backend = new PostgresBackend({
        engine: "postgres",
        name: "mock_pg",
      });
      // Attach mock pool directly so the unit test runs without a live server
      // deno-lint-ignore no-explicit-any
      (backend as any)._pool = fakePool;
      // deno-lint-ignore no-explicit-any
      (backend as any)._connected = true;

      const a1 = new PgAuthor();
      a1.name.set("Ada");
      const a2 = new PgAuthor();
      a2.name.set("Grace");

      // 1. bulkInsert() runs every INSERT on the transaction PoolClient
      const inserted = await backend.bulkInsert([a1, a2]);
      assertEquals(inserted.length, 2);
      assertEquals(poolQueries, []);
      assertEquals(clientSessions.length, 1);
      assertEquals(clientSessions[0].released, true);
      assertEquals(clientSessions[0].queries[0], 'SET search_path TO "public"');
      assertEquals(clientSessions[0].queries[1], "BEGIN");
      assertEquals(
        clientSessions[0].queries[2].startsWith("INSERT INTO"),
        true,
      );
      assertEquals(
        clientSessions[0].queries[3].startsWith("INSERT INTO"),
        true,
      );
      assertEquals(clientSessions[0].queries[4], "COMMIT");

      // 2. bulkUpdate() runs every UPDATE on the transaction PoolClient
      a1.id.set(1);
      a1.name.set("Ada Lovelace");
      a2.id.set(2);
      a2.name.set("Grace Hopper");
      const updatedCount = await backend.bulkUpdate([a1, a2], ["name"]);
      assertEquals(updatedCount, 2);
      assertEquals(poolQueries, []);
      assertEquals(clientSessions.length, 2);
      assertEquals(clientSessions[1].released, true);
      assertEquals(clientSessions[1].queries[0], 'SET search_path TO "public"');
      assertEquals(clientSessions[1].queries[1], "BEGIN");
      assertEquals(
        clientSessions[1].queries[2].startsWith("UPDATE"),
        true,
      );
      assertEquals(
        clientSessions[1].queries[3].startsWith("UPDATE"),
        true,
      );
      assertEquals(clientSessions[1].queries[4], "COMMIT");

      // 3. Error mid-bulkInsert rolls back on the same PoolClient (never leaks to Pool)
      insertCount = 0;
      failOnSecondInsert = true;
      const b1 = new PgAuthor();
      b1.name.set("Alan");
      const b2 = new PgAuthor();
      b2.name.set("Barbara");
      await assertRejects(
        () => backend.bulkInsert([b1, b2]),
        Error,
        "simulated insert error",
      );
      assertEquals(poolQueries, []);
      assertEquals(clientSessions.length, 3);
      assertEquals(clientSessions[2].released, true);
      assertEquals(clientSessions[2].queries[0], 'SET search_path TO "public"');
      assertEquals(clientSessions[2].queries[1], "BEGIN");
      assertEquals(
        clientSessions[2].queries[2].startsWith("INSERT INTO"),
        true,
      );
      assertEquals(
        clientSessions[2].queries[3].startsWith("INSERT INTO"),
        true,
      );
      assertEquals(clientSessions[2].queries[4], "ROLLBACK");
    } finally {
      _setAsyncStorageLoaderForTesting(null);
    }
  },
);

Deno.test("PostgresSchemaEditor: emits DESC for descending and mixed-direction indexes", async () => {
  class PgDescEntry extends Model {
    id = new AutoField({ primaryKey: true });
    author = new ForeignKey<PgAuthor>(PgAuthor, { onDelete: OnDelete.CASCADE });
    account = new CharField({ maxLength: 64 });
    documentDate = new CharField({ maxLength: 32, dbColumn: "document_date" });
    createdAt = new CharField({ maxLength: 32, dbColumn: "created_at" });

    static objects = new Manager(PgDescEntry);
    static override meta: ModelMeta = {
      dbTable: "pg_desc_entries",
      indexes: [
        { fields: ["-createdAt"] },
        { fields: ["account", "-documentDate"], name: "idx_pg_acct_doc" },
        { fields: ["-author"] },
      ],
    };
  }

  const mockPool = { query: async () => ({ rows: [] }) };
  const editor = new PostgresSchemaEditor(mockPool, {
    schema: "public",
    dryRun: true,
  });

  await editor.createTable(PgDescEntry);
  await editor.createIndex(PgDescEntry, ["account", "-document_date"], {
    unique: true,
    where: `"account" <> ''`,
  });

  const sqls = editor.getGeneratedSQL().map((s) => s.sql);
  assertEquals(
    sqls.includes(
      'CREATE INDEX IF NOT EXISTS "idx_pg_desc_entries_created_at_desc" ON "public"."pg_desc_entries" ("created_at" DESC)',
    ),
    true,
  );
  assertEquals(
    sqls.includes(
      'CREATE INDEX IF NOT EXISTS "idx_pg_acct_doc" ON "public"."pg_desc_entries" ("account", "document_date" DESC)',
    ),
    true,
  );
  assertEquals(
    sqls.includes(
      'CREATE INDEX IF NOT EXISTS "idx_pg_desc_entries_author_id_desc" ON "public"."pg_desc_entries" ("author_id" DESC)',
    ),
    true,
  );
  assertEquals(
    sqls.includes(
      `CREATE UNIQUE INDEX IF NOT EXISTS "idx_pg_desc_entries_account_document_date_desc" ON "public"."pg_desc_entries" ("account", "document_date" DESC) WHERE "account" <> ''`,
    ),
    true,
  );
});
