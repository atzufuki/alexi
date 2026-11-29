/**
 * Comprehensive unit tests for IndexedDB migrations (Approach D — Hybrid).
 *
 * Uses `fake-indexeddb/auto` to exercise:
 * - IndexedDBMigrationRecorder & IndexedDBDeprecationRecorder & factory wiring
 * - IndexedDBSchemaEditor native version upgrades (stores & indexes)
 * - IndexedDBSchemaEditor transactional data migrations (addColumn, dropColumn,
 *   renameColumn, copyColumnData, runDataMigration)
 * - End-to-end MigrationExecutor forward migrations, rollbacks (explicit &
 *   auto-reversed), data migrations, idempotency, restart persistence,
 *   testMode reversibility, and deprecation cleanup.
 *
 * @module
 */

import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
} from "jsr:@std/assert";

import "fake-indexeddb/auto";

import {
  AutoField,
  BooleanField,
  CharField,
  ForeignKey,
  IntegerField,
  Manager,
  Model,
  OnDelete,
} from "../mod.ts";
import { IndexedDBBackend } from "../backends/indexeddb/mod.ts";
import {
  createDeprecationRecorder,
  createMigrationRecorder,
  DataMigration,
  IndexedDBDeprecationRecorder,
  IndexedDBMigrationRecorder,
  IndexedDBSchemaEditor,
  Migration,
  MigrationExecutor,
  MigrationLoader,
  type MigrationSchemaEditor,
} from "../migrations/mod.ts";

// ============================================================================
// Test Helpers
// ============================================================================

function uniqueDbName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function cleanupDb(backend: IndexedDBBackend): Promise<void> {
  try {
    await backend.deleteDatabase();
  } catch {
    // Ignore cleanup errors
  }
}

function getStoreIndexNames(
  backend: IndexedDBBackend,
  storeName: string,
): string[] {
  const tx = backend.db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  const names: string[] = [];
  for (let i = 0; i < store.indexNames.length; i++) {
    names.push(store.indexNames[i]);
  }
  return names;
}

function getIndexDetails(
  backend: IndexedDBBackend,
  storeName: string,
  indexName: string,
): { keyPath: string | string[]; unique: boolean } {
  const tx = backend.db.transaction(storeName, "readonly");
  const idx = tx.objectStore(storeName).index(indexName);
  return { keyPath: idx.keyPath, unique: idx.unique };
}

async function getAllRaw(
  backend: IndexedDBBackend,
  storeName: string,
): Promise<Record<string, unknown>[]> {
  return await new Promise((resolve, reject) => {
    const tx = backend.db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
    req.onerror = () => reject(req.error);
  });
}

// ============================================================================
// Snapshot Test Models
// ============================================================================

class AbstractBase extends Model {
  static override meta = { abstract: true };
  id = new AutoField({ primaryKey: true });
}

class UserV1 extends Model {
  static override meta = {
    dbTable: "users",
    indexes: [{ fields: ["name"], name: "idx_users_name" }],
  };
  id = new AutoField({ primaryKey: true });
  name = new CharField({ maxLength: 100 });
  email = new CharField({ maxLength: 255, unique: true });

  static objects = new Manager(UserV1);
}

class NoteV1 extends Model {
  static override meta = {
    dbTable: "notes",
    uniqueTogether: [["author", "slug"]],
  };
  id = new AutoField({ primaryKey: true });
  title = new CharField({ maxLength: 200, dbIndex: true });
  slug = new CharField({ maxLength: 100 });
  author = new ForeignKey<UserV1>("UserV1", { onDelete: OnDelete.CASCADE });
  archived = new BooleanField({ default: false });

  static objects = new Manager(NoteV1);
}

// ============================================================================
// Recorder Factory & IndexedDBMigrationRecorder Tests
// ============================================================================

