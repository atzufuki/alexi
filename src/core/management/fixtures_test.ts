/**
 * Unit tests for JSON Fixtures engine (`dumpFixtures` / `loadFixtures`) and
 * `manage.ts dumpdata` / `manage.ts loaddata` commands.
 *
 * @module
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  AutoField,
  BinaryField,
  BooleanField,
  CharField,
  DatabaseBackend,
  DateField,
  DateTimeField,
  ForeignKey,
  JSONField,
  Manager,
  ManyToManyField,
  Model,
  OnDelete,
} from "../db/mod.ts";
import type {
  Aggregations,
  CompiledQuery,
  ParsedFilter,
  QueryState,
  SchemaEditor,
  Transaction,
} from "../db/mod.ts";
import { DenoKVBackend } from "../db/backends/denokv/mod.ts";
import {
  buildModelDescriptors,
  DumpdataCommand,
  dumpFixtures,
  LoaddataCommand,
  loadFixtures,
  parseFixtureJson,
  serializeModels,
  sortModelsByDependencies,
} from "./mod.ts";
import type { IConsole } from "./types.ts";

// =============================================================================
// Test Helpers
// =============================================================================

class MockConsole implements IConsole {
  logs: string[] = [];
  errors: string[] = [];
  infos: string[] = [];
  warns: string[] = [];

  log(...args: unknown[]): void {
    this.logs.push(args.map(String).join(" "));
  }
  error(...args: unknown[]): void {
    this.errors.push(args.map(String).join(" "));
  }
  info(...args: unknown[]): void {
    this.infos.push(args.map(String).join(" "));
  }
  warn(...args: unknown[]): void {
    this.warns.push(args.map(String).join(" "));
  }
}

// =============================================================================
// Fixture Test Models
// =============================================================================

class FixAuthor extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  email = new CharField({ maxLength: 150, unique: true });

  static objects = new Manager(FixAuthor);

  static override meta = {
    appLabel: "blog",
    dbTable: "fix_authors",
  };

  naturalKey(): string[] {
    return [this.email.get() ?? ""];
  }
}

class FixTag extends Model {
  id = new AutoField({ primaryKey: true });
  slug = new CharField({ maxLength: 50, unique: true });

  static objects = new Manager(FixTag);

  static override meta = {
    appLabel: "blog",
    dbTable: "fix_tags",
  };

  naturalKey(): string[] {
    return [this.slug.get() ?? ""];
  }
}

class FixPost extends Model {
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200 });
  published = new BooleanField({ default: false });
  publishDate = new DateField({ null: true });
  createdAt = new DateTimeField({ null: true });
  metadata = new JSONField<Record<string, unknown>>({ null: true });
  payload = new BinaryField({ null: true });
  author = new ForeignKey(FixAuthor, { onDelete: OnDelete.CASCADE });
  tags = new ManyToManyField(FixTag, { relatedName: "posts" });

  static objects = new Manager(FixPost);

  static override meta = {
    appLabel: "blog",
    dbTable: "fix_posts",
  };
}

class FixCategory extends Model {
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  parent = new ForeignKey<FixCategory>("FixCategory", {
    onDelete: OnDelete.SET_NULL,
    null: true,
  });

  static objects = new Manager(FixCategory);

  static override meta = {
    appLabel: "catalog",
    dbTable: "fix_categories",
  };
}

class FixAuditLog extends Model {
  id = new AutoField({ primaryKey: true });
  action = new CharField({ maxLength: 100 });

  static objects = new Manager(FixAuditLog);

  static override meta = {
    appLabel: "audit",
    dbTable: "fix_audit_logs",
  };
}

function makeModelsMap(): Map<string, Array<new () => Model>> {
  return new Map<string, Array<new () => Model>>([
    ["blog", [FixPost, FixAuthor, FixTag]], // intentionally unordered!
    ["catalog", [FixCategory]],
    ["audit", [FixAuditLog]],
  ]);
}

async function createMemoryBackend(): Promise<DenoKVBackend> {
  const backend = new DenoKVBackend({
    name: `fixtures_test_${crypto.randomUUID()}`,
    path: ":memory:",
  });
  await backend.connect();
  return backend;
}

// =============================================================================
// Dependency Ordering Tests
// =============================================================================

Deno.test("sortModelsByDependencies: places FK targets before referencing models deterministically", () => {
  const descriptors = buildModelDescriptors(makeModelsMap());
  const sorted = sortModelsByDependencies(descriptors);
  const labels = sorted.map((d) => d.label);

  const authorIdx = labels.indexOf("blog.fixauthor");
  const postIdx = labels.indexOf("blog.fixpost");
  assert(authorIdx !== -1 && postIdx !== -1);
  assert(
    authorIdx < postIdx,
    `Expected FixAuthor before FixPost, got: ${labels.join(", ")}`,
  );

  // Calling again produces identical deterministic order
  assertEquals(
    sortModelsByDependencies(descriptors).map((d) => d.label),
    labels,
  );
});

// =============================================================================
// Serialization & Round-Trip Tests
// =============================================================================

Deno.test("dumpFixtures & loadFixtures: deterministic full round-trip with dates, JSON, binary, FK, and M2M", async () => {
  const backend = await createMemoryBackend();
  try {
    // Seed records
    const author = new FixAuthor();
    author.id.set(1);
    author.name.set("Alice");
    author.email.set("alice@example.com");
    await author.save({ using: backend, forceInsert: true });

    const tag1 = new FixTag();
    tag1.id.set(10);
    tag1.slug.set("deno");
    await tag1.save({ using: backend, forceInsert: true });

    const tag2 = new FixTag();
    tag2.id.set(20);
    tag2.slug.set("typescript");
    await tag2.save({ using: backend, forceInsert: true });

    const post = new FixPost();
    post.id.set(100);
    post.title.set("Alexi v2 Fixtures");
    post.published.set(true);
    post.publishDate.set(new Date("2026-05-01T00:00:00.000Z"));
    post.createdAt.set(new Date("2026-05-01T12:34:56.000Z"));
    post.metadata.set({ views: 42, featured: true });
    post.payload.set(new Uint8Array([72, 101, 108, 108, 111])); // "Hello"
    post.author.set(author);
    await post.save({ using: backend, forceInsert: true });
    await post.tags.using(backend).add(tag2, tag1); // added out of order

    const models = makeModelsMap();

    // Dump twice and assert byte-for-byte determinism
    const json1 = await dumpFixtures({ models, backend, indent: 2 });
    const json2 = await dumpFixtures({ models, backend, indent: 2 });
    assertEquals(json1, json2);

    const parsed = parseFixtureJson(json1, "roundtrip.json");
    assertEquals(parsed.length, 4);

    // FixAuthor precedes FixPost; M2M tags sorted [10, 20]; field keys sorted alphabetically
    const postRecord = parsed.find((r) => r.model === "blog.fixpost")!;
    assertEquals(postRecord.pk, 100);
    assertEquals(postRecord.fields.author, 1);
    assertEquals(postRecord.fields.tags, [10, 20]);
    assertEquals(postRecord.fields.publishDate, "2026-05-01");
    assertEquals(postRecord.fields.createdAt, "2026-05-01T12:34:56.000Z");
    assertEquals(postRecord.fields.metadata, { views: 42, featured: true });
    assertEquals(postRecord.fields.payload, btoa("Hello"));
    assertEquals(
      Object.keys(postRecord.fields),
      Object.keys(postRecord.fields).sort(),
    );

    // Flush database and reload from dumped fixture
    await backend.flush();

    const loadRes = await loadFixtures(
      [{ source: "roundtrip.json", records: parsed }],
      { models, backend },
    );
    assertEquals(loadRes.loadedCount, 4);
    assertEquals(loadRes.fixtureCount, 1);

    // Verify every field hydrated back accurately
    const reloadedPostRow = await backend.getById(FixPost, 100);
    assert(reloadedPostRow !== null);
    const reloadedPost = new FixPost();
    reloadedPost.fromDB(reloadedPostRow);
    assertEquals(reloadedPost.title.get(), "Alexi v2 Fixtures");
    assertEquals(reloadedPost.published.get(), true);
    assertEquals(
      reloadedPost.publishDate.get()?.toISOString().split("T")[0],
      "2026-05-01",
    );
    assertEquals(
      reloadedPost.createdAt.get()?.toISOString(),
      "2026-05-01T12:34:56.000Z",
    );
    assertEquals(reloadedPost.metadata.get(), { views: 42, featured: true });
    assertEquals(
      Array.from(reloadedPost.payload.get() ?? []),
      [72, 101, 108, 108, 111],
    );
    assertEquals(reloadedPost.author.id, 1);

    const reloadedTags = await reloadedPost.tags.using(backend).all();
    assertEquals(
      reloadedTags.map((t) => t.pk).sort((a, b) => Number(a) - Number(b)),
      [10, 20],
    );

    // Idempotent upsert on second load
    const updatedRecords = parsed.map((r) =>
      r.model === "blog.fixpost"
        ? { ...r, fields: { ...r.fields, title: "Updated Title" } }
        : r
    );
    await loadFixtures(
      [{ source: "update.json", records: updatedRecords }],
      { models, backend },
    );
    const afterUpdateRow = await backend.getById(FixPost, 100);
    assertEquals(afterUpdateRow?.title, "Updated Title");
  } finally {
    await backend.disconnect();
  }
});

Deno.test("dumpdata --natural-foreign & loaddata natural key resolution", async () => {
  const backend = await createMemoryBackend();
  try {
    const author = new FixAuthor();
    author.id.set(5);
    author.name.set("Bob");
    author.email.set("bob@example.com");
    await author.save({ using: backend, forceInsert: true });

    const tag = new FixTag();
    tag.id.set(7);
    tag.slug.set("rust");
    await tag.save({ using: backend, forceInsert: true });

    const post = new FixPost();
    post.id.set(50);
    post.title.set("Natural Keys");
    post.author.set(author);
    await post.save({ using: backend, forceInsert: true });
    await post.tags.using(backend).add(tag);

    const models = makeModelsMap();
    const records = await serializeModels({
      models,
      backend,
      targets: ["blog"],
      naturalForeign: true,
    });

    const postRec = records.find((r) => r.model === "blog.fixpost")!;
    assertEquals(postRec.fields.author, ["bob@example.com"]);
    assertEquals(postRec.fields.tags, [["rust"]]);

    // Reload into a fresh database where author/tag get loaded first and natural keys resolve
    const backend2 = await createMemoryBackend();
    try {
      // Deliberately reverse the order so FixPost appears BEFORE FixAuthor & FixTag
      const reversed = [...records].reverse();
      const loadRes = await loadFixtures(
        [{ source: "natural.json", records: reversed }],
        { models, backend: backend2 },
      );
      assertEquals(loadRes.loadedCount, 3);

      const loadedPostRow = await backend2.getById(FixPost, 50);
      assertEquals(loadedPostRow?.author_id, 5);

      const loadedPost = new FixPost();
      loadedPost.fromDB(loadedPostRow!);
      const loadedTags = await loadedPost.tags.using(backend2).all();
      assertEquals(loadedTags.map((t) => t.pk), [7]);
    } finally {
      await backend2.disconnect();
    }
  } finally {
    await backend.disconnect();
  }
});

Deno.test("loadFixtures: orders self-referential FK records parent-before-child", async () => {
  const insertOrder: number[] = [];

  class OrderTrackingBackend extends DenoKVBackend {
    override async insert<T extends Model>(
      instance: T,
    ): Promise<Record<string, unknown>> {
      insertOrder.push(Number(instance.pk));
      return await super.insert(instance);
    }
  }

  const backend = new OrderTrackingBackend({
    name: `self_fk_${crypto.randomUUID()}`,
    path: ":memory:",
  });
  await backend.connect();

  try {
    // Child (#3) -> Middle (#2) -> Root (#1), listed in reverse order in fixture!
    const records = [
      {
        model: "catalog.fixcategory",
        pk: 3,
        fields: { name: "Leaf", parent: 2 },
      },
      {
        model: "catalog.fixcategory",
        pk: 2,
        fields: { name: "Mid", parent: 1 },
      },
      {
        model: "catalog.fixcategory",
        pk: 1,
        fields: { name: "Root", parent: null },
      },
    ];

    await loadFixtures(
      [{ source: "categories.json", records }],
      { models: makeModelsMap(), backend },
    );

    assertEquals(insertOrder, [1, 2, 3]);
  } finally {
    await backend.disconnect();
  }
});

// =============================================================================
// Transactional Rollback Test (atomic())
// =============================================================================

Deno.test("loadFixtures: executes inside atomic() and rolls back on mid-load error", async () => {
  let committedRecords: Record<string, unknown>[] = [];
  let txCount = 0;
  let commitCount = 0;
  let rollbackCount = 0;

  /**
   * Minimal transactional in-memory backend that stages writes inside a
   * transaction and discards them on rollback(), proving real ACID behavior
   * without requiring FFI SQLite inside @alexi/core tests.
   */
  class TransactionalStubBackend extends DatabaseBackend {
    private _staged: Record<string, unknown>[] = [];
    failOnTitle = "BOOM";

    constructor() {
      super({ engine: "tx-stub", name: "tx-stub" });
      this._connected = true;
    }

    async connect() {}
    async disconnect() {}
    async flush() {
      committedRecords = [];
      return 0;
    }
    async execute<T extends Model>(_s: QueryState<T>) {
      return [];
    }
    async executeRaw<R>(_q: string, _p?: unknown[]) {
      return [] as R[];
    }
    async insert<T extends Model>(instance: T) {
      const data = instance.toDB();
      if (data.action === this.failOnTitle) {
        throw new Error("Simulated constraint failure");
      }
      this._staged.push(data);
      return data;
    }
    async update<T extends Model>(_i: T) {}
    async partialUpdate<T extends Model>(_i: T, _f: string[]) {}
    async delete<T extends Model>(_i: T) {}
    async deleteById(_t: string, _id: unknown) {}
    async getById<T extends Model>(_m: new () => T, _id: unknown) {
      return null;
    }
    async existsById<T extends Model>(_m: new () => T, _id: unknown) {
      return false;
    }
    async bulkInsert<T extends Model>(_i: T[]) {
      return [];
    }
    async bulkUpdate<T extends Model>(_i: T[], _f: string[]) {
      return 0;
    }
    async updateMany<T extends Model>(
      _s: QueryState<T>,
      _v: Record<string, unknown>,
    ) {
      return 0;
    }
    async deleteMany<T extends Model>(_s: QueryState<T>) {
      return 0;
    }
    async count<T extends Model>(_s: QueryState<T>) {
      return 0;
    }
    async aggregate<T extends Model>(_s: QueryState<T>, _a: Aggregations) {
      return {};
    }
    async beginTransaction(): Promise<Transaction> {
      txCount++;
      this._staged = [];
      let active = true;
      return {
        get isActive() {
          return active;
        },
        commit: async () => {
          committedRecords.push(...this._staged);
          this._staged = [];
          active = false;
          commitCount++;
        },
        rollback: async () => {
          this._staged = [];
          active = false;
          rollbackCount++;
        },
      };
    }
    getSchemaEditor(): SchemaEditor {
      return {} as SchemaEditor;
    }
    async tableExists(_t: string) {
      return true;
    }
    compile<T extends Model>(_s: QueryState<T>) {
      return { operation: {}, params: [] } as unknown as CompiledQuery;
    }
    protected async executeSimpleFilter(_t: string, _f: ParsedFilter[]) {
      return [];
    }
  }

  const backend = new TransactionalStubBackend();
  const records = [
    { model: "audit.fixauditlog", pk: 1, fields: { action: "OK_1" } },
    { model: "audit.fixauditlog", pk: 2, fields: { action: "BOOM" } },
  ];

  await assertRejects(
    () =>
      loadFixtures([{ source: "bad.json", records }], {
        models: makeModelsMap(),
        backend,
      }),
    Error,
    "Problem installing fixture 'bad.json' (entry #2, audit.fixauditlog pk=2): Simulated constraint failure",
  );

  assertEquals(txCount, 1);
  assertEquals(commitCount, 0);
  assertEquals(rollbackCount, 1);
  assertEquals(committedRecords.length, 0);
});