Deno.test("IndexedDB migrations - factory creates IndexedDB recorders", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-mig-factory"),
  });
  await backend.connect();

  try {
    const migRecorder = createMigrationRecorder(backend);
    const depRecorder = createDeprecationRecorder(backend);

    assertInstanceOf(migRecorder, IndexedDBMigrationRecorder);
    assertInstanceOf(depRecorder, IndexedDBDeprecationRecorder);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBMigrationRecorder - full lifecycle and idempotency", async () => {
  const dbName = uniqueDbName("test-idb-mig-recorder");
  const backend = new IndexedDBBackend({ name: dbName });
  await backend.connect();

  try {
    const recorder = new IndexedDBMigrationRecorder(backend);
    await recorder.ensureTable();

    assertEquals(await backend.tableExists("_alexi_migrations"), true);
    assertEquals(await recorder.isApplied("users.0001_initial"), false);
    assertEquals(await recorder.getAppliedMigrations(), []);
    assertEquals(await recorder.getLatestForApp("users"), null);

    // Record applied migrations across two apps
    await recorder.recordApplied("users.0001_initial", "users");
    await recorder.recordApplied("users.0002_add_role", "users");
    await recorder.recordApplied("notes.0001_initial", "notes");

    // Re-recording the same migration is idempotent (no duplicates, no throw)
    await recorder.recordApplied("users.0001_initial", "users");

    assertEquals(await recorder.isApplied("users.0001_initial"), true);
    assertEquals(await recorder.isApplied("users.0002_add_role"), true);
    assertEquals(await recorder.isApplied("notes.0001_initial"), true);

    const all = await recorder.getAppliedMigrations();
    assertEquals(all.length, 3);

    const userMigs = await recorder.getAppliedForApp("users");
    assertEquals(userMigs.length, 2);

    const latestUser = await recorder.getLatestForApp("users");
    assertExists(latestUser);
    assertEquals(latestUser.appLabel, "users");

    // Unapply one migration
    await recorder.recordUnapplied("users.0002_add_role");
    assertEquals(await recorder.isApplied("users.0002_add_role"), false);
    assertEquals((await recorder.getAppliedForApp("users")).length, 1);

    // Persistence across disconnect + reconnect (SW restart)
    await backend.disconnect();
    await backend.connect();
    assertEquals(await recorder.isApplied("users.0001_initial"), true);
    assertEquals(await recorder.isApplied("notes.0001_initial"), true);

    // Clear all records
    await recorder.clear();
    assertEquals((await recorder.getAppliedMigrations()).length, 0);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBDeprecationRecorder - full lifecycle", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-dep-recorder"),
  });
  await backend.connect();

  try {
    const recorder = new IndexedDBDeprecationRecorder(backend);
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000); // 45 days ago
    const recentDate = new Date();

    await recorder.recordMany([
      {
        type: "field",
        originalName: "legacy",
        deprecatedName: "_deprecated_0001_legacy",
        migrationName: "0001_initial",
        tableName: "users",
        deprecatedAt: oldDate,
      },
      {
        type: "model",
        originalName: "temp",
        deprecatedName: "_deprecated_0002_temp",
        migrationName: "0002_drop_temp",
        tableName: "temp",
        deprecatedAt: recentDate,
      },
    ]);

    assertEquals((await recorder.getAll()).length, 2);
    assertEquals((await recorder.getForMigration("0001_initial")).length, 1);
    assertEquals((await recorder.getForTable("users")).length, 1);

    // Only the 45-day-old deprecation is pending cleanup with default 30-day threshold
    const pending = await recorder.getPendingCleanup(30);
    assertEquals(pending.length, 1);
    assertEquals(pending[0].deprecatedName, "_deprecated_0001_legacy");

    // Mark cleaned up
    await recorder.markCleanedUp("_deprecated_0001_legacy");
    assertEquals((await recorder.getAll(false)).length, 1);
    assertEquals((await recorder.getAll(true)).length, 2);

    // Remove and clear
    await recorder.remove("_deprecated_0002_temp");
    assertEquals((await recorder.getAll(false)).length, 0);
    await recorder.clear();
    assertEquals((await recorder.getAll(true)).length, 0);
  } finally {
    await cleanupDb(backend);
  }
});

// ============================================================================
// IndexedDBSchemaEditor Structural Tests (Stores & Indexes)
// ============================================================================

Deno.test("IndexedDBSchemaEditor - createTable creates store, field/meta/uniqueTogether indexes, and is idempotent", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-schema-create"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    assertInstanceOf(editor, IndexedDBSchemaEditor);

    await editor.createTable(UserV1);
    assertEquals(await editor.tableExists("users"), true);

    const userIndexes = getStoreIndexNames(backend, "users");
    assertEquals(userIndexes.includes("idx_users_email"), true);
    assertEquals(userIndexes.includes("idx_users_name"), true);

    const emailIdx = getIndexDetails(backend, "users", "idx_users_email");
    assertEquals(emailIdx.keyPath, "email");
    assertEquals(emailIdx.unique, true);

    const nameIdx = getIndexDetails(backend, "users", "idx_users_name");
    assertEquals(nameIdx.keyPath, "name");
    assertEquals(nameIdx.unique, false);

    // Idempotency: calling createTable again must NOT bump IDB version
    const versionAfterCreate = backend.version;
    await editor.createTable(UserV1);
    assertEquals(backend.version, versionAfterCreate);

    // Model with ForeignKey + dbIndex + uniqueTogether
    await editor.createTable(NoteV1);
    assertEquals(await editor.tableExists("notes"), true);

    const noteIndexes = getStoreIndexNames(backend, "notes");
    assertEquals(noteIndexes.includes("idx_notes_title"), true);
    assertEquals(noteIndexes.includes("idx_notes_author_id_slug_uniq"), true);

    const uniqIdx = getIndexDetails(
      backend,
      "notes",
      "idx_notes_author_id_slug_uniq",
    );
    assertEquals(uniqIdx.keyPath, ["author_id", "slug"]);
    assertEquals(uniqIdx.unique, true);

    // Abstract model must throw
    await assertRejects(
      () => editor.createTable(AbstractBase),
      Error,
      "abstract model",
    );
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBSchemaEditor - createIndex, dropIndex, renameTable, dropTable, and idempotency", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-schema-struct"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    await editor.createTable(UserV1);

    // Create compound index
    await editor.createIndex("users", ["name", "email"], {
      name: "idx_users_name_email",
      unique: false,
    });
    const idxDetails = getIndexDetails(
      backend,
      "users",
      "idx_users_name_email",
    );
    assertEquals(idxDetails.keyPath, ["name", "email"]);
    assertEquals(idxDetails.unique, false);

    // Idempotent createIndex: does not bump version
    const vBefore = backend.version;
    await editor.createIndex("users", ["name", "email"], {
      name: "idx_users_name_email",
    });
    assertEquals(backend.version, vBefore);

    // Drop index by name only (IBackendSchemaEditor signature)
    await editor.dropIndex("idx_users_name_email");
    assertEquals(
      getStoreIndexNames(backend, "users").includes("idx_users_name_email"),
      false,
    );

    // Idempotent dropIndex on non-existent index: does not bump version
    const vAfterDrop = backend.version;
    await editor.dropIndex("idx_does_not_exist");
    assertEquals(backend.version, vAfterDrop);

    // Insert a record, then renameTable and verify data & indexes survive
    await UserV1.objects.using(backend).create({
      name: "Ada Lovelace",
      email: "ada@example.com",
    });

    await editor.renameTable("users", "users_archived");
    assertEquals(await editor.tableExists("users"), false);
    assertEquals(await editor.tableExists("users_archived"), true);
    assertEquals(
      getStoreIndexNames(backend, "users_archived").includes("idx_users_email"),
      true,
    );

    const renamedRows = await getAllRaw(backend, "users_archived");
    assertEquals(renamedRows.length, 1);
    assertEquals(renamedRows[0].name, "Ada Lovelace");

    // Drop table permanently
    await editor.dropTable("users_archived");
    assertEquals(await editor.tableExists("users_archived"), false);

    // Idempotent dropTable on non-existent store
    const vAfterDropTable = backend.version;
    await editor.dropTable("users_archived");
    assertEquals(backend.version, vAfterDropTable);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBSchemaEditor - dryRun records operations without modifying database", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-schema-dryrun"),
  });
  await backend.connect();

  try {
    const initialVersion = backend.version;
    const editor = backend.getMigrationSchemaEditor({ dryRun: true });

    await editor.createTable(UserV1);
    await editor.addColumn(
      "users",
      "role",
      new CharField({ maxLength: 32, default: "user" }),
    );
    await editor.createIndex("users", ["role"]);
    await editor.dropIndex("idx_users_role");
    await editor.dropTable("users");

    assertEquals(backend.version, initialVersion);
    assertEquals(await backend.tableExists("users"), false);
    assertEquals(editor.getGeneratedSQL().length, 5);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBBackend - failed runSchemaUpgrade recovers connection cleanly", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-upgrade-recover"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    await editor.createTable(UserV1);
    const versionBefore = backend.version;

    await assertRejects(
      () =>
        backend.runSchemaUpgrade(() => {
          throw new Error("Simulated upgrade failure");
        }),
      Error,
      "Simulated upgrade failure",
    );

    // Backend must remain connected at previous version and still queryable
    assertEquals(backend.isConnected, true);
    assertEquals(backend.version, versionBefore);
    assertEquals(await backend.tableExists("users"), true);

    const created = await UserV1.objects.using(backend).create({
      name: "Grace Hopper",
      email: "grace@example.com",
    });
    assertEquals(created.name.get(), "Grace Hopper");
  } finally {
    await cleanupDb(backend);
  }
});