// =============================================================================
// DumpdataCommand & LoaddataCommand CLI Tests
// =============================================================================

Deno.test("DumpdataCommand & LoaddataCommand: --indent, --output, --exclude, --natural-foreign, and error reporting", async () => {
  const backend = await createMemoryBackend();
  const tempDir = await Deno.makeTempDir({ prefix: "alexi_fixtures_" });

  try {
    // Seed across multiple apps
    const author = new FixAuthor();
    author.id.set(1);
    author.name.set("Clara");
    author.email.set("clara@example.com");
    await author.save({ using: backend, forceInsert: true });

    const audit = new FixAuditLog();
    audit.id.set(1);
    audit.action.set("LOGIN");
    await audit.save({ using: backend, forceInsert: true });

    const models = makeModelsMap();
    const outFile = `${tempDir}/nested/dump.json`;

    // 1. dumpdata with --exclude (repeated), --indent, --output
    const dumpCmd = new DumpdataCommand();
    const dumpOut = new MockConsole();
    dumpCmd.setConsole(dumpOut);
    dumpCmd.setBackend(backend);
    dumpCmd.setModels(models);

    const dumpRes = await dumpCmd.run([
      "--indent",
      "2",
      "--exclude",
      "audit",
      "--exclude",
      "catalog",
      "--output",
      outFile,
    ]);
    assertEquals(dumpRes.exitCode, 0);
    assertStringIncludes(dumpOut.logs.join("\n"), outFile);

    const written = await Deno.readTextFile(outFile);
    assertStringIncludes(written, "\n  {"); // indented with 2 spaces
    const parsed = JSON.parse(written);
    assertEquals(parsed.length, 1);
    assertEquals(parsed[0].model, "blog.fixauthor");

    // 2. dumpdata specific app.Model to stdout
    const dumpSingle = new DumpdataCommand();
    const singleOut = new MockConsole();
    dumpSingle.setConsole(singleOut);
    dumpSingle.setBackend(backend);
    dumpSingle.setModels(models);

    const singleRes = await dumpSingle.run(["audit.FixAuditLog"]);
    assertEquals(singleRes.exitCode, 0);
    const stdoutParsed = JSON.parse(singleOut.logs.join(""));
    assertEquals(stdoutParsed.length, 1);
    assertEquals(stdoutParsed[0].fields.action, "LOGIN");

    // 3. loaddata from written file into fresh backend
    const backend2 = await createMemoryBackend();
    try {
      const loadCmd = new LoaddataCommand();
      const loadOut = new MockConsole();
      loadCmd.setConsole(loadOut);
      loadCmd.setBackend(backend2);
      loadCmd.setModels(models);

      const loadRes = await loadCmd.run([outFile]);
      assertEquals(loadRes.exitCode, 0);
      assertStringIncludes(
        loadOut.logs.join("\n"),
        "Installed 1 object(s) from 1 fixture(s)",
      );

      const loadedAuthor = await backend2.getById(FixAuthor, 1);
      assertEquals(loadedAuthor?.email, "clara@example.com");

      // 4. Error reporting: no fixture args
      const noArgRes = await loadCmd.run([]);
      assertEquals(noArgRes.exitCode, 1);
      assertStringIncludes(
        loadOut.errors.join("\n"),
        "No database fixture specified",
      );

      // 5. Error reporting: missing file
      const missingRes = await loadCmd.run([`${tempDir}/missing.json`]);
      assertEquals(missingRes.exitCode, 1);
      assertStringIncludes(
        loadOut.errors.join("\n"),
        "Could not read fixture file",
      );

      // 6. Error reporting: invalid JSON
      const badJsonPath = `${tempDir}/bad.json`;
      await Deno.writeTextFile(badJsonPath, "{ not valid json");
      const badJsonRes = await loadCmd.run([badJsonPath]);
      assertEquals(badJsonRes.exitCode, 1);
      assertStringIncludes(loadOut.errors.join("\n"), "Invalid JSON");

      // 7. Error reporting: unknown model
      const unknownModelPath = `${tempDir}/unknown_model.json`;
      await Deno.writeTextFile(
        unknownModelPath,
        JSON.stringify([{ model: "ghost.phantom", pk: 1, fields: {} }]),
      );
      const unknownModelRes = await loadCmd.run([unknownModelPath]);
      assertEquals(unknownModelRes.exitCode, 1);
      assertStringIncludes(
        loadOut.errors.join("\n"),
        "Unknown model 'ghost.phantom'",
      );

      // 8. Unknown field fails by default, succeeds with --ignorenonexistent
      const extraFieldPath = `${tempDir}/extra_field.json`;
      await Deno.writeTextFile(
        extraFieldPath,
        JSON.stringify([
          {
            model: "audit.fixauditlog",
            pk: 99,
            fields: { action: "PING", deprecatedCol: "ignored" },
          },
        ]),
      );
      const strictFieldRes = await loadCmd.run([extraFieldPath]);
      assertEquals(strictFieldRes.exitCode, 1);
      assertStringIncludes(
        loadOut.errors.join("\n"),
        "Field 'deprecatedCol' does not exist",
      );

      const ignoreFieldRes = await loadCmd.run([
        "--ignorenonexistent",
        extraFieldPath,
      ]);
      assertEquals(ignoreFieldRes.exitCode, 0);
      const loadedAudit = await backend2.getById(FixAuditLog, 99);
      assertEquals(loadedAudit?.action, "PING");
    } finally {
      await backend2.disconnect();
    }
  } finally {
    await backend.disconnect();
    await Deno.remove(tempDir, { recursive: true });
  }
});