// ============================================================================
// IndexedDBSchemaEditor Transactional Data Migration Tests
// ============================================================================

Deno.test("IndexedDBSchemaEditor - addColumn backfill, renameColumn, copyColumnData, dropColumn", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-schema-columns"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    await editor.createTable(UserV1);

    await UserV1.objects.using(backend).bulkCreate([
      { name: "Alice", email: "alice@example.com" },
      { name: "Bob", email: "bob@example.com" },
    ]);

    // addColumn with static default backfills existing records & creates dbIndex
    await editor.addColumn(
      "users",
      "role",
      new CharField({ maxLength: 32, default: "member", dbIndex: true }),
    );
    assertEquals(await editor.columnExists("users", "role"), true);
    assertEquals(
      getStoreIndexNames(backend, "users").includes("idx_users_role"),
      true,
    );

    let rows = await getAllRaw(backend, "users");
    assertEquals(rows.length, 2);
    assertEquals(rows.every((r) => r.role === "member"), true);

    // addColumn with factory default
    let counter = 100;
    await editor.addColumn(
      "users",
      "score",
      new IntegerField({ default: () => ++counter }),
    );
    rows = await getAllRaw(backend, "users");
    assertEquals(rows.map((r) => r.score).sort(), [101, 102]);

    // copyColumnData
    await editor.copyColumnData("users", "role", "role_backup");
    rows = await getAllRaw(backend, "users");
    assertEquals(rows.every((r) => r.role_backup === "member"), true);

    // renameColumn
    await editor.renameColumn("users", "role", "user_role");
    assertEquals(await editor.columnExists("users", "role"), false);
    assertEquals(await editor.columnExists("users", "user_role"), true);
    rows = await getAllRaw(backend, "users");
    assertEquals(rows.every((r) => r.user_role === "member"), true);
    assertEquals(rows.every((r) => !("role" in r)), true);

    // dropColumn
    await editor.dropColumn("users", "role_backup");
    assertEquals(await editor.columnExists("users", "role_backup"), false);
    rows = await getAllRaw(backend, "users");
    assertEquals(rows.every((r) => !("role_backup" in r)), true);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBSchemaEditor - runDataMigration updates, deletes, skips, and rolls back atomically on error", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-data-migration"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    await editor.createTable(UserV1);

    await UserV1.objects.using(backend).bulkCreate([
      { name: "John Doe", email: "JOHN@EXAMPLE.COM" },
      { name: "Jane Smith", email: "JANE@EXAMPLE.COM" },
      { name: "DELETE_ME", email: "delete@example.com" },
    ]);

    // Update 2 records (split name + lowercase email), delete 1 record
    const modified = await editor.runDataMigration("users", (record) => {
      if (record.name === "DELETE_ME") {
        return null; // delete
      }
      const [firstName, ...rest] = String(record.name).split(" ");
      return {
        ...record,
        firstName,
        lastName: rest.join(" "),
        email: String(record.email).toLowerCase(),
      };
    });

    assertEquals(modified, 3);

    const rowsAfter = await getAllRaw(backend, "users");
    assertEquals(rowsAfter.length, 2);
    assertEquals(rowsAfter[0].firstName, "John");
    assertEquals(rowsAfter[0].lastName, "Doe");
    assertEquals(rowsAfter[0].email, "john@example.com");
    assertEquals(rowsAfter[1].firstName, "Jane");
    assertEquals(rowsAfter[1].lastName, "Smith");
    assertEquals(rowsAfter[1].email, "jane@example.com");

    // Returning undefined leaves records unchanged
    const untouched = await editor.runDataMigration("users", () => undefined);
    assertEquals(untouched, 0);

    // Atomicity: throwing partway through aborts the entire transaction
    let seen = 0;
    await assertRejects(
      () =>
        editor.runDataMigration("users", (record) => {
          seen++;
          if (seen === 2) {
            throw new Error("Abort halfway");
          }
          return { ...record, firstName: "CORRUPTED" };
        }),
      Error,
      "Abort halfway",
    );

    // First record must NOT have been mutated!
    const rowsAfterAbort = await getAllRaw(backend, "users");
    assertEquals(rowsAfterAbort[0].firstName, "John");
    assertEquals(rowsAfterAbort[1].firstName, "Jane");
  } finally {
    await cleanupDb(backend);
  }
});

// ============================================================================
// End-to-End MigrationExecutor Integration Tests
// ============================================================================

class Mig0001CreateUsers extends Migration {
  override name = "0001_create_users";
  override dependencies = [];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.createModel(UserV1);
  }
  // No backwards() — relies on autoReverse() → deprecateModel(UserV1)
}

class Mig0002AddRoleAndIndex extends Migration {
  override name = "0002_add_role_and_index";
  override dependencies = ["0001_create_users"];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.addField(
      UserV1,
      "role",
      new CharField({ maxLength: 50, default: "reader" }),
    );
    await schema.createIndex(UserV1, ["role", "name"]);
  }
  // Auto-reversed: dropIndex(idx_users_role_name), deprecateField(UserV1, "role")
}

class Mig0003NormalizeEmails extends DataMigration {
  override name = "0003_normalize_emails";
  override dependencies = ["0002_add_role_and_index"];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.runDataMigration(UserV1, (record) => {
      const email = String(record.email ?? "");
      const lower = email.toLowerCase();
      if (lower === email) return undefined;
      return { ...record, email: lower };
    });
  }
  // Irreversible DataMigration
}

class Mig0004SplitFullName extends DataMigration {
  override name = "0004_split_full_name";
  override dependencies = ["0003_normalize_emails"];

  override async forwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.runDataMigration(UserV1, (record) => {
      const [firstName = "", ...rest] = String(record.name ?? "").split(" ");
      return {
        ...record,
        firstName,
        lastName: rest.join(" "),
      };
    });
  }

  override async backwards(schema: MigrationSchemaEditor): Promise<void> {
    await schema.runDataMigration(UserV1, (record) => {
      const updated = { ...record };
      updated.name = `${record.firstName ?? ""} ${record.lastName ?? ""}`
        .trim();
      delete updated.firstName;
      delete updated.lastName;
      return updated;
    });
  }
}

Deno.test("MigrationExecutor on IndexedDB - forward, idempotency, restart persistence, and data migrations", async () => {
  const dbName = uniqueDbName("test-idb-exec-forward");
  let backend = new IndexedDBBackend({ name: dbName });
  await backend.connect();

  try {
    // Phase 1: Initial startup with 0001 only
    const loaderV1 = new MigrationLoader();
    loaderV1.register(new Mig0001CreateUsers(), "accounts");

    const executorV1 = new MigrationExecutor(backend, loaderV1);
    const res1 = await executorV1.migrate({ verbosity: 0 });
    assertEquals(res1.length, 1);
    assertEquals(res1[0].success, true);
    assertEquals(await backend.tableExists("users"), true);

    // Seed user data under v1 schema
    await UserV1.objects.using(backend).create({
      name: "Ada Lovelace",
      email: "ADA@EXAMPLE.COM",
    });

    // Idempotency: re-running migrate() does nothing
    const resRepeat = await executorV1.migrate({ verbosity: 0 });
    assertEquals(resRepeat.length, 0);

    // Phase 2: Simulate browser reload / Service Worker update with v2 migrations (0001..0004)
    await backend.disconnect();
    backend = new IndexedDBBackend({ name: dbName });
    await backend.connect();

    const loaderV2 = new MigrationLoader();
    loaderV2.register(new Mig0001CreateUsers(), "accounts");
    loaderV2.register(new Mig0002AddRoleAndIndex(), "accounts");
    loaderV2.register(new Mig0003NormalizeEmails(), "accounts");
    loaderV2.register(new Mig0004SplitFullName(), "accounts");

    const executorV2 = new MigrationExecutor(backend, loaderV2);
    const plan = await executorV2.plan();
    assertEquals(plan.toApply.map((m) => m.name), [
      "0002_add_role_and_index",
      "0003_normalize_emails",
      "0004_split_full_name",
    ]);

    const res2 = await executorV2.migrate({ verbosity: 0 });
    assertEquals(res2.length, 3);
    assertEquals(res2.every((r) => r.success), true);

    // Verify compound index created in 0002
    assertEquals(
      getStoreIndexNames(backend, "users").includes("idx_users_role_name"),
      true,
    );

    // Verify backfilled role (0002), lowercased email (0003), and split name (0004)
    const rows = await getAllRaw(backend, "users");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].role, "reader");
    assertEquals(rows[0].email, "ada@example.com");
    assertEquals(rows[0].firstName, "Ada");
    assertEquals(rows[0].lastName, "Lovelace");

    // Verify rollback of reversible DataMigration (0004 -> 0003)
    const resRollback = await executorV2.migrate({
      to: "accounts.0003_normalize_emails",
      verbosity: 0,
    });
    assertEquals(resRollback.length, 1);
    assertEquals(resRollback[0].direction, "backward");
    assertEquals(resRollback[0].success, true);

    const rowsAfterRollback = await getAllRaw(backend, "users");
    assertEquals(rowsAfterRollback[0].name, "Ada Lovelace");
    assertEquals("firstName" in rowsAfterRollback[0], false);
    assertEquals("lastName" in rowsAfterRollback[0], false);

    // Verify irreversible DataMigration (0003) blocks rollback cleanly
    const resBlocked = await executorV2.migrate({
      to: "accounts.0002_add_role_and_index",
      verbosity: 0,
    });
    assertEquals(resBlocked.length, 1);
    assertEquals(resBlocked[0].success, false);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("MigrationExecutor on IndexedDB - autoReverse rollbacks, testMode reversibility, and deprecation cleanup", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-exec-reverse"),
  });
  await backend.connect();

  try {
    const loader = new MigrationLoader();
    loader.register(new Mig0001CreateUsers(), "accounts");
    loader.register(new Mig0002AddRoleAndIndex(), "accounts");

    const executor = new MigrationExecutor(backend, loader);

    // Run with testMode: true (forward -> backward -> forward)
    const results = await executor.migrate({ testMode: true, verbosity: 0 });
    assertEquals(results.every((r) => r.success), true);
    assertEquals(await backend.tableExists("users"), true);
    assertEquals(
      getStoreIndexNames(backend, "users").includes("idx_users_role_name"),
      true,
    );

    // Insert a record, then roll back 0002 -> autoReverse drops index & deprecates role
    await UserV1.objects.using(backend).create({
      name: "Alan Turing",
      email: "alan@example.com",
    });
    // Populate role manually to confirm deprecation renames it without losing data
    const editor = backend.getSchemaEditor();
    await editor.runDataMigration("users", (r) => ({ ...r, role: "admin" }));

    const rb2 = await executor.migrate({
      to: "accounts.0001_create_users",
      verbosity: 0,
    });
    assertEquals(rb2.length, 1);
    assertEquals(rb2[0].success, true);
    assertEquals(
      getStoreIndexNames(backend, "users").includes("idx_users_role_name"),
      false,
    );

    const rowsAfterRb2 = await getAllRaw(backend, "users");
    assertEquals(rowsAfterRb2[0]._deprecated_0002_role, "admin");
    assertEquals("role" in rowsAfterRb2[0], false);

    // Roll back to zero -> deprecates users object store to _deprecated_0001_users
    const rbZero = await executor.migrate({ to: "zero", verbosity: 0 });
    assertEquals(rbZero.length, 1);
    assertEquals(rbZero[0].success, true);
    assertEquals(await backend.tableExists("users"), false);
    assertEquals(await backend.tableExists("_deprecated_0001_users"), true);

    // Cleanup deprecations with minAgeDays = 0 permanently removes deprecated artifacts
    await executor.cleanup({ minAgeDays: 0, verbosity: 0 });
    assertEquals(await backend.tableExists("_deprecated_0001_users"), false);

    const remainingDeps = await executor.getDeprecationRecorder().getAll(false);
    assertEquals(remainingDeps.length, 0);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("MigrationExecutor on IndexedDB - alterField forward and autoReverse rollback", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-exec-alter"),
  });
  await backend.connect();

  class Mig0001 extends Migration {
    override name = "0001_create_users";
    override dependencies = [];
    override async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.createModel(UserV1);
    }
  }

  class Mig0002AlterName extends Migration {
    override name = "0002_alter_name";
    override dependencies = ["0001_create_users"];
    override async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.alterField(
        UserV1,
        "name",
        new CharField({ maxLength: 300 }),
      );
    }
  }

  try {
    const loader = new MigrationLoader();
    loader.register(new Mig0001(), "accounts");

    const exec1 = new MigrationExecutor(backend, loader);
    await exec1.migrate({ verbosity: 0 });

    await UserV1.objects.using(backend).create({
      name: "Linus Torvalds",
      email: "linus@example.com",
    });

    loader.register(new Mig0002AlterName(), "accounts");
    const exec2 = new MigrationExecutor(backend, loader);
    const fwdRes = await exec2.migrate({ verbosity: 0 });
    assertEquals(fwdRes.length, 1);
    assertEquals(fwdRes[0].success, true);

    // Data preserved in both `name` and deprecated backup slot
    let rows = await getAllRaw(backend, "users");
    assertEquals(rows[0].name, "Linus Torvalds");
    assertEquals(rows[0]._deprecated_0002_name, "Linus Torvalds");

    // Auto-reverse rollback restores original column seamlessly
    const bwdRes = await exec2.migrate({
      to: "accounts.0001_create_users",
      verbosity: 0,
    });
    assertEquals(bwdRes.length, 1);
    assertEquals(bwdRes[0].success, true);

    rows = await getAllRaw(backend, "users");
    assertEquals(rows[0].name, "Linus Torvalds");
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("IndexedDBSchemaEditor - addField and removeField resolve ForeignKey _id columns", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-fk-field"),
  });
  await backend.connect();

  try {
    const editor = backend.getSchemaEditor();
    await editor.createTable(NoteV1);

    await NoteV1.objects.using(backend).create({
      title: "Hello",
      slug: "hello",
      author: 42 as unknown as UserV1,
    });

    assertEquals(await editor.columnExists("notes", "author_id"), true);

    await editor.removeField(NoteV1, "author");
    assertEquals(await editor.columnExists("notes", "author_id"), false);

    const rows = await getAllRaw(backend, "notes");
    assertEquals("author_id" in rows[0], false);

    // Re-add field via SchemaEditor.addField
    await editor.addField(NoteV1, "author");
    assertEquals(await editor.columnExists("notes", "author_id"), true);
  } finally {
    await cleanupDb(backend);
  }
});

Deno.test("MigrationExecutor on IndexedDB - runDataMigration without backwards() cannot auto-reverse", async () => {
  const backend = new IndexedDBBackend({
    name: uniqueDbName("test-idb-exec-nodatarev"),
  });
  await backend.connect();

  class Mig0001 extends Migration {
    override name = "0001_init";
    override dependencies = [];
    override async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.createModel(UserV1);
    }
  }

  class Mig0002InlineData extends Migration {
    override name = "0002_inline_data";
    override dependencies = ["0001_init"];
    override async forwards(schema: MigrationSchemaEditor): Promise<void> {
      await schema.runDataMigration(UserV1, (r) => ({ ...r, touched: true }));
    }
  }

  try {
    const loader = new MigrationLoader();
    loader.register(new Mig0001(), "accounts");
    loader.register(new Mig0002InlineData(), "accounts");

    const executor = new MigrationExecutor(backend, loader);
    const fwd = await executor.migrate({ verbosity: 0 });
    assertEquals(fwd.every((r) => r.success), true);

    const bwd = await executor.migrate({
      to: "accounts.0001_init",
      verbosity: 0,
    });
    assertEquals(bwd.length, 1);
    assertEquals(bwd[0].success, false);
    assertEquals(
      bwd[0].error?.includes("Cannot auto-reverse"),
      true,
    );
  } finally {
    await cleanupDb(backend);
  }
});
